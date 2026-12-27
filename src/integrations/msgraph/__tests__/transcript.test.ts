import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphError, type GraphClient } from '../client.js';
import {
  enqueueTranscriptNotification,
  handleTranscriptNotification,
  parseTranscriptResource,
  resumeTranscriptJobs,
  TRANSCRIPT_EXCERPT_BYTES,
  type TranscriptEvent,
} from '../transcript.js';

const RESOURCE = "users/USER-1/onlineMeetings('MEET-1')/transcripts('TR-1')";
const VTT = 'WEBVTT\n\n00:00.000 --> 00:02.000\nhello team\n';

function fakeGraph(overrides: Partial<GraphClient> = {}): GraphClient {
  return {
    tokenHealth: vi.fn(),
    createSubscription: vi.fn(),
    listSubscriptions: vi.fn(),
    updateSubscriptionExpiration: vi.fn(),
    transcriptContent: vi.fn(async () => VTT),
    recordingIds: vi.fn(async () => []),
    recordingContent: vi.fn(),
    postChatMessage: vi.fn(),
    ...overrides,
  } as unknown as GraphClient;
}

let omcRoot: string;

beforeEach(() => {
  omcRoot = mkdtempSync(join(tmpdir(), 'omc-msgraph-transcript-'));
});

afterEach(() => {
  rmSync(omcRoot, { recursive: true, force: true });
});

function harness(graph: GraphClient = fakeGraph()) {
  const emit = vi.fn<(eventId: string, event: TranscriptEvent) => Promise<boolean>>(async () => true);
  return { emit, graph, deps: { omcRoot, graph, env: {}, emit } };
}

function jobs(): Record<string, { state: string; reason?: string }> {
  return JSON.parse(readFileSync(join(omcRoot, 'msgraph', 'jobs.json'), 'utf8')) as Record<string, { state: string; reason?: string }>;
}

describe('parseTranscriptResource', () => {
  it('reads the meeting and transcript ids from quoted or path form and ignores other resources', () => {
    expect(parseTranscriptResource(RESOURCE)).toEqual({ userId: 'USER-1', meetingId: 'MEET-1', transcriptId: 'TR-1' });
    expect(parseTranscriptResource('users/USER-1/onlineMeetings/MEET-1/transcripts/TR-1')).toEqual({
      userId: 'USER-1',
      meetingId: 'MEET-1',
      transcriptId: 'TR-1',
    });
    expect(parseTranscriptResource('communications/onlineMeetings/getAllTranscripts')).toBeNull();
  });
});

