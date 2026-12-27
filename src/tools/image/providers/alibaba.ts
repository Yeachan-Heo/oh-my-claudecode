/**
 * Alibaba (Bailian) adapter: the synchronous multimodal-generation endpoint. The reply names each image by an OSS URL
 * that is valid for about a day, so each one is downloaded at once. The request and reply shapes follow the Alibaba
 * branch of the source tool (gajae-code image-gen.ts, MIT licence).
 */

import { imageFromUrl } from '../download.js';
import { parseJsonReply, postRequest, providerErrorMessage, providerExcerpt } from '../http.js';
import type { ImageOptions } from '../options.js';
import type { ImageProvider, InlineImage, ProviderCall, ProviderResult } from '../types.js';

interface AlibabaReply {
  code?: string;
  message?: string;
  output?: {
    choices?: Array<{ message?: { content?: Array<{ image?: string; text?: string }> } }>;
  };
}

/**
 * The size class of wan image generation. Only 1024x1024 maps onto a class without losing its orientation: the 2K class
 * is the same for 1536x1024 and 1024x1536, so those sizes are refused rather than sent without their orientation.
 */
function sizeClass(imageSize: ImageOptions['imageSize']): string | undefined {
  if (imageSize === undefined) return undefined;
  if (imageSize === '1024x1024') return '1K';
  throw new Error(
    `alibaba takes only image_size 1024x1024: the 2K size class cannot keep the orientation of ${imageSize}.`,
  );
}

export const alibabaImageProvider: ImageProvider = {
  defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com',
  checkOptions(options) {
    sizeClass(options.imageSize);
  },

  async generate(call: ProviderCall, signal: AbortSignal): Promise<ProviderResult> {
    const content = [
      ...call.inputImages.map((image) => ({ image: `data:${image.mimeType};base64,${image.data}` })),
      { text: call.prompt },
    ];
    const size = sizeClass(call.options.imageSize);
    const body = {
      model: call.model,
      input: { messages: [{ role: 'user', content }] },
      parameters: { n: 1, watermark: false, ...(size ? { size } : {}) },
    };

    const rawText = await postRequest(
      `${call.baseUrl}/api/v1/services/aigc/multimodal-generation/generation`,
      { authorization: `Bearer ${call.apiKey}` },
      JSON.stringify(body),
      signal,
      'Alibaba image request',
      call.apiKey,
    );
    const reply = parseJsonReply<AlibabaReply>(rawText, 'Alibaba');
    if (reply.code) {
      const code = providerExcerpt(String(reply.code), call.apiKey);
      throw new Error(`Alibaba image request failed: ${code}: ${providerErrorMessage(rawText, call.apiKey)}`);
    }

    const parts = (reply.output?.choices ?? []).flatMap((choice) => choice.message?.content ?? []);
    const images: InlineImage[] = [];
    for (const part of parts) {
      if (part.image) images.push(await imageFromUrl(part.image, { signal }));
    }
    const text = parts
      .map((part) => part.text)
      .filter((line): line is string => Boolean(line))
      .join('\n')
      .trim();
    return { images, ...(text ? { text } : {}) };
  },
};
