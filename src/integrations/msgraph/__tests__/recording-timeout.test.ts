import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGraphClient } from '../client.js';
import { handleRecordingNotification, type RecordingDeps, STT_TIMEOUT_MS } from '../recording.js';

// The programs are stand-ins that take no real time: a run lasts the virtual time set for its program. A run longer than the
// timeout it was given is killed the way execFile kills one (`killed` is set and nothing is printed).
const programs = vi.hoisted(() => ({ durationMs: {} as Record<string, number>, runs: [] as string[] }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const run = async (file: string, _args: readonly string[], options: { timeout?: number }) => {
    const name = file.split('/').pop() ?? file;
    programs.runs.push(name);
    const durationMs = programs.durationMs[name] ?? 0;
    if (options.timeout !== undefined && durationMs > options.timeout) {
      throw Object.assign(new Error(`Command failed: ${file}`), { killed: true, signal: 'SIGTERM', code: null });
    }
    return { stdout: name === 'stt' ? 'hello meeting\n' : '', stderr: '' };
  };
  // util.promisify calls the function under this symbol, so the module's promisified execFile reaches `run`.
  function execFile(): void {}
  Object.defineProperty(execFile, Symbol.for('nodejs.util.promisify.custom'), { value: run });
  return { ...actual, execFile };
});

const TEN_MINUTES_MS = 10 * 60_000;
const BASE = 'https://graph.microsoft.com/v1.0/users/user-1/onlineMeetings/MEET-1';
const RESOURCE = "users/user-1/onlineMeetings('MEET-1')/recordings('REC-2')";

let omcRoot: string;
let emitted: { eventId: string; content: string }[];

beforeEach(() => {
  // A folder of its own in the temporary directory: the test neither uses the real home directory nor the system tools.
  omcRoot = mkdtempSync(join(tmpdir(), 'omc-recording-timeout-'));
  programs.durationMs = {};
  programs.runs = [];
  emitted = [];
  vi.stubGlobal('fetch', graphFake);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(omcRoot, { recursive: true, force: true });
});

/** Answers the Graph paths of one recording that has no transcript; every other path is a 404. */
async function graphFake(input: string | URL | Request): Promise<Response> {
  const url = String(input);
  if (url.startsWith('https://login.microsoftonline.com/')) return Response.json({ access_token: 'token', expires_in: 3600 });
  if (url === `${BASE}/recordings/REC-2`) return Response.json({ id: 'REC-2', contentCorrelationId: 'CC-2' });
  if (url === `${BASE}/recordings/REC-2/content`) return new Response('MP4 bytes');
  if (url === `${BASE}/transcripts`) return Response.json({ value: [] });
  return Response.json({ error: { code: 'NotFound' } }, { status: 404 });
}

function jobDeps(extra: { retryDelaysMs?: readonly number[] } = {}): RecordingDeps {
  return {
    omcRoot,
    graph: createGraphClient({ credentials: { tenantId: 'tenant-1', clientId: 'client-1', clientSecret: 'secret-1' } }),
    sttTemplate: '/fake/bin/stt {wav}',
    env: {},
    emit: async (eventId, event) => {
      emitted.push({ eventId, content: event.content });
      return true;
    },
    ...extra,
  };
}

describe('recording job time limits', () => {
  it('does not cut a speech-to-text run off at 10 minutes', async () => {
    programs.durationMs.stt = TEN_MINUTES_MS + 60_000;

    expect(await handleRecordingNotification({ id: 'N-1', resource: RESOURCE }, jobDeps())).toBe('delivered');
    expect(emitted.map((event) => event.eventId)).toEqual(['N-1']);
    expect(emitted[0].content).toContain('hello meeting');
  });

  it('ends a speech-to-text run past its limit with a message that names the limit, and does not retry it', async () => {
    programs.durationMs.stt = STT_TIMEOUT_MS + 60_000;

    expect(await handleRecordingNotification({ id: 'N-2', resource: RESOURCE }, jobDeps({ retryDelaysMs: [0] }))).toBe('failed');
    expect(emitted.map((event) => event.eventId)).toEqual(['N-2:failed']);
    expect(emitted[0].content).toContain(`/fake/bin/stt timed out after ${STT_TIMEOUT_MS / 60_000} minutes`);
    expect(programs.runs.filter((name) => name === 'stt')).toHaveLength(1);
  });

  it('names the 10-minute limit when ffmpeg runs past it, before any speech-to-text run', async () => {
    programs.durationMs.ffmpeg = TEN_MINUTES_MS + 60_000;

    expect(await handleRecordingNotification({ id: 'N-3', resource: RESOURCE }, jobDeps())).toBe('failed');
    expect(emitted.map((event) => event.eventId)).toEqual(['N-3:failed']);
    expect(emitted[0].content).toContain('ffmpeg timed out after 10 minutes');
    expect(programs.runs).not.toContain('stt');
  });
});
