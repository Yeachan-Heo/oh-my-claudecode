/**
 * Recording jobs of the msgraph source. A recording notification downloads exactly the recording it names, converts it
 * to a mono WAV file with ffmpeg and runs OMC_MSGRAPH_STT_CMD on that file. The command is a template: `{wav}` is
 * replaced by the WAV path. It is split on whitespace and run without a shell, so the template cannot inject arguments.
 * A meeting whose transcript has the recording's contentCorrelationId already has the text, so the job ends as skipped.
 * The recording and the WAV file are removed on every outcome.
 */

import { execFile } from 'node:child_process';
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import { truncateUtf8 } from '../../mcp/channel-server.js';
import { type GraphClient, GraphError, MAX_RECORDING_BYTES } from './client.js';
import {
  type JobOutcome,
  readJobs,
  safeDirName,
  saveJob,
  TRANSCRIPT_EXCERPT_BYTES,
  TRANSCRIPT_NOTICE,
  type TranscriptEvent,
} from './transcript.js';

const execFileAsync = promisify(execFile);
const TOOL_TIMEOUT_MS = 10 * 60_000;
const TOOL_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const RECORDING_RESOURCE =
  /^users\/([^/]+)\/onlineMeetings(?:\('([^']+)'\)|\/([^/]+))\/recordings(?:\('([^']+)'\)|\/([^/]+))$/;

/** Notification ids whose recording job runs in this process. A repeat of one of them is skipped, not run again. */
const inFlight = new Set<string>();

export interface RecordingResource {
  userId: string;
  meetingId: string;
  recordingId: string;
}

export interface RecordingDeps {
  omcRoot: string;
  graph: GraphClient;
  /** OMC_MSGRAPH_STT_CMD, already checked by `sttTemplateFrom`. */
  sttTemplate: string;
  /** Used for ffmpeg and the speech-to-text command, so PATH comes from the source's environment. */
  env: NodeJS.ProcessEnv;
  emit: (eventId: string, event: TranscriptEvent) => Promise<boolean>;
}

/** The user, meeting and recording ids of a recording resource, or null for any other resource. */
export function parseRecordingResource(resource: string): RecordingResource | null {
  const match = RECORDING_RESOURCE.exec(resource);
  if (!match) return null;
  const userId = match[1];
  const meetingId = match[2] ?? match[3];
  const recordingId = match[4] ?? match[5];
  if (!userId || !meetingId || !recordingId) return null;
  // A dot-only id would move the Graph request path up a level, so it is not a recording of this app.
  if ([userId, meetingId, recordingId].some((id) => /^\.+$/.test(id))) return null;
  return { userId, meetingId, recordingId };
}

/** The speech-to-text command, or undefined when OMC_MSGRAPH_STT_CMD is not set. It must name the WAV file with {wav}. */
export function sttTemplateFrom(env: NodeJS.ProcessEnv): string | undefined {
  const template = env.OMC_MSGRAPH_STT_CMD;
  if (!template) return undefined;
  if (!template.includes('{wav}')) throw new Error('OMC_MSGRAPH_STT_CMD must contain {wav}');
  return template;
}

/**
 * Runs the job of one recording notification and reports how it ended. A failure is recorded in jobs.json and emitted
 * once under the id `<notification id>:failed`.
 */
export async function handleRecordingNotification(
  notification: { id: string; resource: string },
  deps: RecordingDeps,
): Promise<JobOutcome> {
  const ref = parseRecordingResource(notification.resource);
  if (!ref) throw new Error(`not a recording resource: ${notification.resource}`);
  const previous = readJobs(deps.omcRoot)[notification.id];
  if (inFlight.has(notification.id) || previous?.state === 'delivered' || previous?.state === 'skipped') return 'skipped';
  inFlight.add(notification.id);
  try {
    return await runRecordingJob(notification, ref, deps);
  } finally {
    inFlight.delete(notification.id);
  }
}

