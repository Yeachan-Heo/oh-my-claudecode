/**
 * Video frames and audio through ffmpeg, without zod: the contact sheet and the audio that the media understanding hook
 * and the media_read tool use, and the frame helpers of the media_frame tool (media-tools.ts). The hook loads this module
 * from dist, so it must import only Node built-ins. ffmpeg runs with an argv (no shell) from the PATH. A missing binary is reported as
 * "ffmpeg not found"; a run past its deadline is killed.
 */

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, rmSync, statSync } from 'fs';
import { join } from 'path';

const STDERR_LIMIT_BYTES = 64 * 1024;
const SHEET_FRAMES = 16;
const FRAME_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_DEADLINE_MS = 110_000;
// The host ends the hook near 120 s (scripts/run.cjs) and then drops its output, so the step stays below 110 s.
const MAX_DEADLINE_MS = 110_000;
// The audio for speech: mono 16 kHz 16-bit WAV, 32000 bytes a second, after a 44-byte header.
const AUDIO_BYTES_PER_SECOND = 32_000;
const WAV_HEADER_BYTES = 44;
// A video is read for speech up to this many seconds; a longer one is cut.
const AUDIO_MAX_SECONDS = 600;
const AUDIO_STREAM = /Stream #\d+:\d+[^\n]*: Audio:/;
export interface MediaSettings {
  /** Largest audio file that is transcribed, in bytes. */
  maxBytes: number;
  /** Transcript characters kept in the context for each file. */
  maxChars: number;
  /** Time the media understanding hook may run, in milliseconds. */
  deadlineMs: number;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

/** The limits of the media understanding hook from the environment; a missing or invalid value takes its default. */
export function mediaSettings(env: Record<string, string | undefined> = process.env): MediaSettings {
  return {
    maxBytes: positiveInteger(env.OMC_MEDIA_MAX_BYTES, DEFAULT_MAX_BYTES),
    maxChars: positiveInteger(env.OMC_MEDIA_MAX_CHARS, DEFAULT_MAX_CHARS),
    deadlineMs: Math.min(positiveInteger(env.OMC_MEDIA_DEADLINE_MS, DEFAULT_DEADLINE_MS), MAX_DEADLINE_MS),
  };
}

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

/** A part of a video, in seconds from its start: `from` up to `to`, or to the end of the video when `to` is omitted. */
export interface MediaRange {
  from: number;
  to?: number;
}

/** The start and length in seconds of `range` within a video of `duration` seconds. An empty range, or one that starts or ends past the video, is an error. */
function windowOf(range: MediaRange, duration: number): { start: number; length: number } {
  const to = range.to ?? duration;
  if (range.from >= duration) throw new Error(`range starts at ${range.from} s, past the end of the video (${duration} s)`);
  if (to > duration) throw new Error(`range ends at ${to} s, past the end of the video (${duration} s)`);
  if (to <= range.from) throw new Error(`range ends at ${to} s, before it starts at ${range.from} s`);
  return { start: range.from, length: to - range.from };
}

/**
 * A time in seconds: decimal seconds (`12.5`, `12`) or h, m and s parts (`1h5m42s`). Anything else returns null.
 */
export function parseSeconds(text: string): number | null {
  const trimmed = text.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const position = parsePosition(trimmed);
  return position?.kind === 'seconds' ? position.seconds : null;
}

/**
 * Writes a 4x4 contact sheet of 16 frames of `file` to `outFile` (PNG), evenly spaced over the video, and returns its
 * duration in seconds. With `range` the 16 frames are spaced over that part of the video instead. A video whose duration
 * ffmpeg does not report gets no sheet, since its frames cannot be spaced. Both ffmpeg runs share `deadlineAt`.
 */
export async function writeContactSheet(
  file: string,
  outFile: string,
  deadlineAt: number,
  range?: MediaRange,
): Promise<{ duration: number }> {
  // Without an output file ffmpeg exits with an error after it has printed the banner, which is all this run is for.
  const probe = await runFfmpeg(['-hide_banner', '-i', file], remainingMs(deadlineAt));
  const duration = durationFromBanner(probe.stderr);
  if (duration === null || duration <= 0) {
    throw new Error('ffmpeg reported no duration, so the frames cannot be spaced evenly');
  }
  const { start, length } = range ? windowOf(range, duration) : { start: 0, length: duration };
  // The fps filter emits one frame per slot of length / 16 seconds, from the first frame on: 16 slots, evenly spaced.
  const rate = (SHEET_FRAMES / length).toFixed(6);
  // A part of the video is read from its start: the input seek and length keep the other frames out.
  const part = range ? ['-ss', String(start), '-t', String(length)] : [];
  // A sheet left by an earlier run at the same path must not pass for this run's output.
  rmSync(outFile, { force: true });
  const sheet = await runFfmpeg(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      ...part,
      '-i',
      file,
      '-vf',
      `fps=${rate},scale=320:-2,tile=4x4`,
      '-frames:v',
      '1',
      outFile,
    ],
    remainingMs(deadlineAt),
  );
  if (sheet.code !== 0) throw new Error(`ffmpeg could not build the contact sheet (exit code ${sheet.code})`);
  // ffmpeg exits 0 without writing a file when the video is too short for a frame at this interval.
  if (!existsSync(outFile) || statSync(outFile).size === 0) {
    throw new Error('ffmpeg wrote no contact sheet (the video may be too short)');
  }
  return { duration };
}

/**
 * Writes the audio of `file`, or of `range` in it, to `outFile` as mono 16 kHz WAV: at most 600 seconds and no more than
 * OMC_MEDIA_MAX_BYTES. Returns true when the audio was cut to fit, false when all of it was written, and null when the
 * ffmpeg banner has no audio stream. A length ffmpeg does not report counts as cut. Both ffmpeg runs share `deadlineAt`.
 */
