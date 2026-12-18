/**
 * tts: speech audio for a text, written to a file in the project. It is registered only with the `tts` group
 * (OMC_ENABLE_TOOLS, see tools/opt-in-tools.ts). The audio never goes into the model context; the reply names the file.
 */

import { isExternalLLMDisabled } from '../../lib/security-config.js';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { openAiSpeechConfig } from './config.js';
import { ttsShape, ttsInput, TTS_TEXT_MAX_CHARS } from './schema.js';
import { maskSecrets, TTS_TIMEOUT_MS } from './http.js';
import { outputFile, requestedCodec, writeAudio } from './output.js';
import { synthesizeOpenAi } from './providers/openai.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export const ttsTool: ToolDef = {
  name: 'tts',
  description: `Speak text (1 to ${TTS_TEXT_MAX_CHARS} characters) to an audio file in the project. A .wav output_path requests WAV, any other suffix MP3. The file is written with mode 0600 and its path and size are returned.`,
  annotations: { openWorldHint: true },
  schema: ttsShape,
  handler: async (args) => {
    if (isExternalLLMDisabled()) {
      return fail('tts is refused: disableExternalLLM is set in the security configuration.');
    }
    // The key is known once the configuration loads; every error text is masked with it.
    let apiKey: string | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TTS_TIMEOUT_MS);
    try {
      const input = ttsInput.safeParse(args);
      if (!input.success) {
        const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
        throw new Error(`Invalid arguments: ${details}`);
      }
      if (input.data.text.trim() === '') throw new Error('text is empty');
      const codec = requestedCodec(input.data.output_path);
      // The path is checked before any request, so a refused path costs no network call.
      const file = outputFile(input.data.output_path);
      const config = openAiSpeechConfig();
      apiKey = config.apiKey;
      const bytes = await synthesizeOpenAi(
        config,
        { text: input.data.text, codec, voice: input.data.voice_id },
        controller.signal,
      );
      const size = writeAudio(file, bytes);
      return ok(`Saved ${size} bytes to ${file} (model=openai-compatible/${config.model}, codec=${codec}).`);
    } catch (error) {
      const message = controller.signal.aborted
        ? `Speech request did not finish within ${TTS_TIMEOUT_MS / 1000} seconds.`
        : error instanceof Error
          ? error.message
          : String(error);
      return fail(maskSecrets(message, apiKey));
    } finally {
      clearTimeout(timer);
    }
  },
};

/** The tts tools of the `tts` group, in registration order. */
export const ttsTools: ToolDef[] = [ttsTool];
