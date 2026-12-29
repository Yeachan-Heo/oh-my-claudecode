/**
 * tts: speech audio for a text, written to a file in the project. It is registered only with the `tts` group
 * (OMC_ENABLE_TOOLS, see tools/opt-in-tools.ts). The audio never goes into the model context; the reply names the file.
 */
import { ttsChain, runSpeechChain, timingSiblingOf } from './chain.js';
import { maskSecrets } from './http.js';
import { resolvePersona } from './persona.js';
import { checkTimingFile, outputFile, requestedCodec } from './output.js';
import { ttsShape, ttsInput, TTS_TEXT_MAX_CHARS } from './schema.js';
const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
export const ttsTool = {
    name: 'tts',
    description: `Speak text (1 to ${TTS_TEXT_MAX_CHARS} characters) to an audio file in the project. A .wav output_path requests WAV, any other suffix MP3. The providers are tried in the order of OMC_TTS_CHAIN (default openai, xai); a persona can prefer one provider and gives the voice and model per provider. The file is written with mode 0600, and the reply names its path, size and the candidates tried.`,
    annotations: { openWorldHint: true },
    schema: ttsShape,
    handler: async (args) => {
        try {
            const input = ttsInput.safeParse(args);
            if (!input.success) {
                const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
                throw new Error(`Invalid arguments: ${details}`);
            }
            const { text, output_path: outputPath } = input.data;
            if (text.trim() === '')
                throw new Error('text is empty');
            const codec = requestedCodec(outputPath);
            // The path and the chain are checked before any request, so a refused call costs no network call.
            const file = outputFile(outputPath);
            if (input.data.with_timestamps === true)
                checkTimingFile(file, timingSiblingOf(file));
            const chain = ttsChain();
            const persona = resolvePersona(input.data.persona);
            const outcome = await runSpeechChain({
                text,
                codec,
                file,
                voice: input.data.voice_id,
                language: input.data.language,
                sampleRate: input.data.sample_rate,
                bitRate: input.data.bit_rate,
                persona,
                withTimestamps: input.data.with_timestamps === true,
            }, chain);
            const lines = [`Saved ${outcome.bytes} bytes to ${outcome.file} (provider=${outcome.provider}, codec=${outcome.codec}).`];
            if (outcome.timingFile)
                lines.push(`Word timings: ${outcome.timingFile}.`);
            if (outcome.timingError)
                lines.push(`Word timings not written: ${outcome.timingError}.`);
            lines.push(`Candidates: ${outcome.attempts.join('; ')}.`);
            return ok(lines.join('\n'));
        }
        catch (error) {
            return fail(maskSecrets(error instanceof Error ? error.message : String(error), undefined));
        }
    },
};
/** The tts tools of the `tts` group, in registration order. */
export const ttsTools = [ttsTool];
