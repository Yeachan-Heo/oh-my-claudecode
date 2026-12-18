/**
 * The output file of tts: resolved inside the project, refused when it is a symbolic link, written with mode 0600.
 */

import { chmodSync, lstatSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { resolveToolFile } from '../tool-output.js';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';

export type SpeechCodec = 'mp3' | 'wav';

/** A .wav suffix in any letter case requests WAV; any other suffix requests MP3. */
export function requestedCodec(outputPath: string): SpeechCodec {
  return extname(outputPath).toLowerCase() === '.wav' ? 'wav' : 'mp3';
}

/**
 * The real path where the file will be written. The file does not exist yet, so the check runs on its directory,
 * which must exist and lie inside the project. A symbolic link at the file name is refused.
 * @throws Error when the path is outside the project, names no file, or is a symbolic link.
 */
export function outputFile(outputPath: string): string {
  const absolute = isAbsolute(outputPath) ? outputPath : join(validateWorkingDirectory(), outputPath);
  const name = basename(absolute);
  if (name === '' || name === '.' || name === '..') throw new Error(`output_path does not name a file: ${outputPath}`);
  const directory = resolveToolFile(dirname(absolute), { insideProject: true });
  const file = join(directory, name);
  if (isSymbolicLink(file)) throw new Error(`output_path is a symbolic link: ${outputPath}`);
  return file;
}

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Writes the audio bytes to `file` with mode 0600 and returns the byte count. */
export function writeAudio(file: string, bytes: Buffer): number {
  writeFileSync(file, bytes, { mode: 0o600 });
  chmodSync(file, 0o600);
  return bytes.length;
}

/** Writes a text file beside the audio, with mode 0600. */
export function writeSidecar(file: string, text: string): void {
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}