describe('transcript job', () => {
  it('fetches the VTT once and emits one event with the meeting id and the transcript path', async () => {
    const { emit, graph, deps } = harness();
    expect(await handleTranscriptNotification({ id: 'n-1', resource: RESOURCE }, deps)).toBe('delivered');

    expect(graph.transcriptContent).toHaveBeenCalledWith(expect.objectContaining({ userId: 'USER-1', meetingId: 'MEET-1' }), 'TR-1');
    const path = join(omcRoot, 'msgraph', 'MEET-1', 'TR-1', 'transcript.vtt');
    expect(readFileSync(path, 'utf8')).toBe(VTT);
    expect(emit).toHaveBeenCalledTimes(1);
    const [eventId, event] = emit.mock.calls[0];
    expect(eventId).toBe('n-1');
    expect(event.meta).toEqual({ meeting_id: 'MEET-1', transcript_path: path });
    expect(event.content).toContain('hello team');
    expect(jobs()['n-1']?.state).toBe('delivered');
  });

  it('gives one event and one fetch when the same notification id comes twice', async () => {
    const { emit, graph, deps } = harness();
    expect(await handleTranscriptNotification({ id: 'n-2', resource: RESOURCE }, deps)).toBe('delivered');
    expect(await handleTranscriptNotification({ id: 'n-2', resource: RESOURCE }, deps)).toBe('skipped');
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('does not start a second fetch while the first one for the same id is still running', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const graph = fakeGraph({
      transcriptContent: vi.fn(async () => {
        await gate;
        return VTT;
      }),
    });
    const { emit, deps } = harness(graph);
    const first = handleTranscriptNotification({ id: 'n-3', resource: RESOURCE }, deps);
    expect(await handleTranscriptNotification({ id: 'n-3', resource: RESOURCE }, deps)).toBe('skipped');
    release();
    expect(await first).toBe('delivered');
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('puts at most 8 KB of the transcript in the event', async () => {
    const big = `WEBVTT\n\n${'a'.repeat(20_000)}`;
    const { emit, deps } = harness(fakeGraph({ transcriptContent: vi.fn(async () => big) }));
    await handleTranscriptNotification({ id: 'n-4', resource: RESOURCE }, deps);
    const content = emit.mock.calls[0][1].content;
    expect(Buffer.byteLength(content)).toBe(TRANSCRIPT_EXCERPT_BYTES);
    expect(TRANSCRIPT_EXCERPT_BYTES).toBe(8 * 1024);
  });

  it('records a failed fetch with its reason and emits nothing', async () => {
    const { emit, deps } = harness(
      fakeGraph({
        transcriptContent: vi.fn(async () => {
          throw new GraphError('Graph transcript: HTTP 500', 500);
        }),
      }),
    );
    expect(await handleTranscriptNotification({ id: 'n-5', resource: RESOURCE }, { ...deps, retryDelaysMs: [] })).toBe('failed');
    expect(emit).not.toHaveBeenCalled();
    expect(jobs()['n-5']).toMatchObject({ state: 'failed', reason: 'Graph transcript: HTTP 500' });
  });

  it('retries a failed fetch inside the same call, without a second notification, and delivers', async () => {
    let calls = 0;
    const graph = fakeGraph({
      transcriptContent: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new GraphError('Graph transcript: HTTP 503', 503);
        return VTT;
      }),
    });
    const { emit, deps } = harness(graph);
    expect(await handleTranscriptNotification({ id: 'n-6', resource: RESOURCE }, { ...deps, retryDelaysMs: [0] })).toBe('delivered');
    expect(graph.transcriptContent).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(jobs()['n-6']?.state).toBe('delivered');
  });

  it('stops after the last retry and keeps the failed job with its reason', async () => {
    const graph = fakeGraph({
      transcriptContent: vi.fn(async () => {
        throw new GraphError('Graph transcript: HTTP 503', 503);
      }),
    });
    const { emit, deps } = harness(graph);
    expect(await handleTranscriptNotification({ id: 'n-8', resource: RESOURCE }, { ...deps, retryDelaysMs: [0, 0] })).toBe('failed');
    expect(graph.transcriptContent).toHaveBeenCalledTimes(3);
    expect(emit).not.toHaveBeenCalled();
    expect(jobs()['n-8']).toMatchObject({ state: 'failed', reason: 'Graph transcript: HTTP 503' });
  });

  it('keeps the job pending while a retry waits, so a stop in the wait resumes it after a restart', async () => {
    const controller = new AbortController();
    const graph = fakeGraph({
      transcriptContent: vi.fn(async () => {
        throw new GraphError('Graph transcript: HTTP 503', 503);
      }),
    });
    const { deps } = harness(graph);
    const stopping = handleTranscriptNotification(
      { id: 'n-10', resource: RESOURCE },
      { ...deps, retryDelaysMs: [60_000], signal: controller.signal },
    );
    await vi.waitFor(() => expect(jobs()['n-10']).toMatchObject({ state: 'pending', reason: 'Graph transcript: HTTP 503' }));
    controller.abort();
    expect(await stopping).toBe('failed');
    expect(jobs()['n-10']?.state).toBe('pending');

    const restarted = harness();
    expect(await resumeTranscriptJobs(restarted.deps)).toEqual(['delivered']);
    expect(restarted.emit).toHaveBeenCalledTimes(1);
    expect(jobs()['n-10']?.state).toBe('delivered');
  });

  it('retries when the channel does not take the event', async () => {
    const { graph, deps } = harness();
    let accepted = false;
    const emit = vi.fn(async () => {
      const ok = accepted;
      accepted = true;
      return ok;
    });
    expect(await handleTranscriptNotification({ id: 'n-9', resource: RESOURCE }, { ...deps, emit, retryDelaysMs: [0] })).toBe('delivered');
    expect(emit).toHaveBeenCalledTimes(2);
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
    expect(jobs()['n-9']?.state).toBe('delivered');
  });

  it('records a pending job with its resource before the job runs', () => {
    expect(enqueueTranscriptNotification({ id: 'e-1', resource: RESOURCE }, omcRoot)).toBe(true);
    const stored = JSON.parse(readFileSync(join(omcRoot, 'msgraph', 'jobs.json'), 'utf8')) as Record<
      string,
      { state: string; resource?: string }
    >;
    expect(stored['e-1']).toMatchObject({ state: 'pending', resource: RESOURCE });
  });

  it('resumes a nonterminal job on startup and does not repeat a delivered one', async () => {
    mkdirSync(join(omcRoot, 'msgraph'), { recursive: true });
    writeFileSync(
      join(omcRoot, 'msgraph', 'jobs.json'),
      JSON.stringify({
        'r-1': { state: 'pending', meetingId: 'MEET-1', resource: RESOURCE, updatedAt: new Date().toISOString() },
        'r-done': { state: 'delivered', meetingId: 'MEET-1', resource: RESOURCE, updatedAt: new Date().toISOString() },
      }),
    );
    const { emit, graph, deps } = harness();

    expect(await resumeTranscriptJobs(deps)).toEqual(['delivered']);

    expect(graph.transcriptContent).toHaveBeenCalledWith(expect.objectContaining({ userId: 'USER-1', meetingId: 'MEET-1' }), 'TR-1');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toBe('r-1');
    expect(jobs()['r-1']?.state).toBe('delivered');
  });

  it('keeps the transcript inside the msgraph folder when the meeting id has path characters', async () => {
    const resource = "users/USER-1/onlineMeetings('../evil/x=')/transcripts('TR-9')";
    const { emit, deps } = harness();
    await handleTranscriptNotification({ id: 'n-7', resource }, deps);
    const path = emit.mock.calls[0][1].meta.transcript_path;
    expect(path.startsWith(join(omcRoot, 'msgraph') + sep)).toBe(true);
    expect(path).not.toContain('evil');
  });
});
