/**
 * generate_image: an image from a prompt through the provider that OMC_IMAGE_PROVIDER names. It is registered only with
 * the `image` group (OMC_ENABLE_TOOLS, see tools/opt-in-tools.ts). Each image is saved under .omc/artifacts/images and
 * the path is returned, so the image itself never goes into the model context.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { resolveOmcPath, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { loadImageConfig } from './config.js';
import { extensionForMime } from './bytes.js';
import { frameProviderText, redactProviderText } from './guard.js';
import { resolveImageOptions } from './options.js';
import { buildPrompt } from './prompt.js';
import { imageInput, imageShape } from './schema.js';
import { resolveInputImages } from './inputs.js';
import { openaiImageProvider } from './providers/openai.js';
import { geminiImageProvider } from './providers/gemini.js';
import { openrouterImageProvider } from './providers/openrouter.js';
import { alibabaImageProvider } from './providers/alibaba.js';
import { gifTools } from './gif/tools.js';
import { checkSpriteSheetSize, gifFromSpriteSheet, spriteSheetInstruction } from './gif/sprite.js';
const IMAGE_TIMEOUT_MS = 3 * 60 * 1000;
/** The options that only the openai provider takes: the Images API has them, the other providers do not. */
const OPENAI_ONLY_OPTIONS = [
    'output_format',
    'quality',
    'background',
    'complexity',
    'count',
    'output_compression',
    'frame_count',
    'frame_duration_ms',
];
/** The options each provider does not take. A call that sets one is refused before any request is sent. */
const UNSUPPORTED_OPTIONS = {
    openai: [],
    gemini: ['image_size'],
    openrouter: ['image_size'],
    alibaba: ['aspect_ratio'],
};
const ok = (text) => ({ content: [{ type: 'text', text }] });
function providerFor(name) {
    switch (name) {
        case 'openai':
            return openaiImageProvider;
        case 'gemini':
            return geminiImageProvider;
        case 'openrouter':
            return openrouterImageProvider;
        case 'alibaba':
            return alibabaImageProvider;
    }
}
/** Writes one file under .omc/artifacts/images, named by its content, with mode 0600. Returns the path. */
function saveArtifact(bytes, extension) {
    const name = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const file = resolveOmcPath(`artifacts/images/${name}.${extension}`, validateWorkingDirectory());
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { mode: 0o600 });
    chmodSync(file, 0o600);
    return file;
}
function saveImage(image) {
    return saveArtifact(Buffer.from(image.data, 'base64'), extensionForMime(image.mimeType));
}
export const generateImageTool = {
    name: 'generate_image',
    description: 'Generate an image from a prompt, or edit input_images, with the provider that OMC_IMAGE_PROVIDER names. Each image is saved under .omc/artifacts/images and its path is returned. With gif, the provider draws the frames as a sprite sheet and one animated GIF is saved instead.',
    annotations: { openWorldHint: true },
    schema: imageShape,
    handler: async (args) => {
        if (isExternalLLMDisabled()) {
            return {
                content: [{ type: 'text', text: 'generate_image is refused: disableExternalLLM is set in the security configuration.' }],
                isError: true,
            };
        }
        // The key is known once the configuration loads; every error text is redacted with it, including a failed request.
        let apiKey;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
        try {
            const input = imageInput.safeParse(args);
            if (!input.success) {
                const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
                throw new Error(`Invalid arguments: ${details}`);
            }
            if (input.data.gif && input.data.output_format !== undefined) {
                throw new Error('gif cannot be combined with output_format: the sprite sheet is requested as png.');
            }
            if (input.data.gif && input.data.count !== undefined && input.data.count !== 1) {
                throw new Error('gif makes one GIF: count must be 1 or unset.');
            }
            if (input.data.gif && input.data.background === 'transparent') {
                throw new Error('gif cannot be combined with background transparent: the GIF is flattened over white.');
            }
            const config = loadImageConfig();
            apiKey = config.apiKey;
            if (config.provider !== 'openai') {
                const used = OPENAI_ONLY_OPTIONS.filter((name) => input.data[name] !== undefined);
                if (used.length > 0) {
                    throw new Error(`These options are only supported for the openai provider: ${used.join(', ')}.`);
                }
            }
            const unsupported = UNSUPPORTED_OPTIONS[config.provider].filter((name) => input.data[name] !== undefined);
            if (unsupported.length > 0) {
                throw new Error(`These options are not supported by the ${config.provider} provider: ${unsupported.join(', ')}.`);
            }
            // With gif, the provider draws a PNG sprite sheet of the frames, and the GIF is cut from it.
            const gif = input.data.gif;
            const requestArgs = gif ? { ...input.data, output_format: 'png', count: 1 } : input.data;
            const options = resolveImageOptions(requestArgs);
            if (gif && options.size) {
                // The advice names a size option the provider takes: gemini and openrouter take only aspect_ratio.
                const sizeOption = UNSUPPORTED_OPTIONS[config.provider].includes('image_size') ? 'aspect_ratio' : 'image_size';
                checkSpriteSheetSize(options.size, gif.frame_count, sizeOption);
            }
            const provider = providerFor(config.provider);
            provider.checkOptions?.(options);
            const inputImages = await resolveInputImages(input.data.input_images ?? [], controller.signal);
            const prompt = gif
                ? `${buildPrompt(input.data)}\n\n${spriteSheetInstruction(gif.frame_count)}`
                : buildPrompt(input.data);
            const result = await provider.generate({
                model: config.model,
                apiKey: config.apiKey,
                baseUrl: config.baseUrl ?? provider.defaultBaseUrl,
                prompt,
                inputImages,
                options,
            }, controller.signal);
            const prose = result.text ? `\n\n${frameProviderText(result.text, apiKey, config.provider)}` : '';
            if (gif) {
                const sheet = result.images[0];
                if (!sheet)
                    throw new Error('The provider returned no sprite sheet.');
                if (sheet.mimeType !== 'image/png') {
                    // The request was paid for, so the sheet is kept and its path is named in the error.
                    const kept = saveImage(sheet);
                    throw new Error(`${config.provider} returned a ${sheet.mimeType} sprite sheet, not a PNG, so no GIF was made. The sheet is saved at ${kept}.`);
                }
                let bytes;
                try {
                    bytes = gifFromSpriteSheet(Buffer.from(sheet.data, 'base64'), gif.frame_count, gif.frame_duration_ms);
                }
                catch (error) {
                    // The request was paid for, so the sheet is kept and its path is named in the error.
                    const kept = saveImage(sheet);
                    const reason = error instanceof Error ? error.message : String(error);
                    throw new Error(`The sprite sheet could not be cut into a GIF (${reason}). The sheet is saved at ${kept}.`);
                }
                const path = saveArtifact(bytes, 'gif');
                return ok(`Generated an animated GIF with ${config.provider} (${config.model}), ${gif.frame_count} frames:\n${path}${prose}`);
            }
            const paths = result.images.map(saveImage);
            const summary = paths.length === 0
                ? 'No image data returned.'
                : `Generated ${paths.length} image(s) with ${config.provider} (${config.model}):\n${paths.join('\n')}`;
            return ok(summary + prose);
        }
        catch (error) {
            const message = controller.signal.aborted
                ? 'Image request did not finish within 3 minutes.'
                : error instanceof Error
                    ? error.message
                    : String(error);
            return { content: [{ type: 'text', text: redactProviderText(message, apiKey) }], isError: true };
        }
        finally {
            clearTimeout(timer);
        }
    },
};
/** The image tools of the `image` group, in registration order. */
export const imageTools = [generateImageTool, ...gifTools];
