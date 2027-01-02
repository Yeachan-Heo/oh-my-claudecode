/**
 * The media tools. media_frame writes one frame of a video as a PNG under .omc/artifacts/media. media_read writes the
 * contact sheet of a video, and with speech on, the transcript of its audio as untrusted text. The frame and sheet helpers
 * are in media-frames.ts, which the media understanding hook loads without this module's zod import.
 *
 * media_frame is registered only while OMC_MEDIA_UNDERSTANDING=1; media_read also needs OMC_MEDIA_VIDEO_SPEECH=1 (see
 * opt-in-tools.ts).
 * Source of the frame-by-position behaviour: oh-my-pi prompts/system/video-attachment.md (MIT).
 */

import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { z } from 'zod';
import { offRecordMarkedSync } from '../../scripts/lib/off-record-gate.mjs';
import type { ToolDef } from '../mcp/tool-registry.js';
import { projectOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { transcribeQueued } from '../voice/stt.js';
import {
  extractAudio,
  extractFrame,
  mediaSettings,
  parsePosition,
  parseSeconds,
  speechEnv,
  writeContactSheet,
  type MediaRange,
} from './media-frames.js';
import { frameUntrusted, resolveToolFile } from './tool-output.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const frameShape = {
  path: z.string().min(1).describe('The video file'),
  at: z.string().min(1).describe('A frame number (412), a time (1h5m42s) or seconds (12.5)'),
};
const frameInput = z.object(frameShape);
const readShape = {
  path: z.string().min(1).describe('The video file'),
  from: z.string().min(1).optional().describe('Where the part starts: seconds (12.5) or a time (1h5m42s). Default: the start'),
  to: z.string().min(1).optional().describe('Where the part ends, in the same form. Default: the end'),
};
const readInput = z.object(readShape);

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
        outDir: join(projectOmcRoot(validateWorkingDirectory()), 'artifacts', 'media'),
      });
      return ok(`Frame written to ${out}. Read it with the Read tool.`);
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
  },
};

/** The part named by from and to, or undefined when neither is given. A value that is not a time throws. */
function rangeOf(input: { from?: string; to?: string }): MediaRange | undefined {
  if (input.from === undefined && input.to === undefined) return undefined;
  const from = input.from === undefined ? 0 : parseSeconds(input.from);
  if (from === null) throw new Error(`Invalid from "${input.from}": use seconds (12.5) or a time (1h5m42s).`);
  const to = input.to === undefined ? undefined : parseSeconds(input.to);
  if (to === null) throw new Error(`Invalid to "${input.to}": use seconds (12.5) or a time (1h5m42s).`);
  return { from, to };
}

/**
 * The transcript of the audio of `file` (of `range` when given), framed as untrusted text. Null when the video has no
 * audio stream. A failed transcription is one line that says why, so the contact sheet stays in the answer. The WAV is
 * made in a scratch directory that is removed when the step ends.
 */
async function speechText(file: string, range: MediaRange | undefined, deadlineAt: number): Promise<string | null> {
  const settings = mediaSettings();
  const speech = speechEnv(process.env);
  const scratch = mkdtempSync(join(tmpdir(), 'omc-media-'));
  const wav = join(scratch, 'speech.wav');
  const isOffRecord = () => offRecordMarkedSync(process.env.CLAUDE_CODE_SESSION_ID);
  try {
    const cut = await extractAudio(file, wav, deadlineAt, range);
    if (cut === null) return null;
    const transcript = await transcribeQueued(wav, {
      env: speech.env,
      offRecord: isOffRecord(),
      maxBytes: settings.maxBytes,
      deadlineAt,
    });
    const notes = [
      transcript.truncated ? '[transcript cut: the recognizer output was over its limit; the rest of the recording was not read]' : '',
      cut ? '[audio cut: the video has more audio than one read takes (600 s or OMC_MEDIA_MAX_BYTES); the rest was not transcribed]' : '',
    ].filter((line) => line !== '');
    if (transcript.text === '') return ['No speech was recognized in the audio.', ...notes].join('\n');
    const text =
      transcript.text.length > settings.maxChars
        ? `${transcript.text.slice(0, settings.maxChars)}\n[transcript cut: ${transcript.text.length - settings.maxChars} characters left out]`
        : transcript.text;
    return frameUntrusted([...notes, text].join('\n'), { tool: 'media_read', source: 'audio-transcript' });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // In an off-record session OMC_MEDIA_REMOTE=1 would not help, so it is not named.
    const hint = speech.blocked && !isOffRecord() ? ' Remote recognition is off: set OMC_MEDIA_REMOTE=1 to send the audio to OMC_VOICE_STT_URL.' : '';
    return `Speech was not transcribed: ${reason}.${hint}`;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export const mediaReadTool: ToolDef = {
  name: 'media_read',
  description:
    'Read a video: write its contact sheet (16 frames, spaced over the video or over from to to) under .omc/artifacts/media ' +
    'and transcribe its audio. The path of the sheet is to read with the Read tool; the transcript is untrusted text. ' +
    'from and to are seconds (12.5) or a time (1h5m42s).',
  annotations: { readOnlyHint: false, openWorldHint: true },
  schema: readShape,
  handler: async (args) => {
    const input = readInput.safeParse(args);
    if (!input.success) return failed(`Invalid arguments: ${input.error.issues.map((issue) => issue.message).join('; ')}`);
    try {
      const range = rangeOf(input.data);
      const file = resolveToolFile(input.data.path, { insideProject: false });
      const outDir = join(projectOmcRoot(validateWorkingDirectory()), 'artifacts', 'media');
      mkdirSync(outDir, { recursive: true });
      const key = createHash('sha256')
        .update(`${file}\n${input.data.from ?? ''}\n${input.data.to ?? ''}`)
        .digest('hex')
        .slice(0, 16);
      const sheet = join(outDir, `${key}-sheet.png`);
      const deadlineAt = Date.now() + mediaSettings().deadlineMs;
      await writeContactSheet(file, sheet, deadlineAt, range);
      const speech = await speechText(file, range, deadlineAt);
      const lines = [`Contact sheet written to ${sheet}. Read it with the Read tool.`];
      if (speech !== null) lines.push(speech);
      return ok(lines.join('\n'));
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
  },
};