async function runRecordingJob(
  notification: { id: string; resource: string },
  ref: RecordingResource,
  deps: RecordingDeps,
): Promise<JobOutcome> {
  const { id, resource } = notification;
  const { meetingId } = ref;
  const dir = join(deps.omcRoot, 'msgraph', 'recordings', safeDirName(meetingId), safeDirName(ref.recordingId));
  saveJob(deps.omcRoot, id, { state: 'pending', resource, meetingId });
  try {
    const correlationId = await deps.graph.recordingCorrelationId(ref.userId, meetingId, ref.recordingId);
    if (correlationId !== undefined && (await deps.graph.transcriptCorrelationIds(ref.userId, meetingId)).includes(correlationId)) {
      saveJob(deps.omcRoot, id, { state: 'skipped', resource, meetingId, reason: 'the meeting has a transcript of this recording' });
      return 'skipped';
    }
    const text = await transcribe(ref, dir, deps);
    const transcriptPath = join(dir, 'transcript.txt');
    writeFileSync(transcriptPath, `${text}\n`, { mode: 0o600 });
    saveJob(deps.omcRoot, id, { state: 'fetched', resource, meetingId, transcriptPath });
    const delivered = await deps.emit(id, {
      content: truncateUtf8(`${TRANSCRIPT_NOTICE}\n\n${text}`, TRANSCRIPT_EXCERPT_BYTES),
      meta: { meeting_id: meetingId, transcript_path: transcriptPath },
    });
    if (!delivered) throw new Error('the channel did not take the event');
    saveJob(deps.omcRoot, id, { state: 'delivered', resource, meetingId, transcriptPath });
    return 'delivered';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    rmSync(dir, { recursive: true, force: true });
    saveJob(deps.omcRoot, id, { state: 'failed', resource, meetingId, reason });
    await deps.emit(`${id}:failed`, {
      content: `Microsoft Graph recording job failed: ${reason}`,
      meta: { meeting_id: meetingId },
    }).catch(() => false);
    return 'failed';
  }
}

/** Downloads the recording, converts it and returns the text of the speech-to-text command. The media files never outlive this call. */
async function transcribe(ref: RecordingResource, dir: string, deps: RecordingDeps): Promise<string> {
  // Checked before the download, so a missing tool costs no transfer.
  await runTool('ffmpeg', ['-version'], deps.env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const video = join(dir, 'recording.mp4');
  const wav = join(dir, 'recording.wav');
  try {
    const response = await deps.graph.recordingContent(ref.userId, ref.meetingId, ref.recordingId);
    if (response.body === null) throw new Error('the recording has no content');
    await pipeline(
      Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
      sizeLimit(),
      createWriteStream(video, { mode: 0o600 }),
    );
    await runTool('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vn', '-ac', '1', '-ar', '16000', wav], deps.env);
    rmSync(video, { force: true });
    const [command, ...args] = deps.sttTemplate
      .split(/\s+/)
      .filter((part) => part.length > 0)
      .map((part) => part.split('{wav}').join(wav));
    if (command === undefined) throw new Error('OMC_MSGRAPH_STT_CMD is empty');
    const text = (await runTool(command, args, deps.env)).trim();
    if (text.length === 0) throw new Error('speech-to-text produced no text');
    return text;
  } finally {
    rmSync(video, { force: true });
    rmSync(wav, { force: true });
  }
}

/** Fails the stream as soon as it carries more than MAX_RECORDING_BYTES, so a chunked response is cut off too. */
function sizeLimit(): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > MAX_RECORDING_BYTES) callback(new GraphError('recording is larger than 1 GiB', 413));
      else callback(null, chunk);
    },
  });
}

/** Runs one program without a shell and returns its stdout. A program that is not installed is named in the error. */
async function runTool(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync(file, args, {
      encoding: 'utf8',
      env,
      timeout: TOOL_TIMEOUT_MS,
      maxBuffer: TOOL_MAX_BUFFER_BYTES,
      windowsHide: true,
    });
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${file} not found`);
    throw new Error(`${file} failed`);
  }
}
