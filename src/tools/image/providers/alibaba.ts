/**
 * Alibaba (Bailian) adapter: the synchronous multimodal-generation endpoint. The reply names each image by an OSS URL
 * that is valid for about a day, so each one is downloaded at once. The request and reply shapes follow the Alibaba
 * branch of the source tool (gajae-code image-gen.ts, MIT licence).
 */

import { imageFromUrl } from '../download.js';
import { parseJsonReply, postRequest } from '../http.js';
import type { ImageOptions } from '../options.js';
import type { ImageProvider, InlineImage, ProviderCall, ProviderResult } from '../types.js';

interface AlibabaReply {
  code?: string;
  message?: string;
  output?: {
    choices?: Array<{ message?: { content?: Array<{ image?: string; text?: string }> } }>;
  };
}

/** The size class of wan image generation for the two sizes that map onto it: 1K or 2K. */
function sizeClass(imageSize: ImageOptions['imageSize']): string | undefined {
  switch (imageSize) {
    case '1024x1024':
      return '1K';
    case '1536x1024':
    case '1024x1536':
      return '2K';
    default:
      return undefined;
  }
}

export const alibabaImageProvider: ImageProvider = {
  defaultBaseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com',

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
    if (reply.code) throw new Error(`Alibaba image request failed: ${reply.code}: ${reply.message ?? ''}`);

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
