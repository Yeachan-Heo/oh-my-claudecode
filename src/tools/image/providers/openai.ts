/**
 * OpenAI Images API adapter: POST <base>/images/generations for a new image and POST <base>/images/edits, a multipart
 * form, when there are source images. The request and reply shapes follow the Images API branch of the source tool
 * (gjc image-gen.ts, MIT licence). The Responses API route is not used.
 */

import { extensionForMime, MIME_BY_RASTER_FORMAT, rasterFormatOf, type RasterFormat } from '../bytes.js';
import { providerErrorMessage, readProviderText } from '../http.js';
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

/** The request fields, shared by the JSON body of a generation and the form of an edit. */
function requestFields(call: ProviderCall, format: RasterFormat): Record<string, string | number> {
  const { options } = call;
  return {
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
}

/** The edit form: the source images under `image` (one) or `image[]` (several), then the request fields. */
function editForm(call: ProviderCall, format: RasterFormat): FormData {
  const form = new FormData();
  const field = call.inputImages.length > 1 ? 'image[]' : 'image';
  for (const image of call.inputImages) {
    const blob = new Blob([Buffer.from(image.data, 'base64')], { type: image.mimeType });
    form.append(field, blob, `source.${extensionForMime(image.mimeType)}`);
  }
  for (const [name, value] of Object.entries(requestFields(call, format))) form.set(name, String(value));
  return form;
}

export const openaiImageProvider: ImageProvider = {
  defaultBaseUrl: 'https://api.openai.com/v1',

  async generate(call: ProviderCall, signal: AbortSignal): Promise<ProviderResult> {
    if (!RASTER_FORMATS.includes(call.options.outputFormat)) {
      throw new Error('The OpenAI Images API does not return svg. Use png, jpeg, webp or gif.');
    }
    const format = call.options.outputFormat as RasterFormat;
    const editing = call.inputImages.length > 0;

    const headers = { accept: 'application/json', authorization: `Bearer ${call.apiKey}` };
    const init: RequestInit = editing
      ? { method: 'POST', headers, body: editForm(call, format), signal }
      : {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(requestFields(call, format)),
          signal,
        };
    const route = editing ? 'images/edits' : 'images/generations';
    const response = await fetch(`${call.baseUrl}/${route}`, init);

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
