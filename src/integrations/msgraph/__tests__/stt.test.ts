import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type GraphClient } from '../client.js';
import { handleTranscriptNotification, TRANSCRIPT_NOTICE, type TranscriptEvent } from '../transcript.js';

// The ffmpeg and speech-to-text commands are shell fakes on PATH, so the test runs on POSIX only.
const RESOURCE = "users/USER-1/onlineMeetings('MEET-2')/transcripts('TR-2')";

let root: string;
let bin: string;
let omcRoot: string;

function fakeGraph(recordingIds: string[]): GraphClient {
  return {
    transcriptContent: vi.fn(async () => null),
    recordingIds: vi.fn(async () => recordingIds),
    recordingContent: vi.fn(async () => new TextEncoder().encode('mp4-bytes')),
  } as unknown as GraphClient;
}

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function jobs(): Record<string, { state: string; reason?: string }> {
  return JSON.parse(readFileSync(join(omcRoot, 'msgraph', 'jobs.json'), 'utf8')) as Record<string, { state: string; reason?: string }>;
}

describe.skipIf(process.platform === 'win32')('transcript from a recording when no transcript exists', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-msgraph-stt-'));
    bin = join(root, 'bin');
    omcRoot = join(root, 'omc');
    mkdirSync(bin);
    // ffmpeg: `-version` succeeds; otherwise the last argument is the output file, which the fake writes.
    script(join(bin, 'ffmpeg'), 'if [ "$1" = "-version" ]; then exit 0; fi\nfor last in "$@"; do :; done\nprintf RIFF > "$last"');
    script(join(bin, 'fake-stt'), 'echo hello');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('puts the speech-to-text result in the event', async () => {
    const emit = vi.fn<(eventId: string, event: TranscriptEvent) => Promise<boolean>>(async () => true);
    const graph = fakeGraph(['REC-1']);
    const outcome = await handleTranscriptNotification(
      { id: 'stt-1', resource: RESOURCE },
      { omcRoot, graph, env: { PATH: `${bin}:${process.env.PATH ?? ''}`, OMC_MSGRAPH_STT_CMD: 'fake-stt {wav}' }, emit },
    );
    expect(outcome).toBe('delivered');
    expect(graph.recordingContent).toHaveBeenCalledWith(expect.objectContaining({ userId: 'USER-1', meetingId: 'MEET-2' }), 'REC-1');
    const [eventId, event] = emit.mock.calls[0];
    expect(eventId).toBe('stt-1');
    expect(event.content).toBe(`${TRANSCRIPT_NOTICE}\n\nhello`);
    expect(event.meta.meeting_id).toBe('MEET-2');
    expect(event.meta.transcript_path.endsWith('transcript.txt')).toBe(true);
    expect(readFileSync(event.meta.transcript_path, 'utf8')).toBe('hello\n');
    expect(jobs()['stt-1']?.state).toBe('delivered');
  });

  it('fails the job with ffmpeg not found when there is no ffmpeg, and downloads nothing', async () => {
    const emit = vi.fn<(eventId: string, event: TranscriptEvent) => Promise<boolean>>(async () => true);
    const empty = join(root, 'empty');
    mkdirSync(empty);
    const graph = fakeGraph(['REC-1']);
    const outcome = await handleTranscriptNotification(
      { id: 'stt-2', resource: RESOURCE },
      { omcRoot, graph, env: { PATH: empty, OMC_MSGRAPH_STT_CMD: 'fake-stt {wav}' }, emit },
    );
    expect(outcome).toBe('failed');
    expect(jobs()['stt-2']).toMatchObject({ state: 'failed', reason: 'ffmpeg not found' });
    expect(graph.recordingContent).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('fails the job when no speech-to-text command is configured', async () => {
    const emit = vi.fn<(eventId: string, event: TranscriptEvent) => Promise<boolean>>(async () => true);
    const outcome = await handleTranscriptNotification(
      { id: 'stt-3', resource: RESOURCE },
      { omcRoot, graph: fakeGraph(['REC-1']), env: { PATH: `${bin}:${process.env.PATH ?? ''}` }, emit },
    );
    expect(outcome).toBe('failed');
    expect(jobs()['stt-3']).toMatchObject({ state: 'failed', reason: 'OMC_MSGRAPH_STT_CMD is not set' });
    expect(emit).not.toHaveBeenCalled();
  });

  it('fails the job when the meeting has neither a transcript nor a recording', async () => {
    const emit = vi.fn<(eventId: string, event: TranscriptEvent) => Promise<boolean>>(async () => true);
    const outcome = await handleTranscriptNotification(
      { id: 'stt-4', resource: RESOURCE },
      {
        omcRoot,
        graph: fakeGraph([]),
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, OMC_MSGRAPH_STT_CMD: 'fake-stt {wav}' },
        emit,
      },
    );
    expect(outcome).toBe('failed');
    expect(jobs()['stt-4']).toMatchObject({ state: 'failed', reason: 'no transcript or recording for the meeting' });
    expect(emit).not.toHaveBeenCalled();
  });
});
