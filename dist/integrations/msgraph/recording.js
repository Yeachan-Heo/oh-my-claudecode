/**
 * Recording jobs of the msgraph source. A recording notification downloads exactly the recording it names, converts it
 * to a mono WAV file with ffmpeg and runs OMC_MSGRAPH_STT_CMD on that file. The command is a template: `{wav}` is
 * replaced by the WAV path. It is split on whitespace and run without a shell, so the template cannot inject arguments.
 * A meeting whose transcript has the recording's contentCorrelationId already has the text, so the job ends as skipped.
 * The recording and the WAV file are removed on every outcome, and again when an attempt starts, because a process that
 * ended mid-download leaves them behind. The transcript text stays once it is written. Retries and the failure event
 * follow the transcript jobs (see transcript.ts).
 */
import { execFile } from 'node:child_process';
import { createWriteStream, mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { GraphError, MAX_RECORDING_BYTES } from './client.js';
import { deliverTranscript, hasSettledJob, isTransient, reasonOf, runWithRetries, safeDirName, saveJob, } from './transcript.js';
const execFileAsync = promisify(execFile);
const TOOL_TIMEOUT_MS = 10 * 60_000;
const TOOL_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const RECORDING_RESOURCE = /^users(?:\('([^']+)'\)|\/([^/]+))\/onlineMeetings(?:\('([^']+)'\)|\/([^/]+))\/recordings(?:\('([^']+)'\)|\/([^/]+))$/;
/** Resources whose recording job runs in this process. A repeat of one of them is skipped, not run again. */
const inFlight = new Set();
/** The user, meeting and recording ids of a recording resource, or null for any other resource. */
export function parseRecordingResource(resource) {
    const match = RECORDING_RESOURCE.exec(resource);
    if (!match)
        return null;
    const userId = match[1] ?? match[2];
    const meetingId = match[3] ?? match[4];
    const recordingId = match[5] ?? match[6];
    if (!userId || !meetingId || !recordingId)
        return null;
    // A dot-only id would move the Graph request path up a level, so it is not a recording of this app.
    if ([userId, meetingId, recordingId].some((id) => /^\.+$/.test(id)))
        return null;
    return { userId, meetingId, recordingId };
}
/** The speech-to-text command, or undefined when OMC_MSGRAPH_STT_CMD is not set. It must name the WAV file with {wav}. */
export function sttTemplateFrom(env) {
    const template = env.OMC_MSGRAPH_STT_CMD;
    if (!template)
        return undefined;
    if (!template.includes('{wav}'))
        throw new Error('OMC_MSGRAPH_STT_CMD must contain {wav}');
    return template;
}
/**
 * Runs the job of one recording notification and reports how it ended. A failure is recorded in jobs.json and emitted
 * once under the id `<notification id>:failed`.
 */
export async function handleRecordingNotification(notification, deps) {
    const ref = parseRecordingResource(notification.resource);
    if (!ref)
        throw new Error(`not a recording resource: ${notification.resource}`);
    if (inFlight.has(notification.resource) || hasSettledJob(deps.omcRoot, notification.resource))
        return 'skipped';
    inFlight.add(notification.resource);
    try {
        const job = { id: notification.id, resource: notification.resource, meetingId: ref.meetingId, kind: 'recording' };
        const dir = join(deps.omcRoot, 'msgraph', 'recordings', safeDirName(ref.meetingId), safeDirName(ref.recordingId));
        return await runWithRetries(job, deps, (stored) => runAttempt(job, ref, dir, deps, stored));
    }
    finally {
        inFlight.delete(notification.resource);
    }
}
/** One try of a recording job. A transcript that is already stored is reused, so a retry of the emit does not transcribe again. */
async function runAttempt(job, ref, dir, deps, stored) {
    saveJob(deps.omcRoot, job.id, { state: 'pending', resource: job.resource, meetingId: job.meetingId });
    // The media of an earlier attempt, or of a process that ended mid-download, is not used: this attempt makes its own.
    removeMedia(dir);
    let transcript;
    try {
        if (stored !== undefined) {
            transcript = stored;
        }
        else {
            if (await hasTranscript(ref, deps)) {
                saveJob(deps.omcRoot, job.id, {
                    state: 'skipped',
                    resource: job.resource,
                    meetingId: job.meetingId,
                    reason: 'the meeting has a transcript of this recording',
                });
                return { outcome: 'skipped', retryable: false };
            }
            const sttTemplate = deps.sttTemplate;
            if (sttTemplate === undefined)
                throw new Error('OMC_MSGRAPH_STT_CMD is not set');
            const text = await transcribe(ref, dir, sttTemplate, deps);
            const transcriptPath = join(dir, 'transcript.txt');
            writeFileSync(transcriptPath, `${text}\n`, { mode: 0o600 });
            saveJob(deps.omcRoot, job.id, { state: 'fetched', resource: job.resource, meetingId: job.meetingId, transcriptPath });
            transcript = { text, transcriptPath };
        }
    }
    catch (error) {
        // Nothing was stored by this attempt; a folder with a transcript from an earlier attempt stays.
        removeDirIfEmpty(dir);
        return { outcome: 'failed', retryable: isTransient(error), reason: reasonOf(error) };
    }
    return deliverTranscript(job, deps, transcript);
}
/** True when the meeting has a transcript of this recording: both carry the same contentCorrelationId. */
async function hasTranscript(ref, deps) {
    const correlationId = await deps.graph.recordingCorrelationId(ref.userId, ref.meetingId, ref.recordingId);
    if (correlationId === undefined)
        return false;
    return (await transcriptCorrelationIds(ref, deps)).includes(correlationId);
}
/**
 * The contentCorrelationIds of the meeting's transcripts. Graph answers 403 when the app lacks OnlineMeetingTranscript.Read.All
 * or an administrator has turned transcripts off: then no transcript is known, so the recording is transcribed.
 */
async function transcriptCorrelationIds(ref, deps) {
    try {
        return await deps.graph.transcriptCorrelationIds(ref.userId, ref.meetingId);
    }
    catch (error) {
        if (error instanceof GraphError && error.status === 403)
            return [];
        throw error;
    }
}
/** Downloads the recording, converts it and returns the text of the speech-to-text command. The media files never outlive this call. */
async function transcribe(ref, dir, sttTemplate, deps) {
    // Checked before the download, so a missing tool costs no transfer.
    await runTool('ffmpeg', ['-version'], deps.env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const video = join(dir, 'recording.mp4');
    const wav = join(dir, 'recording.wav');
    try {
        const response = await deps.graph.recordingContent(ref.userId, ref.meetingId, ref.recordingId);
        if (response.body === null)
            throw new Error('the recording has no content');
        await pipeline(Readable.fromWeb(response.body), sizeLimit(), createWriteStream(video, { mode: 0o600 }));
        await runTool('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vn', '-ac', '1', '-ar', '16000', wav], deps.env);
        rmSync(video, { force: true });
        const [command, ...args] = sttTemplate
            .split(/\s+/)
            .filter((part) => part.length > 0)
            .map((part) => part.split('{wav}').join(wav));
        if (command === undefined)
            throw new Error('OMC_MSGRAPH_STT_CMD is empty');
        const text = (await runTool(command, args, deps.env)).trim();
        if (text.length === 0)
            throw new Error('speech-to-text produced no text');
        return text;
    }
    finally {
        removeMedia(dir);
    }
}
function removeMedia(dir) {
    rmSync(join(dir, 'recording.mp4'), { force: true });
    rmSync(join(dir, 'recording.wav'), { force: true });
}
/** Removes the folder of an attempt that stored nothing. A folder that still holds a file is left alone. */
function removeDirIfEmpty(dir) {
    try {
        rmdirSync(dir);
    }
    catch {
        // Not empty, or never made: either way nothing of this attempt is left to remove.
    }
}
/** Fails the stream as soon as it carries more than MAX_RECORDING_BYTES, so a chunked response is cut off too. */
function sizeLimit() {
    let size = 0;
    return new Transform({
        transform(chunk, _encoding, callback) {
            size += chunk.length;
            if (size > MAX_RECORDING_BYTES)
                callback(new GraphError('recording is larger than 1 GiB', 413));
            else
                callback(null, chunk);
        },
    });
}
/** Runs one program without a shell and returns its stdout. A program that is not installed is named in the error. */
async function runTool(file, args, env) {
    try {
        const { stdout } = await execFileAsync(file, args, {
            encoding: 'utf8',
            env,
            timeout: TOOL_TIMEOUT_MS,
            maxBuffer: TOOL_MAX_BUFFER_BYTES,
            windowsHide: true,
        });
        return stdout;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            throw new Error(`${file} not found`);
        throw new Error(`${file} failed`);
    }
}
