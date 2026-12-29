/**
 * The output file of tts: resolved inside the project, refused when it is a symbolic link, written with mode 0600.
 */

import { chmodSync, existsSync, lstatSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { resolveToolFile } from '../tool-output.js';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';

export type SpeechCodec = 'mp3' | 'wav';

/** A .wav suffix in any letter case requests WAV; any other suffix requests MP3. */
export function requestedCodec(outputPath: string): SpeechCodec {
  return extname(outputPath).toLowerCase() === '.wav' ? 'wav' : 'mp3';
}

const AUDIO_SUFFIXES = ['.mp3', '.wav'];

/**
 * The real path where the file will be written. The file may not exist yet, so the check runs on its directory,
 * which must exist and lie inside the project. A symbolic link at the file name is refused, and so is an existing
 * file that is not an .mp3 or .wav: such a file is never replaced.
 * @throws Error when the path is outside the project, names no file, is a symbolic link, or is a non-audio file.
 */
export function outputFile(outputPath: string): string {
  const absolute = isAbsolute(outputPath) ? outputPath : join(validateWorkingDirectory(), outputPath);
  const name = basename(absolute);
  if (name === '' || name === '.' || name === '..') throw new Error(`output_path does not name a file: ${outputPath}`);
  const directory = resolveToolFile(dirname(absolute), { insideProject: true });
  const file = join(directory, name);
  if (isSymbolicLink(file)) throw new Error(`output_path is a symbolic link: ${outputPath}`);
  if (existsSync(file) && !AUDIO_SUFFIXES.includes(extname(file).toLowerCase())) {
    throw new Error(`output_path names an existing file that is not .mp3 or .wav, so it is not replaced: ${outputPath}`);
  }
  return file;
}

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Writes the audio bytes to `file` with mode 0600 and returns the byte count. The symbolic-link check runs again here:
 * the speech request in between can last up to a minute, and a link may appear at the file name meanwhile.
 */
export function writeAudio(file: string, bytes: Buffer): number {
  if (isSymbolicLink(file)) throw new Error(`output_path is a symbolic link: ${file}`);
  writeFileSync(file, bytes, { mode: 0o600 });
  chmodSync(file, 0o600);
  return bytes.length;
}

/**
 * The word-timing file beside the audio, checked before any request: it must not be the audio file itself, a symbolic
 * link, or an existing file, so an existing package.json is never replaced.
 * @throws Error when the timing file would be the audio file, is a symbolic link, or already exists.
 */
export function checkTimingFile(audio: string, timing: string): void {
  if (timing === audio) throw new Error(`word timings would overwrite the audio file: ${audio}`);
  if (isSymbolicLink(timing)) throw new Error(`word-timing file is a symbolic link: ${timing}`);
  if (existsSync(timing)) throw new Error(`word-timing file already exists: ${timing}; remove it or choose another output_path`);
}

/** Writes a text file beside the audio, with mode 0600. The file must be new: `wx` refuses an existing file or link. */
export function writeSidecar(file: string, text: string): void {
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
}
