/**
 * Recording jobs of the msgraph source. A recording notification downloads exactly the recording it names, converts it
 * to a mono WAV file with ffmpeg and runs OMC_MSGRAPH_STT_CMD on that file. The command is a template: `{wav}` is
 * replaced by the WAV path. It is split on whitespace and run without a shell, so the template cannot inject arguments.
 * A meeting whose transcript has the recording's contentCorrelationId already has the text, so the job ends as skipped.
 * The recording and the WAV file are removed on every outcome, and again when an attempt starts, because a process that
 * ended mid-download leaves them behind. The transcript text stays once it is written. Retries and the failure event
 * follow the transcript jobs (see transcript.ts).
 */
import { type GraphClient } from './client.js';
import { type JobOutcome, type RetryDeps } from './transcript.js';
export interface RecordingResource {
    userId: string;
    meetingId: string;
    recordingId: string;
}
export interface RecordingDeps extends RetryDeps {
    graph: GraphClient;
    /** OMC_MSGRAPH_STT_CMD, already checked by `sttTemplateFrom`. Undefined when it is not set: the job then fails. */
    sttTemplate: string | undefined;
    /** Used for ffmpeg and the speech-to-text command, so PATH comes from the source's environment. */
    env: NodeJS.ProcessEnv;
}
/** The user, meeting and recording ids of a recording resource, or null for any other resource. */
export declare function parseRecordingResource(resource: string): RecordingResource | null;
/** The speech-to-text command, or undefined when OMC_MSGRAPH_STT_CMD is not set. It must name the WAV file with {wav}. */
export declare function sttTemplateFrom(env: NodeJS.ProcessEnv): string | undefined;
/**
 * Runs the job of one recording notification and reports how it ended. A failure is recorded in jobs.json and emitted
 * once under the id `<notification id>:failed`.
 */
export declare function handleRecordingNotification(notification: {
    id: string;
    resource: string;
}, deps: RecordingDeps): Promise<JobOutcome>;
