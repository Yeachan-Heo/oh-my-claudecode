import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphError, type GraphClient } from '../client.js';
import {
  handleTranscriptNotification,
  readJobs,
  TRANSCRIPT_NOTICE,
  TRANSCRIPT_RETRY_DELAYS_MS,
  type TranscriptEvent,
} from '../transcript.js';

const RESOURCE = "users/user-1/onlineMeetings('MEET-1')/transcripts('TR-1')";
const OTHER_RESOURCE = "users/user-1/onlineMeetings('MEET-1')/transcripts('TR-2')";
const VTT = 'WEBVTT\n\n00:00.000 --> 00:02.000\nhello team\n';

let omcRoot: string;

beforeEach(() => {
  omcRoot = mkdtempSync(join(tmpdir(), 'omc-transcript-hardening-'));
});

afterEach(() => {
  rmSync(omcRoot, { recursive: true, force: true });
  vi.useRealTimers();
});

function graphWith(transcriptContent: () => Promise<string | null>): GraphClient {
  return { transcriptContent: vi.fn(transcriptContent) } as unknown as GraphClient;
}

function depsFor(graph: GraphClient, emit = vi.fn(async (_id: string, _event: TranscriptEvent) => true), extra = {}) {
  return { omcRoot, graph, emit, ...extra };
}

const outage = async (): Promise<string | null> => {
  throw new GraphError('Graph transcript: HTTP 503', 503);
};

