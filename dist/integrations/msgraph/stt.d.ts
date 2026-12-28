/**
 * Speech-to-text fallback for a meeting that has no transcript. The recording is downloaded, ffmpeg converts it to a mono
 * WAV file, and the command in OMC_MSGRAPH_STT_CMD reads that file. The command is a template: `{wav}` is replaced by
 * the WAV path. It is split on whitespace and run without a shell, so the template cannot inject arguments.
 */
import type { GraphClient, MeetingRef } from './client.js';
export interface RecordingTranscript {
    path: string;
    text: string;
}
/**
 * Downloads the first recording of the meeting, converts it and returns the text the command printed. `dir` holds the
 * recording, the WAV file and the transcript.
 */
export declare function transcribeRecording(graph: GraphClient, meeting: MeetingRef, dir: string, env: NodeJS.ProcessEnv): Promise<RecordingTranscript>;
