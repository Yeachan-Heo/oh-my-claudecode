/**
 * Records one utterance to a WAV file.
 *
 * OMC_VOICE_REC_CMD is an argv template with `{audio_path}`; it runs until it
 * exits by itself. Without it SoX `rec` records and stops after two seconds of
 * silence, with at most 30 seconds. If `rec` is not installed, ffmpeg records
 * from the default input until ENTER is pressed (Linux: pulse, macOS: avfoundation).
 * The ENTER-to-stop mode follows aider website/docs/usage/voice.md (Apache-2.0).
 */
export interface RecordOptions {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
}
export declare function recordUtterance(audioPath: string, options?: RecordOptions): Promise<void>;