export async function extractAudio(
  file: string,
  outFile: string,
  deadlineAt: number,
  range?: MediaRange,
): Promise<boolean | null> {
  const probe = await runFfmpeg(['-hide_banner', '-i', file], remainingMs(deadlineAt));
  if (!AUDIO_STREAM.test(probe.stderr)) return null;
  const maxSeconds = Math.min(
    AUDIO_MAX_SECONDS,
    Math.floor((mediaSettings().maxBytes - WAV_HEADER_BYTES) / AUDIO_BYTES_PER_SECOND),
  );
  if (maxSeconds < 1) throw new Error('OMC_MEDIA_MAX_BYTES is too small for one second of audio');
  const duration = durationFromBanner(probe.stderr);
  let start = 0;
  let wanted = Number.POSITIVE_INFINITY; // seconds of audio before the cut; unknown without a duration
  if (range) {
    if (duration === null) throw new Error('ffmpeg reported no duration, so the range cannot be checked');
    const part = windowOf(range, duration);
    start = part.start;
    wanted = part.length;
  } else if (duration !== null) {
    wanted = duration;
  }
  const seconds = Math.min(wanted, maxSeconds);
  const seek = range ? ['-ss', String(start)] : [];
  // A WAV left by an earlier run at the same path must not pass for this run's output.
  rmSync(outFile, { force: true });
  const extract = await runFfmpeg(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      ...seek,
      '-i',
      file,
      '-t',
      String(seconds),
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      outFile,
    ],
    remainingMs(deadlineAt),
  );
  if (extract.code !== 0) throw new Error(`ffmpeg could not extract the audio (exit code ${extract.code})`);
  if (!existsSync(outFile) || statSync(outFile).size === 0) throw new Error('ffmpeg wrote no audio');
  return wanted > maxSeconds;
}

/** The speech environment and whether a remote recognizer was blocked. */
export interface SpeechEnv {
  env: NodeJS.ProcessEnv;
  blocked: boolean;
}

/** True for a URL whose host is localhost, 127.0.0.1 or ::1: the hosts a recognizer may reach without OMC_MEDIA_REMOTE. */
function isLoopbackUrl(text: string): boolean {
  try {
    const host = new URL(text).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * The environment of the speech step. With OMC_MEDIA_ASK_REMOTE=1, a remote OMC_VOICE_STT_URL (not on loopback, and no
 * OMC_VOICE_STT_CMD) gets the audio only when OMC_MEDIA_REMOTE=1. Without that switch the URL is removed from a copy of the
 * environment and `blocked` is true, so no request is sent; otherwise the environment is returned unchanged.
 */
export function speechEnv(env: NodeJS.ProcessEnv): SpeechEnv {
  const url = env.OMC_VOICE_STT_URL?.trim() ?? '';
  const remoteAsked = env.OMC_MEDIA_ASK_REMOTE === '1' && env.OMC_MEDIA_REMOTE !== '1';
  if (!remoteAsked || !url || env.OMC_VOICE_STT_CMD?.trim() || isLoopbackUrl(url)) return { env, blocked: false };
  const kept = { ...env };
  delete kept.OMC_VOICE_STT_URL;
  return { env: kept, blocked: true };
}

export type FramePosition = { kind: 'frame'; frame: number } | { kind: 'seconds'; seconds: number };

const TIME_PARTS = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/;

/**
 * The position named by `at`: digits only are a frame number (`412`); a decimal is seconds (`12.5`); h, m and s parts
 * are a time (`1h5m42s`, `90s`). Anything else, a negative number included, returns null.
 */
export function parsePosition(at: string): FramePosition | null {
  const text = at.trim();
  if (/^\d+$/.test(text)) return { kind: 'frame', frame: Number(text) };
  if (/^\d+\.\d+$/.test(text)) return { kind: 'seconds', seconds: Number(text) };
  const parts = TIME_PARTS.exec(text);
  if (!parts || !(parts[1] || parts[2] || parts[3])) return null;
  const seconds = Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
  return { kind: 'seconds', seconds };
}

/**
 * Writes one frame of `file` at `at` as a PNG under `outDir` and returns its path. A frame number selects the frame by
 * the select filter; a time seeks to it before the input.
 */
export async function extractFrame(input: { file: string; at: string; outDir: string }): Promise<string> {
  const position = parsePosition(input.at);
  if (!position) throw new Error(`invalid position "${input.at}": use a frame number (412), a time (1h5m42s) or seconds (12.5)`);
  const key = createHash('sha256').update(`${input.file}\n${input.at}`).digest('hex').slice(0, 16);
  const name = position.kind === 'frame' ? `${key}-frame-${position.frame}.png` : `${key}-time-${position.seconds}.png`;
  mkdirSync(input.outDir, { recursive: true });
  const out = join(input.outDir, name);
  const args =
    position.kind === 'frame'
      ? ['-hide_banner', '-loglevel', 'error', '-y', '-i', input.file, '-vf', `select=eq(n\\,${position.frame})`, '-frames:v', '1', out]
      : ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(position.seconds), '-i', input.file, '-frames:v', '1', out];
  // A frame left by an earlier call at the same name must not pass for this run's output.
  rmSync(out, { force: true });
  const result = await runFfmpeg(args, FRAME_TIMEOUT_MS);
  if (result.code !== 0) throw new Error(`ffmpeg could not read the frame (exit code ${result.code})`);
  // ffmpeg exits 0 without writing a file when the position is past the end of the video.
  if (!existsSync(out) || statSync(out).size === 0) {
    throw new Error('no frame at that position (past the end of the video?)');
  }
  return out;
}

