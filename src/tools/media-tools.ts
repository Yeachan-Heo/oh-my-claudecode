/**
 * Video frames through ffmpeg: the contact sheet that the media understanding hook adds to the prompt context, and
 * the media_frame tool that writes one frame. ffmpeg runs with an argv (no shell) from the PATH. A missing binary is
 * reported as "ffmpeg not found"; a run past its deadline is killed.
 */

import { spawn } from 'child_process';

const STDERR_LIMIT_BYTES = 64 * 1024;
const SHEET_FRAMES = 16;

export interface FfmpegResult {
  code: number | null;
  stderr: string;
}

/** Runs ffmpeg with `args`. Rejects when it cannot start or runs past `timeoutMs` (the child is then killed). */
export function runFfmpeg(args: string[], timeoutMs: number): Promise<FfmpegResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const finish = (error: Error | null, value?: FfmpegResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value as FfmpegResult);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`ffmpeg passed the time limit of ${timeoutMs} ms`));
    }, timeoutMs);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < STDERR_LIMIT_BYTES) stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ENOENT' ? new Error('ffmpeg not found') : new Error(`ffmpeg failed to start: ${error.message}`));
    });
    child.on('close', (code) => finish(null, { code, stderr }));
  });
}

/** The duration in seconds from the ffmpeg banner (`Duration: HH:MM:SS.ss`), or null when the banner has none. */
export function durationFromBanner(stderr: string): number | null {
  const match = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

/** Milliseconds left until `deadlineAt`; throws when none is left, so no ffmpeg run starts after the deadline. */
function remainingMs(deadlineAt: number): number {
  const left = deadlineAt - Date.now();
  if (left <= 0) throw new Error('deadline reached');
  return left;
}

/**
 * Writes a 4x4 contact sheet of evenly spaced frames of `file` to `outFile` (PNG) and returns the duration of the
 * video in seconds, or null when ffmpeg does not report one. Both ffmpeg runs share `deadlineAt`.
 */
export async function writeContactSheet(
  file: string,
  outFile: string,
  deadlineAt: number,
): Promise<{ duration: number | null }> {
  // Without an output file ffmpeg exits with an error after it has printed the banner, which is all this run is for.
  const probe = await runFfmpeg(['-hide_banner', '-i', file], remainingMs(deadlineAt));
  const duration = durationFromBanner(probe.stderr);
  const interval = duration !== null && duration > SHEET_FRAMES ? Math.ceil(duration / SHEET_FRAMES) : 1;
  const sheet = await runFfmpeg(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      file,
      '-vf',
      `fps=1/${interval},scale=320:-2,tile=4x4`,
      '-frames:v',
      '1',
      outFile,
    ],
    remainingMs(deadlineAt),
  );
  if (sheet.code !== 0) throw new Error(`ffmpeg could not build the contact sheet (exit code ${sheet.code})`);
  return { duration };
}
