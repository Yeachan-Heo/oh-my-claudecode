import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelSourceContext } from '../../../mcp/channel-sources.js';
import { createMsgraphSource } from '../../../mcp/sources/msgraph.js';
import { createGraphClient } from '../client.js';
import { handleRecordingNotification, parseRecordingResource, sttTemplateFrom } from '../recording.js';

// The size limit is lowered to 16 bytes for this file, so the stream check can run on a small body. recording.ts reads the
// limit through this import; client.ts keeps its own 1 GiB check for the Content-Length header, which its test covers.
vi.mock('../client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../client.js')>()),
  MAX_RECORDING_BYTES: 16,
}));

// Captured before the test stubs `fetch`: the receiver is reached over the real loopback connection.
const realFetch = globalThis.fetch;
const GRAPH = 'https://graph.microsoft.com/v1.0';
const BASE = `${GRAPH}/users/user-1/onlineMeetings/MEET-1`;
const RESOURCE = "users/user-1/onlineMeetings('MEET-1')/recordings('REC-2')";
const CLIENT_STATE = 'state-1';

interface Emitted {
  eventId: string;
  content: string;
  meta: Record<string, string>;
}

let omcRoot: string;
let bin: string;
let requests: string[];
let transcriptCorrelationIds: string[];
let transcriptListStatus: number;
let contentFailures: number;
let declaredLength: number | undefined;
let contentBody: string;
let emitFails: boolean;
let emitted: Emitted[];
const closers: (() => void)[] = [];

beforeEach(() => {
  // The OMC state lives under the home directory, as in the other msgraph tests.
  omcRoot = mkdtempSync(join(homedir(), 'omc-recording-test-'));
  bin = join(omcRoot, 'bin');
  mkdirSync(bin);
  // ffmpeg and the speech-to-text command are stand-ins on PATH; the recording is never really converted.
  writeTool('ffmpeg', 'if [ "$1" = "-version" ]; then exit 0; fi\nfor last; do :; done\nprintf RIFF > "$last"\n');
  writeTool('stt', 'echo "hello meeting"\n');
  writeTool('stt-fail', 'exit 3\n');
  requests = [];
  transcriptCorrelationIds = [];
  transcriptListStatus = 200;
  contentFailures = 0;
  declaredLength = undefined;
  contentBody = 'MP4 bytes';
  emitFails = false;
  emitted = [];
  vi.stubGlobal('fetch', graphFake);
});

afterEach(() => {
  for (const close of closers.splice(0)) close();
  vi.unstubAllGlobals();
  rmSync(omcRoot, { recursive: true, force: true });
});

