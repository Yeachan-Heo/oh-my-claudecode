/**
 * Video frames through ffmpeg, without zod: the contact sheet that the media understanding hook adds to the prompt
 * context, and the frame helpers of the media_frame tool (media-tools.ts). The hook loads this module from dist, so it
 * must import only Node built-ins. ffmpeg runs with an argv (no shell) from the PATH. A missing binary is reported as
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
/**
 * Writes a 4x4 contact sheet of 16 frames of `file` to `outFile` (PNG), evenly spaced over the video, and returns its
 * duration in seconds. A video whose duration ffmpeg does not report gets no sheet, since its frames cannot be spaced.
 * Both ffmpeg runs share `deadlineAt`.
 */
export declare function writeContactSheet(file: string, outFile: string, deadlineAt: number): Promise<{
    duration: number;
}>;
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
