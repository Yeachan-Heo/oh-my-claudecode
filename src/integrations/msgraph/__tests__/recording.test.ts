import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelSourceContext } from '../../../mcp/channel-sources.js';
import { createMsgraphSource } from '../../../mcp/sources/msgraph.js';
import { parseRecordingResource, sttTemplateFrom } from '../recording.js';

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
  if (url === `${BASE}/recordings/REC-2/content`) return new Response('MP4 bytes');
  if (url === `${BASE}/transcripts`) {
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
      emitted.push(event);
      return true;
    },
  };
  await createMsgraphSource(env)(ctx as unknown as ChannelSourceContext);
  return port;
}

async function notify(port: number, resource: string): Promise<void> {
  const response = await realFetch(`http://127.0.0.1:${port}/msgraph`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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

const RECORDING_DIR = join(omcRoot, 'msgraph', 'recordings', 'MEET-1', 'REC-2');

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
    expect(existsSync(join(RECORDING_DIR, 'recording.mp4'))).toBe(false);
    expect(existsSync(join(RECORDING_DIR, 'recording.wav'))).toBe(false);
    expect(readFileSync(join(RECORDING_DIR, 'transcript.txt'), 'utf8')).toBe('hello meeting\n');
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
    expect(existsSync(RECORDING_DIR)).toBe(false);
    expect(jobState('N-1')).toBe('failed');
  });

  it('without OMC_MSGRAPH_STT_CMD fetches nothing and says the recording was not transcribed', async () => {
    const port = await startSource({});
    await notify(port, RESOURCE);
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    expect(emitted[0].content).toContain('OMC_MSGRAPH_STT_CMD is not set');
    expect(requests).toEqual([]);
  });

  it('accepts only recording resources with a usable id, and a command that names {wav}', () => {
    expect(parseRecordingResource(RESOURCE)).toEqual({ userId: 'user-1', meetingId: 'MEET-1', recordingId: 'REC-2' });
    expect(parseRecordingResource("users/user-1/onlineMeetings('MEET-1')/recordings('..')")).toBeNull();
    expect(parseRecordingResource("users/user-1/onlineMeetings('MEET-1')/transcripts('TR-1')")).toBeNull();
    expect(sttTemplateFrom({})).toBeUndefined();
    expect(() => sttTemplateFrom({ OMC_MSGRAPH_STT_CMD: 'stt' })).toThrow('{wav}');
  });
});
