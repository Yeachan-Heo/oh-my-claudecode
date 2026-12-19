/**
 * Video frames through ffmpeg: the contact sheet that the media understanding hook adds to the prompt context, and
 * the media_frame tool that writes one frame. ffmpeg runs with an argv (no shell) from the PATH. A missing binary is
 * reported as "ffmpeg not found"; a run past its deadline is killed.
 *
 * media_frame is registered only while OMC_MEDIA_UNDERSTANDING=1 (see opt-in-tools.ts).
 * Source of the frame-by-position behaviour: oh-my-pi prompts/system/video-attachment.md (MIT).
 */

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { resolveToolFile } from './tool-output.js';

const STDERR_LIMIT_BYTES = 64 * 1024;
const SHEET_FRAMES = 16;
const FRAME_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_DEADLINE_MS = 110_000;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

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
    deadlineMs: positiveInteger(env.OMC_MEDIA_DEADLINE_MS, DEFAULT_DEADLINE_MS),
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
  const result = await runFfmpeg(args, FRAME_TIMEOUT_MS);
  if (result.code !== 0) throw new Error(`ffmpeg could not read the frame (exit code ${result.code})`);
  return out;
}

const frameShape = {
  path: z.string().min(1).describe('The video file'),
  at: z.string().min(1).describe('A frame number (412), a time (1h5m42s) or seconds (12.5)'),
};
const frameInput = z.object(frameShape);

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const failed = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export const mediaFrameTool: ToolDef = {
  name: 'media_frame',
  description:
    'Write one frame of a video as a PNG under .omc/artifacts/media and return its path, to read with the Read tool. ' +
    'at is a frame number (412), a time (1h5m42s) or seconds (12.5).',
  annotations: { readOnlyHint: false },
  schema: frameShape,
  handler: async (args) => {
    const input = frameInput.safeParse(args);
    if (!input.success) return failed(`Invalid arguments: ${input.error.issues.map((issue) => issue.message).join('; ')}`);
    if (!parsePosition(input.data.at)) {
      return failed(`Invalid position "${input.data.at}": use a frame number (412), a time (1h5m42s) or seconds (12.5).`);
    }
    try {
      const file = resolveToolFile(input.data.path, { insideProject: false });
      const out = await extractFrame({
        file,
        at: input.data.at,
        outDir: join(validateWorkingDirectory(), '.omc', 'artifacts', 'media'),
      });
      return ok(`Frame written to ${out}. Read it with the Read tool.`);
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
  },
};
