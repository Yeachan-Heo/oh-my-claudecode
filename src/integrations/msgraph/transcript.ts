/**
 * Transcript jobs of the msgraph source. A transcript notification fetches the WebVTT once, stores it under the msgraph
 * folder and emits one channel event. Job states live in `jobs.json`, keyed by notification id, so a repeated
 * notification gives no second fetch and no second event, also after a restart.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { truncateUtf8 } from '../../mcp/channel-server.js';
import type { GraphClient } from './client.js';
import { transcribeRecording } from './stt.js';

/** The part of the transcript that goes into the event. The channel frame cuts it further to its own budget. */
export const TRANSCRIPT_EXCERPT_BYTES = 8 * 1024;

export type JobState = 'pending' | 'fetched' | 'stt' | 'delivered' | 'failed';
export type JobOutcome = 'delivered' | 'skipped' | 'failed';

export interface MsgraphJob {
  state: JobState;
  meetingId: string;
  transcriptPath?: string;
  reason?: string;
  updatedAt: string;
}

export interface TranscriptResource {
  meetingId: string;
  transcriptId: string;
}

export interface TranscriptEvent {
  content: string;
  meta: Record<string, string>;
}

export interface TranscriptDeps {
  /** The OMC state root; the transcripts go under `msgraph/`. */
  omcRoot: string;
  graph: GraphClient;
  env: NodeJS.ProcessEnv;
  /** Emits the event with the notification id, and resolves to false when the event is not delivered. */
  emit: (eventId: string, event: TranscriptEvent) => Promise<boolean>;
  /** The wait before each retry of a failed job, one entry per retry. Defaults to TRANSCRIPT_RETRY_DELAYS_MS. */
  retryDelaysMs?: readonly number[];
}

/**
 * The waits before the retries of a failed job: four attempts in all, the last one ten minutes after the third, so a
 * Graph outage or a refused event of a few minutes does not lose the transcript.
 */
export const TRANSCRIPT_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 600_000];

/** Notification ids whose job runs in this process. A repeat of one of them is skipped, not run again. */
const inFlight = new Set<string>();

const TRANSCRIPT_RESOURCE = /^communications\/onlineMeetings(?:\('([^']+)'\)|\/([^/]+))\/transcripts(?:\('([^']+)'\)|\/([^/]+))$/;

/** The meeting and transcript ids of a transcript resource, or null for any other resource. */
export function parseTranscriptResource(resource: string): TranscriptResource | null {
  const match = TRANSCRIPT_RESOURCE.exec(resource);
  if (!match) return null;
  const meetingId = match[1] ?? match[2];
  const transcriptId = match[3] ?? match[4];
  if (!meetingId || !transcriptId) return null;
  return { meetingId, transcriptId };
}

/**
 * Runs the job of one transcript notification and reports how it ended. A failure is recorded in jobs.json and retried
 * after the waits in TRANSCRIPT_RETRY_DELAYS_MS; the outcome is 'failed' only when the last attempt fails.
 */
export async function handleTranscriptNotification(
  notification: { id: string; resource: string },
  deps: TranscriptDeps,
): Promise<JobOutcome> {
  const resource = parseTranscriptResource(notification.resource);
  if (!resource) throw new Error(`not a transcript resource: ${notification.resource}`);
  const previous = readJobs(deps.omcRoot)[notification.id];
  if (inFlight.has(notification.id) || previous?.state === 'delivered') return 'skipped';
  inFlight.add(notification.id);
  try {
    return await runWithRetries(notification.id, resource, deps);
  } finally {
    inFlight.delete(notification.id);
  }
}

async function runWithRetries(id: string, resource: TranscriptResource, deps: TranscriptDeps): Promise<JobOutcome> {
  const delays = deps.retryDelaysMs ?? TRANSCRIPT_RETRY_DELAYS_MS;
  for (let retry = 0; ; retry += 1) {
    const outcome = await runJob(id, resource, deps);
    if (outcome !== 'failed' || retry >= delays.length) return outcome;
    await new Promise<void>((resolve) => setTimeout(resolve, delays[retry]));
  }
}

async function runJob(id: string, resource: TranscriptResource, deps: TranscriptDeps): Promise<JobOutcome> {
  const { meetingId } = resource;
  const dir = join(deps.omcRoot, 'msgraph', safeDirName(meetingId));
  saveJob(deps.omcRoot, id, { state: 'pending', meetingId });
  try {
    const vtt = await deps.graph.transcriptContent(meetingId, resource.transcriptId);
    let text: string;
    let transcriptPath: string;
    if (vtt !== null) {
      transcriptPath = join(dir, 'transcript.vtt');
      writeFile(transcriptPath, dir, vtt);
      saveJob(deps.omcRoot, id, { state: 'fetched', meetingId, transcriptPath });
      text = vtt;
    } else {
      // No transcript: fall back to the recording and speech-to-text.
      const transcript = await transcribeRecording(deps.graph, meetingId, dir, deps.env);
      transcriptPath = transcript.path;
      saveJob(deps.omcRoot, id, { state: 'stt', meetingId, transcriptPath });
      text = transcript.text;
    }
    const delivered = await deps.emit(id, {
      content: truncateUtf8(text, TRANSCRIPT_EXCERPT_BYTES),
      meta: { meeting_id: meetingId, transcript_path: transcriptPath },
    });
    if (!delivered) throw new Error('the channel did not take the event');
    saveJob(deps.omcRoot, id, { state: 'delivered', meetingId, transcriptPath });
    return 'delivered';
  } catch (error) {
    saveJob(deps.omcRoot, id, {
      state: 'failed',
      meetingId,
      reason: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

/** The meeting id as a directory name. An id with other characters gets a hash, so it cannot leave the folder. */
function safeDirName(meetingId: string): string {
  return /^[A-Za-z0-9_-]{1,100}$/.test(meetingId)
    ? meetingId
    : createHash('sha256').update(meetingId).digest('hex').slice(0, 32);
}

function writeFile(path: string, dir: string, text: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staged = `${path}.tmp`;
  writeFileSync(staged, text, { mode: 0o600 });
  renameSync(staged, path);
}

function jobsPath(omcRoot: string): string {
  return join(omcRoot, 'msgraph', 'jobs.json');
}

/** All jobs by notification id. A missing file has none; a file that does not parse is an error, never a reset. */
function readJobs(omcRoot: string): Record<string, MsgraphJob> {
  let text: string;
  try {
    text = readFileSync(jobsPath(omcRoot), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('msgraph jobs.json is not an object');
  return parsed as Record<string, MsgraphJob>;
}

function saveJob(omcRoot: string, id: string, job: Omit<MsgraphJob, 'updatedAt'>): void {
  const jobs = readJobs(omcRoot);
  jobs[id] = { ...job, updatedAt: new Date().toISOString() };
  writeFile(jobsPath(omcRoot), join(omcRoot, 'msgraph'), `${JSON.stringify(jobs, null, 2)}\n`);
}