function writeTool(name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}`);
  chmodSync(path, 0o755);
}

/** Answers only the documented Graph paths of a recording and its transcripts; every other path is a 404. */
async function graphFake(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url.startsWith('http://127.0.0.1')) return realFetch(url, init);
  if (url.startsWith('https://login.microsoftonline.com/')) return Response.json({ access_token: 'token', expires_in: 3600 });
  requests.push(url);
  if (url === `${BASE}/recordings/REC-2`) return Response.json({ id: 'REC-2', contentCorrelationId: 'CC-2' });
  if (url === `${BASE}/recordings/REC-2/content`) {
    if (contentFailures > 0) {
      contentFailures -= 1;
      return Response.json({ error: { code: 'ServiceNotAvailable' } }, { status: 503 });
    }
    return new Response(contentBody, { headers: declaredLength === undefined ? {} : { 'content-length': String(declaredLength) } });
  }
  if (url === `${BASE}/transcripts`) {
    if (transcriptListStatus !== 200) {
      return Response.json({ error: { code: 'GraphAccessToTranscriptsDisabled' } }, { status: transcriptListStatus });
    }
    return Response.json({ value: transcriptCorrelationIds.map((contentCorrelationId) => ({ contentCorrelationId })) });
  }
  return Response.json({ error: { code: 'NotFound' } }, { status: 404 });
}

/** Starts the msgraph source the way the channel server does, with the receiver on a loopback port. */
async function startSource(extra: Record<string, string>): Promise<number> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const controller = new AbortController();
  closers.push(() => controller.abort());
  const env: Record<string, string> = {
    OMC_MSGRAPH_CLIENT_STATE: CLIENT_STATE,
    OMC_MSGRAPH_ACCEPTED_RESOURCES: 'users/*',
    OMC_MSGRAPH_PORT: String(port),
    MSGRAPH_TENANT_ID: 'tenant-1',
    MSGRAPH_CLIENT_ID: 'client-1',
    MSGRAPH_CLIENT_SECRET: 'secret-1',
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    ...extra,
  };
  const ctx = {
    omcRoot,
    signal: controller.signal,
    emit: async (event: Emitted) => {
      if (emitFails) throw new Error('channel closed');
      emitted.push(event);
      return true;
    },
  };
  await createMsgraphSource(env)(ctx as unknown as ChannelSourceContext);
  return port;
}

async function notify(port: number, resource: string): Promise<void> {
  // The connection is not reused: a later test may draw the same port,
  // and its listener does not know this old connection.
  const response = await realFetch(`http://127.0.0.1:${port}/msgraph`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({
      value: [{ id: 'N-1', subscriptionId: 'SUB-1', clientState: CLIENT_STATE, changeType: 'created', resource }],
    }),
  });
  expect(response.status).toBe(202);
}

function jobState(id: string): string | undefined {
  const path = join(omcRoot, 'msgraph', 'jobs.json');
  if (!existsSync(path)) return undefined;
  return (JSON.parse(readFileSync(path, 'utf8')) as Record<string, { state: string }>)[id]?.state;
}

/** The folder of the recording. A function: omcRoot is set in beforeEach, after this module has loaded. */
function recordingDir(): string {
  return join(omcRoot, 'msgraph', 'recordings', 'MEET-1', 'REC-2');
}

/** Leaves what a killed process leaves: a pending job in jobs.json and the media of its download. */
function leaveInterruptedJob(id: string): void {
  mkdirSync(recordingDir(), { recursive: true });
  writeFileSync(join(recordingDir(), 'recording.mp4'), 'MP4 bytes');
  writeFileSync(join(recordingDir(), 'recording.wav'), 'RIFF');
  mkdirSync(join(omcRoot, 'msgraph'), { recursive: true });
  writeFileSync(
    join(omcRoot, 'msgraph', 'jobs.json'),
    JSON.stringify({ [id]: { state: 'pending', resource: RESOURCE, meetingId: 'MEET-1', updatedAt: '2026-12-20T10:00:00.000Z' } }),
  );
}