describe('transcript retries are opt-in and bounded', () => {
  it('makes one attempt by default, so a failed fetch is not retried', async () => {
    const graph = graphWith(outage);
    expect(await handleTranscriptNotification({ id: 'h-1', resource: RESOURCE }, depsFor(graph))).toBe('failed');
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
  });

  it('waits 30 s, 2 min and 10 min between the four attempts with the default delays', async () => {
    expect(TRANSCRIPT_RETRY_DELAYS_MS).toEqual([30_000, 120_000, 600_000]);
    vi.useFakeTimers();
    let calls = 0;
    const graph = graphWith(async () => {
      calls += 1;
      if (calls < 4) throw new GraphError('Graph transcript: HTTP 503', 503);
      return VTT;
    });
    const pending = handleTranscriptNotification(
      { id: 'h-2', resource: RESOURCE },
      depsFor(graph, undefined, { retryDelaysMs: TRANSCRIPT_RETRY_DELAYS_MS }),
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(graph.transcriptContent).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120_000 - 1);
    expect(graph.transcriptContent).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(graph.transcriptContent).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(graph.transcriptContent).toHaveBeenCalledTimes(4);
    expect(await pending).toBe('delivered');
  });

  it('answers a repeat of the notification during the wait with skipped', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const graph = graphWith(async () => {
      calls += 1;
      if (calls === 1) throw new GraphError('Graph transcript: HTTP 503', 503);
      return VTT;
    });
    const pending = handleTranscriptNotification(
      { id: 'h-3', resource: RESOURCE },
      depsFor(graph, undefined, { retryDelaysMs: TRANSCRIPT_RETRY_DELAYS_MS }),
    );
    expect(await handleTranscriptNotification({ id: 'h-3', resource: RESOURCE }, depsFor(graph))).toBe('skipped');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toBe('delivered');
    expect(graph.transcriptContent).toHaveBeenCalledTimes(2);
  });

  it('retries a network error, a timeout and a 429, and delivers on the fourth attempt', async () => {
    const outcomes: (() => Promise<string>)[] = [
      async () => {
        throw new TypeError('fetch failed');
      },
      async () => {
        throw new DOMException('the request timed out', 'TimeoutError');
      },
      async () => {
        throw new GraphError('Graph transcript: HTTP 429', 429);
      },
    ];
    const graph = graphWith(async () => (outcomes.shift() ?? (async () => VTT))());
    const emit = vi.fn(async (_id: string, _event: TranscriptEvent) => true);
    expect(await handleTranscriptNotification({ id: 'h-9', resource: RESOURCE }, depsFor(graph, emit, { retryDelaysMs: [0, 0, 0] }))).toBe(
      'delivered',
    );
    expect(graph.transcriptContent).toHaveBeenCalledTimes(4);
    expect(emit.mock.calls.map((call) => call[0])).toEqual(['h-9']);
  });

  it('keeps the job pending while it waits for a retry, so a hard stop leaves a job that a restart runs again', async () => {
    vi.useFakeTimers();
    const graph = graphWith(outage);
    const pending = handleTranscriptNotification({ id: 'h-10', resource: RESOURCE }, depsFor(graph, undefined, { retryDelaysMs: [60_000] }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readJobs(omcRoot)['h-10']?.state).toBe('pending');
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await pending).toBe('failed');
    expect(readJobs(omcRoot)['h-10']).toMatchObject({ state: 'failed', reason: 'Graph transcript: HTTP 503' });
  });

  it('takes one job and one event for two notifications of the same transcript', async () => {
    const graph = graphWith(async () => 'WEBVTT\n');
    const emit = vi.fn(async (_id: string, _event: TranscriptEvent) => true);
    const deps = depsFor(graph, emit);
    expect(
      await Promise.all([
        handleTranscriptNotification({ id: 'h-11', resource: RESOURCE }, deps),
        handleTranscriptNotification({ id: 'h-12', resource: RESOURCE }, deps),
      ]),
    ).toEqual(['delivered', 'skipped']);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
  });

  it('does not retry a 403 from Graph, because a permission error does not heal by waiting', async () => {
    const graph = graphWith(async () => {
      throw new GraphError('Graph transcript: HTTP 403', 403);
    });
    expect(await handleTranscriptNotification({ id: 'h-4', resource: RESOURCE }, depsFor(graph, undefined, { retryDelaysMs: [0, 0] }))).toBe(
      'failed',
    );
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
  });

  it('does not emit the transcript again when emit threw after it had delivered the event', async () => {
    const graph = graphWith(async () => VTT);
    const emit = vi.fn(async (_id: string, _event: TranscriptEvent): Promise<boolean> => {
      throw new Error('write failed after delivery');
    });
    expect(await handleTranscriptNotification({ id: 'h-5', resource: RESOURCE }, depsFor(graph, emit, { retryDelaysMs: [0, 0] }))).toBe(
      'failed',
    );
    expect(emit.mock.calls.filter((call) => call[0] === 'h-5')).toHaveLength(1);
  });

  it('retries only the emit when the channel refuses it, and reuses the stored transcript', async () => {
    const graph = graphWith(async () => VTT);
    let accepted = false;
    const emit = vi.fn(async (_id: string, _event: TranscriptEvent) => {
      const ok = accepted;
      accepted = true;
      return ok;
    });
    expect(await handleTranscriptNotification({ id: 'h-6', resource: RESOURCE }, depsFor(graph, emit, { retryDelaysMs: [0] }))).toBe(
      'delivered',
    );
    expect(graph.transcriptContent).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls[0][1].meta.transcript_path).toBe(emit.mock.calls[1][1].meta.transcript_path);
  });

  it('keeps two transcripts of one meeting in separate files', async () => {
    const graph = graphWith(async () => VTT);
    const emit = vi.fn(async (_id: string, _event: TranscriptEvent) => true);
    const deps = depsFor(graph, emit);
    expect(await handleTranscriptNotification({ id: 'h-7a', resource: RESOURCE }, deps)).toBe('delivered');
    expect(await handleTranscriptNotification({ id: 'h-7b', resource: OTHER_RESOURCE }, deps)).toBe('delivered');
    const [first, second] = emit.mock.calls.map((call) => call[1].meta.transcript_path);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
  });

  it('marks the event content as untrusted meeting speech before the transcript text', async () => {
    const emit = vi.fn(async (_id: string, _event: TranscriptEvent) => true);
    await handleTranscriptNotification({ id: 'h-8', resource: RESOURCE }, depsFor(graphWith(async () => VTT), emit));
    const content = emit.mock.calls[0][1].content;
    expect(content.startsWith(TRANSCRIPT_NOTICE)).toBe(true);
    expect(content).toContain('hello team');
  });
});
