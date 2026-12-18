/**
 * Input of tts. The shape is flat (ZodRawShape) so the shared converter (tools/zod-json-schema.ts) can describe it.
 * The text limit is also checked by the handler.
 */

import { z } from 'zod';

export const TTS_TEXT_MAX_CHARS = 15000;

export const ttsShape = {
  text: z.string().min(1).max(TTS_TEXT_MAX_CHARS).describe('Text to speak, 1 to 15000 characters'),
  output_path: z
    .string()
    .min(1)
    .describe('Destination file, relative to the project root. A .wav suffix in any letter case requests WAV; any other suffix requests MP3'),
  voice_id: z.string().min(1).optional().describe('Voice id of the speech provider'),
};

export const ttsInput = z.object(ttsShape);
