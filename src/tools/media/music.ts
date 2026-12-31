/**
 * generate_music: a song from a prompt or a composition plan, streamed by Letta Cloud into a MP3 file in the project. It is
 * registered only with the `music` group (OMC_ENABLE_TOOLS, see tools/opt-in-tools.ts). The call is synchronous: the reply
 * comes when the file is written, and the audio never goes into the model context. The request follows the music-generation
 * skill of letta-code (src/skills/builtin/shared/music-generation/SKILL.md, MIT; the notice is in docs/CREDITS.md).
 */

import { extname } from 'node:path';
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { isOffRecordEgress } from '../../../scripts/lib/off-record-gate.mjs';
import { lettaSettings } from '../../../scripts/lib/letta-client.mjs';
import { lettaPost } from '../letta-http.js';
import { maskSecrets } from '../tts/http.js';
import { outputFile, writeAudio } from '../tts/output.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** The model of a request; Letta's default. */
export const MUSIC_MODEL = 'music_v2_5';
/** The output format is a query parameter of the stream route, not a body field. */
const OUTPUT_FORMAT = 'mp3_48000_192';
const MIN_LENGTH_MS = 3000;
const MAX_LENGTH_MS = 600000;
const MIN_CHUNK_MS = 3000;
const MAX_CHUNK_MS = 120000;
const MAX_CHUNKS = 30;
/** A song is streamed, so the request waits for the whole song: about 30 s per minute of music, with a margin. */
const MUSIC_TIMEOUT_MS = 15 * 60 * 1000;

const chunkShape = z.object({
  text: z.string().min(1).max(6132),
  duration_ms: z.number().int().min(MIN_CHUNK_MS).max(MAX_CHUNK_MS),
  positive_styles: z.array(z.string().min(1)).optional(),
  negative_styles: z.array(z.string().min(1)).optional(),
  context_adherence: z.enum(['low', 'medium', 'high']).optional(),
});

export const musicShape = {
  prompt: z
    .string()
    .min(1)
    .max(4000)
    .optional()
    .describe('What to play: genre, mood, instruments, vocals, lyrics. Send either prompt or composition_plan'),
  music_length_ms: z
    .number()
    .int()
    .min(MIN_LENGTH_MS)
    .max(MAX_LENGTH_MS)
    .optional()
    .describe('Song length in milliseconds, 3000 to 600000; only with prompt'),
  composition_plan: z
    .object({ chunks: z.array(chunkShape).min(1).max(MAX_CHUNKS) })
    .optional()
    .describe('Sections in order, up to 30, each 3000 to 120000 ms; the length is their sum'),
  output_path: z.string().min(1).describe('Destination MP3 file, relative to the project root'),
};

const musicInput = z.object(musicShape);

export const generateMusicTool: ToolDef = {
  name: 'generate_music',
  description: 'Generate a song (3 seconds to 10 minutes) from a prompt or a composition plan with Letta Cloud and write it as an MP3 file in the project. The call returns when the file is written; the reply names its path and size. Needs LETTA_BASE_URL and LETTA_API_KEY.',
  annotations: { openWorldHint: true },
  schema: musicShape,
  handler: async (args) => {
    // The same off-record marker as the PreToolUse refusal (docs/JEV.md). The session id is the one this server read at its start.
    if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
      return fail('generate_music is refused: this session is off-record.');
    }
    try {
      const input = musicInput.safeParse(args);
      if (!input.success) {
        const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
        throw new Error(`Invalid arguments: ${details}`);
      }
      const { prompt, music_length_ms: lengthMs, composition_plan: plan, output_path: outputPath } = input.data;
      if ((prompt === undefined) === (plan === undefined)) {
        throw new Error('Send exactly one of prompt or composition_plan.');
      }
      if (plan !== undefined && lengthMs !== undefined) {
        throw new Error('music_length_ms is not sent with composition_plan: the length is the sum of the chunks.');
      }
      if (plan !== undefined) {
        const total = plan.chunks.reduce((sum, chunk) => sum + chunk.duration_ms, 0);
        if (total > MAX_LENGTH_MS) throw new Error(`The composition plan is ${total} ms long: the limit is ${MAX_LENGTH_MS} ms.`);
      }
      if (extname(outputPath).toLowerCase() !== '.mp3') {
        throw new Error('generate_music writes an MP3 file: output_path must end with .mp3');
      }
      if (isExternalLLMDisabled()) {
        throw new Error('generate_music is refused: disableExternalLLM is set in the security configuration.');
      }
      // The path and the settings are checked before the request, so a refused call costs no network call.
      const file = outputFile(outputPath);
      const settings = lettaSettings();
      const body =
        prompt !== undefined
          ? { model_id: MUSIC_MODEL, prompt, ...(lengthMs !== undefined ? { music_length_ms: lengthMs } : {}) }
          : { model_id: MUSIC_MODEL, composition_plan: plan };
      const audio = await lettaPost(
        settings,
        `/v1/audio/music/stream?output_format=${OUTPUT_FORMAT}`,
        body,
        MUSIC_TIMEOUT_MS,
        'Letta music request',
      );
      const size = writeAudio(file, audio);
      return ok(`Saved ${size} bytes to ${file} (provider=letta, model=${MUSIC_MODEL}).`);
    } catch (error) {
      return fail(maskSecrets(error instanceof Error ? error.message : String(error), undefined));
    }
  },
};

/** The music tools of the `music` group, in registration order. */
export const musicTools: ToolDef[] = [generateMusicTool];
