/**
 * The output file of tts: resolved inside the project, refused when it is a symbolic link, written with mode 0600.
 */
export type SpeechCodec = 'mp3' | 'wav';
/** A .wav suffix in any letter case requests WAV; any other suffix requests MP3. */
export declare function requestedCodec(outputPath: string): SpeechCodec;
/**
 * The real path where the file will be written. The file may not exist yet, so the check runs on its directory,
 * which must exist and lie inside the project. A symbolic link at the file name is refused, and so is an existing
 * file that is not an .mp3 or .wav: such a file is never replaced.
 * @throws Error when the path is outside the project, names no file, is a symbolic link, or is a non-audio file.
 */
export declare function outputFile(outputPath: string): string;
/**
 * Writes the audio bytes to `file` with mode 0600 and returns the byte count. The symbolic-link check runs again here:
 * the speech request in between can last up to a minute, and a link may appear at the file name meanwhile.
 */
export declare function writeAudio(file: string, bytes: Buffer): number;
/**
 * The word-timing file beside the audio, checked before any request: it must not be the audio file itself, a symbolic
 * link, or an existing file, so an existing package.json is never replaced.
 * @throws Error when the timing file would be the audio file, is a symbolic link, or already exists.
 */
export declare function checkTimingFile(audio: string, timing: string): void;
/** Writes a text file beside the audio, with mode 0600. The file must be new: `wx` refuses an existing file or link. */
export declare function writeSidecar(file: string, text: string): void;
