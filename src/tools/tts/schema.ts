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
  voice_id: z.string().min(1).optional().describe('Voice id of the cloud provider; the local engine uses its own voice'),
  language: z.string().min(1).optional().describe('Speech language for xai; omitted sends auto'),
  sample_rate: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Sample rate in Hz. xai honours it; openai is skipped; the local engine ignores it'),
  bit_rate: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('MP3 bit rate in bit/s. xai honours it; openai is skipped; the local engine ignores it'),
  persona: z
    .string()
    .min(1)
    .optional()
    .describe('Persona from voice.personas in .omc-config.json; without it voice.persona applies'),
  with_timestamps: z
    .boolean()
    .optional()
    .describe('Letta only: also write the word timings to a .json file beside the audio'),
};

export const ttsInput = z.object(ttsShape);