/** The recording job called directly, with the Graph fake that the source tests use. */
function recordingDeps(
  emit: (eventId: string, event: { content: string; meta: Record<string, string> }) => Promise<boolean>,
  extra: { retryDelaysMs?: readonly number[] } = {},
) {
  return {
    omcRoot,
    graph: createGraphClient({ credentials: { tenantId: 'tenant-1', clientId: 'client-1', clientSecret: 'secret-1' } }),
    sttTemplate: `${bin}/stt {wav}`,
    env: { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
    emit,
    ...extra,
  };
}

/** The emit of the function-level tests: records the event as the source's context does. */
async function recordEmit(eventId: string, event: { content: string; meta: Record<string, string> }): Promise<boolean> {
  emitted.push({ eventId, ...event });
  return true;
}

describe('recording notifications', () => {
  it('transcribes the recording the notification names and removes the media files', async () => {
    const port = await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt {wav}` });
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    expect(emitted[0].eventId).toBe('N-1');
    expect(emitted[0].content).toContain('hello meeting');
    // Only the named recording is read: no list of the meeting's recordings is requested.
    expect(requests.filter((url) => url.includes('/recordings'))).toEqual([
      `${BASE}/recordings/REC-2`,
      `${BASE}/recordings/REC-2/content`,
    ]);
    expect(existsSync(join(recordingDir(), 'recording.mp4'))).toBe(false);
    expect(existsSync(join(recordingDir(), 'recording.wav'))).toBe(false);
    expect(readFileSync(join(recordingDir(), 'transcript.txt'), 'utf8')).toBe('hello meeting\n');
  });

  it('does not transcribe a recording again when the meeting has a transcript with the same contentCorrelationId', async () => {
    transcriptCorrelationIds = ['CC-2'];
    const port = await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt {wav}` });
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(jobState('N-1')).toBe('skipped'));
    expect(emitted).toHaveLength(0);
    expect(requests.some((url) => url.endsWith('/content'))).toBe(false);
  });

  it('reports a failing command under the failure id and leaves no recording or WAV file', async () => {
    const port = await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt-fail {wav}` });
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(emitted.map((event) => event.eventId)).toEqual(['N-1:failed']));
    expect(emitted[0].content).toContain('stt-fail failed');
    expect(existsSync(recordingDir())).toBe(false);
    expect(jobState('N-1')).toBe('failed');
  });

  it('without OMC_MSGRAPH_STT_CMD fetches nothing and says the recording was not transcribed', async () => {
    const port = await startSource({});
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    expect(emitted[0].content).toContain('OMC_MSGRAPH_STT_CMD is not set');
    expect(requests).toEqual([]);
  });

  it('reads a 403 from the transcript list as no transcript, so the recording is transcribed', async () => {
    transcriptListStatus = 403;
    const port = await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt {wav}` });
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(jobState('N-1')).toBe('delivered'));
    expect(emitted.map((event) => event.eventId)).toEqual(['N-1']);
    expect(emitted[0].content).toContain('hello meeting');
  });

  it('keeps the transcript on disk when the channel refuses the event after transcription', async () => {
    emitFails = true;
    const port = await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt {wav}` });
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(jobState('N-1')).toBe('failed'));
    expect(readFileSync(join(recordingDir(), 'transcript.txt'), 'utf8')).toBe('hello meeting\n');
  });

  it('retries a download that Graph refused with 503, then transcribes and delivers once', async () => {
    contentFailures = 1;
    expect(await handleRecordingNotification({ id: 'R-1', resource: RESOURCE }, recordingDeps(recordEmit, { retryDelaysMs: [0] }))).toBe(
      'delivered',
    );
    expect(requests.filter((url) => url.endsWith('/content'))).toHaveLength(2);
    expect(emitted.map((event) => event.eventId)).toEqual(['R-1']);
  });

  it('reuses the stored transcript when the channel refuses the event, so the retry does not download again', async () => {
    let refusals = 1;
    const emit = async (eventId: string, event: { content: string; meta: Record<string, string> }): Promise<boolean> => {
      if (refusals > 0) {
        refusals -= 1;
        return false;
      }
      return recordEmit(eventId, event);
    };
    expect(await handleRecordingNotification({ id: 'R-2', resource: RESOURCE }, recordingDeps(emit, { retryDelaysMs: [0] }))).toBe(
      'delivered',
    );
    expect(requests.filter((url) => url.endsWith('/content'))).toHaveLength(1);
    expect(emitted.map((event) => event.eventId)).toEqual(['R-2']);
  });

  it('takes one job and one event for two notifications of the same recording', async () => {
    const deps = recordingDeps(recordEmit);
    const outcomes = await Promise.all([
      handleRecordingNotification({ id: 'R-3', resource: RESOURCE }, deps),
      handleRecordingNotification({ id: 'R-4', resource: RESOURCE }, deps),
    ]);
    expect(outcomes.sort()).toEqual(['delivered', 'skipped']);
    expect(await handleRecordingNotification({ id: 'R-5', resource: RESOURCE }, deps)).toBe('skipped');
    expect(requests.filter((url) => url.endsWith('/content'))).toHaveLength(1);
    expect(emitted.map((event) => event.eventId)).toEqual(['R-3']);
  });

  it('ends an interrupted job as skipped when the meeting has its transcript, and removes the media it left', async () => {
    transcriptCorrelationIds = ['CC-2'];
    leaveInterruptedJob('N-OLD');
    await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt {wav}` });
    await vi.waitFor(() => expect(jobState('N-OLD')).toBe('skipped'));
    expect(existsSync(join(recordingDir(), 'recording.mp4'))).toBe(false);
    expect(existsSync(join(recordingDir(), 'recording.wav'))).toBe(false);
  });

  it('ends an interrupted job as failed when OMC_MSGRAPH_STT_CMD is no longer set, and removes the media it left', async () => {
    leaveInterruptedJob('N-OLD');
    await startSource({});
    await vi.waitFor(() => expect(emitted.map((event) => event.eventId)).toEqual(['N-OLD:failed']));
    expect(emitted[0].content).toContain('OMC_MSGRAPH_STT_CMD is not set');
    expect(jobState('N-OLD')).toBe('failed');
    expect(existsSync(join(recordingDir(), 'recording.mp4'))).toBe(false);
    expect(existsSync(join(recordingDir(), 'recording.wav'))).toBe(false);
  });

  it('refuses a recording whose Content-Length is over 1 GiB, and saves no media', async () => {
    declaredLength = 1024 ** 3 + 1;
    const port = await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt {wav}` });
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(emitted.map((event) => event.eventId)).toEqual(['N-1:failed']));
    expect(emitted[0].content).toContain('recording is larger than 1 GiB');
    expect(existsSync(join(recordingDir(), 'recording.mp4'))).toBe(false);
    expect(jobState('N-1')).toBe('failed');
  });

  it('cuts off a chunked download that grows past the limit and keeps no partial file', async () => {
    // 17 bytes are over the 16-byte limit (see vi.mock above) and no Content-Length is sent.
    contentBody = 'x'.repeat(17);
    const port = await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt {wav}` });
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(emitted.map((event) => event.eventId)).toEqual(['N-1:failed']));
    expect(emitted[0].content).toContain('recording is larger than 1 GiB');
    expect(existsSync(join(recordingDir(), 'recording.mp4'))).toBe(false);
    expect(existsSync(join(recordingDir(), 'recording.wav'))).toBe(false);
    expect(jobState('N-1')).toBe('failed');
  });

  it('fails the job with ffmpeg not found before it downloads the recording', async () => {
    const nobin = join(omcRoot, 'nobin');
    mkdirSync(nobin);
    // PATH holds no ffmpeg. The speech-to-text command has a full path, so only the ffmpeg check can fail the job.
    const port = await startSource({ OMC_MSGRAPH_STT_CMD: `${bin}/stt {wav}`, PATH: nobin });
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(emitted.map((event) => event.eventId)).toEqual(['N-1:failed']));
    expect(emitted[0].content).toContain('ffmpeg not found');
    expect(requests.some((url) => url.endsWith('/content'))).toBe(false);
    expect(jobState('N-1')).toBe('failed');
  });

  it('accepts only recording resources with a usable id, and a command that names {wav}', () => {
    expect(parseRecordingResource(RESOURCE)).toEqual({ userId: 'user-1', meetingId: 'MEET-1', recordingId: 'REC-2' });
    expect(parseRecordingResource("users('user-1')/onlineMeetings('MEET-1')/recordings('REC-2')")).toEqual({
      userId: 'user-1',
      meetingId: 'MEET-1',
      recordingId: 'REC-2',
    });
    expect(parseRecordingResource("users/user-1/onlineMeetings('MEET-1')/recordings('..')")).toBeNull();
    expect(parseRecordingResource("users/user-1/onlineMeetings('MEET-1')/transcripts('TR-1')")).toBeNull();
    expect(sttTemplateFrom({})).toBeUndefined();
    expect(() => sttTemplateFrom({ OMC_MSGRAPH_STT_CMD: 'stt' })).toThrow('{wav}');
  });
});
