/**
 * generate_image: an image from a prompt through the provider that OMC_IMAGE_PROVIDER names. It is registered only with
 * the `image` group (OMC_ENABLE_TOOLS, see tools/opt-in-tools.ts). Each image is saved under .omc/artifacts/images and
 * the path is returned, so the image itself never goes into the model context.
 */

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { resolveOmcPath, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { loadImageConfig, type ImageProviderName } from './config.js';
import { extensionForMime } from './bytes.js';
import { frameProviderText, redactProviderText } from './guard.js';
import { resolveImageOptions } from './options.js';
import { buildPrompt } from './prompt.js';
import { imageInput, imageShape, type ImageArgs } from './schema.js';
import { resolveInputImages } from './inputs.js';
import { openaiImageProvider } from './providers/openai.js';
import { geminiImageProvider } from './providers/gemini.js';
import { openrouterImageProvider } from './providers/openrouter.js';
import { alibabaImageProvider } from './providers/alibaba.js';
import type { ImageProvider, InlineImage } from './types.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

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
] as const;

/** The options each provider does not take. A call that sets one is refused before any request is sent. */
const UNSUPPORTED_OPTIONS: Record<ImageProviderName, ReadonlyArray<keyof ImageArgs>> = {
  openai: [],
  gemini: ['image_size'],
  openrouter: ['image_size'],
  alibaba: ['aspect_ratio'],
};

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });

function providerFor(name: ImageProviderName): ImageProvider {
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

/** Writes one image under .omc/artifacts/images, named by its content, with mode 0600. Returns the path. */
function saveImage(image: InlineImage): string {
  const bytes = Buffer.from(image.data, 'base64');
  const name = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const file = resolveOmcPath(`artifacts/images/${name}.${extensionForMime(image.mimeType)}`, validateWorkingDirectory());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

export const generateImageTool: ToolDef = {
  name: 'generate_image',
  description:
    'Generate an image from a prompt, or edit input_images, with the provider that OMC_IMAGE_PROVIDER names. Each image is saved under .omc/artifacts/images and its path is returned.',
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
    let apiKey: string | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
    try {
      const input = imageInput.safeParse(args);
      if (!input.success) {
        const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
        throw new Error(`Invalid arguments: ${details}`);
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
      const options = resolveImageOptions(input.data);
      const provider = providerFor(config.provider);
      provider.checkOptions?.(options);
      const inputImages = await resolveInputImages(input.data.input_images ?? [], controller.signal);
      const result = await provider.generate(
        {
          model: config.model,
          apiKey: config.apiKey,
          baseUrl: config.baseUrl ?? provider.defaultBaseUrl,
          prompt: buildPrompt(input.data),
          inputImages,
          options,
        },
        controller.signal,
      );
      const paths = result.images.map(saveImage);
      const summary =
        paths.length === 0
          ? 'No image data returned.'
          : `Generated ${paths.length} image(s) with ${config.provider} (${config.model}):\n${paths.join('\n')}`;
      const prose = result.text ? `\n\n${frameProviderText(result.text, apiKey, config.provider)}` : '';
      return ok(summary + prose);
    } catch (error) {
      const message = controller.signal.aborted
        ? 'Image request did not finish within 3 minutes.'
        : error instanceof Error
          ? error.message
          : String(error);
      return { content: [{ type: 'text', text: redactProviderText(message, apiKey) }], isError: true };
    } finally {
      clearTimeout(timer);
    }
  },
};

/** The image tools of the `image` group, in registration order. */
export const imageTools: ToolDef[] = [generateImageTool];
