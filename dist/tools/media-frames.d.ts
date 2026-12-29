/**
 * Video frames and audio through ffmpeg, without zod: the contact sheet and the audio that the media understanding hook
 * and the media_read tool use, and the frame helpers of the media_frame tool (media-tools.ts). The hook loads this module
 * from dist, so it must import only Node built-ins. ffmpeg runs with an argv (no shell) from the PATH. A missing binary is reported as
 * "ffmpeg not found"; a run past its deadline is killed.
 */
export interface MediaSettings {
    /** Largest audio file that is transcribed, in bytes. */
    maxBytes: number;
    /** Transcript characters kept in the context for each file. */
    maxChars: number;
    /** Time the media understanding hook may run, in milliseconds. */
    deadlineMs: number;
}
/** The limits of the media understanding hook from the environment; a missing or invalid value takes its default. */
export declare function mediaSettings(env?: Record<string, string | undefined>): MediaSettings;
export interface FfmpegResult {
    code: number | null;
    stderr: string;
}
/** Runs ffmpeg with `args`. Rejects when it cannot start or runs past `timeoutMs` (the child is then killed). */
export declare function runFfmpeg(args: string[], timeoutMs: number): Promise<FfmpegResult>;
/** The duration in seconds from the ffmpeg banner (`Duration: HH:MM:SS.ss`), or null when the banner has none. */
export declare function durationFromBanner(stderr: string): number | null;
/** A part of a video, in seconds from its start: `from` up to `to`, or to the end of the video when `to` is omitted. */
export interface MediaRange {
    from: number;
    to?: number;
}
/**
 * A time in seconds: decimal seconds (`12.5`, `12`) or h, m and s parts (`1h5m42s`). Anything else returns null.
 */
export declare function parseSeconds(text: string): number | null;
/**
 * Writes a 4x4 contact sheet of 16 frames of `file` to `outFile` (PNG), evenly spaced over the video, and returns its
 * duration in seconds. With `range` the 16 frames are spaced over that part of the video instead. A video whose duration
 * ffmpeg does not report gets no sheet, since its frames cannot be spaced. Both ffmpeg runs share `deadlineAt`.
 */
export declare function writeContactSheet(file: string, outFile: string, deadlineAt: number, range?: MediaRange): Promise<{
    duration: number;
}>;
/**
 * Writes the audio of `file`, or of `range` in it, to `outFile` as mono 16 kHz WAV: at most 600 seconds and no more than
 * OMC_MEDIA_MAX_BYTES. Returns true when the audio was cut to fit, false when all of it was written, and null when the
 * ffmpeg banner has no audio stream. A length ffmpeg does not report counts as cut. Both ffmpeg runs share `deadlineAt`.
 */
export declare function extractAudio(file: string, outFile: string, deadlineAt: number, range?: MediaRange): Promise<boolean | null>;
/** The speech environment and whether a remote recognizer was blocked. */
export interface SpeechEnv {
    env: NodeJS.ProcessEnv;
    blocked: boolean;
}
/**
 * The environment of the speech step. With OMC_MEDIA_ASK_REMOTE=1, a remote OMC_VOICE_STT_URL (not on loopback, and no
 * OMC_VOICE_STT_CMD) gets the audio only when OMC_MEDIA_REMOTE=1. Without that switch the URL is removed from a copy of the
 * environment and `blocked` is true, so no request is sent; otherwise the environment is returned unchanged.
 */
export declare function speechEnv(env: NodeJS.ProcessEnv): SpeechEnv;
export type FramePosition = {
    kind: 'frame';
    frame: number;
} | {
    kind: 'seconds';
    seconds: number;
};
/**
 * The position named by `at`: digits only are a frame number (`412`); a decimal is seconds (`12.5`); h, m and s parts
 * are a time (`1h5m42s`, `90s`). Anything else, a negative number included, returns null.
 */
export declare function parsePosition(at: string): FramePosition | null;
/**
 * Writes one frame of `file` at `at` as a PNG under `outDir` and returns its path. A frame number selects the frame by
 * the select filter; a time seeks to it before the input.
 */
export declare function extractFrame(input: {
    file: string;
    at: string;
    outDir: string;
}): Promise<string>;
