/**
 * The local candidate: the voice engine of the voice module (src/voice/tts.ts) renders a WAV file. It uses the same
 * OMC_VOICE_TTS_CMD template and the same platform detection as the spoken replies; it has no second setting.
 * The engine always writes WAV, so the caller names a .wav file.
 */

import { chmodSync, statSync } from 'node:fs';
import { synthesizeToFile } from '../../../voice/tts.js';

/**
 * Renders `text` to `wavFile` (mode 0600) and returns its size in bytes. `voice` is the persona's voice for the local
 * engine; without it the engine's own voice is used. A failing engine throws.
 */
export async function synthesizeLocal(text: string, wavFile: string, voice?: string): Promise<number> {
  await synthesizeToFile(text, wavFile, { env: process.env, voice });
  chmodSync(wavFile, 0o600);
  return statSync(wavFile).size;
}
