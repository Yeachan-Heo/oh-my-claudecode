/**
 * OpenAI Images API adapter: POST <base>/images/generations. The request and reply shapes follow the Images API branch
 * of the source tool (gjc image-gen.ts, MIT licence). The Responses API route is not used.
 */

import { providerErrorMessage, readProviderText } from '../http.js';
import { MIME_BY_RASTER_FORMAT, rasterFormatOf, type RasterFormat } from '../bytes.js';
import type { ImageProvider, InlineImage, ProviderCall, ProviderResult } from '../types.js';

const RASTER_FORMATS: readonly string[] = ['png', 'jpeg', 'webp', 'gif'];

/** The image as the reply gives it. Its bytes must have the requested format's signature. */
function toInlineImage(data: string, format: RasterFormat): InlineImage {
  const detected = rasterFormatOf(Buffer.from(data, 'base64'));
  if (detected !== format) {
    const found = detected ? `a ${detected} image` : 'bytes that are not an image';
    throw new Error(`Provider returned ${found}, not ${format}.`);
  }
  return { data, mimeType: MIME_BY_RASTER_FORMAT[format] };
}

function parseReply(rawText: string): { data?: Array<{ b64_json?: unknown }> } {
  try {
    return JSON.parse(rawText) as { data?: Array<{ b64_json?: unknown }> };
  } catch {
    throw new Error('OpenAI returned a reply that is not JSON.');
  }
}

export const openaiImageProvider: ImageProvider = {
  defaultBaseUrl: 'https://api.openai.com/v1',

  async generate(call: ProviderCall, signal: AbortSignal): Promise<ProviderResult> {
    const { options } = call;
    if (!RASTER_FORMATS.includes(options.outputFormat)) {
      throw new Error('The OpenAI Images API does not return svg. Use png, jpeg, webp or gif.');
    }
    const format = options.outputFormat as RasterFormat;

    const body = {
      model: call.model,
      prompt: call.prompt,
      n: options.count,
      quality: options.quality,
      output_format: format,
      ...(options.size ? { size: options.size } : {}),
      ...(options.background ? { background: options.background } : {}),
      ...(options.complexity ? { complexity: options.complexity } : {}),
      ...(options.outputCompression !== undefined ? { output_compression: options.outputCompression } : {}),
      ...(options.frameCount !== undefined ? { frame_count: options.frameCount } : {}),
      ...(options.frameDurationMs !== undefined ? { frame_duration_ms: options.frameDurationMs } : {}),
    };

    const response = await fetch(`${call.baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${call.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
    const rawText = await readProviderText(response);
    if (!response.ok) {
      throw new Error(`OpenAI image request failed (${response.status}): ${providerErrorMessage(rawText, call.apiKey)}`);
    }

    const reply = parseReply(rawText);
    if (!Array.isArray(reply.data)) throw new Error('OpenAI image reply has no data list.');
    const images: InlineImage[] = [];
    for (const item of reply.data) {
      if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
        images.push(toInlineImage(item.b64_json, format));
      }
    }
    return { images };
  },
};
