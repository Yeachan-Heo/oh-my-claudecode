/**
 * generate_image with the Gemini, OpenRouter and Alibaba providers: each one's request shape and its reply, with a
 * recorded reply per provider. `fetch` and `https.request` are stubbed; no request leaves the test.
 */
import { EventEmitter } from 'node:events';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateImageTool } from '../tool.js';
import { imageInput } from '../schema.js';
import { isExternalLLMDisabled } from '../../../lib/security-config.js';

let projectRoot = '';

vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

vi.mock('../../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

const KEY = 'img-test-key-0123456789abcdef';
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fox')]);
const PNG_B64 = PNG_BYTES.toString('base64');
const PUBLIC_IP = '93.184.216.34';

let fetchMock: ReturnType<typeof vi.fn>;

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function bodyOf(call: number): Record<string, any> {
  return JSON.parse(String((fetchMock.mock.calls[call] as [string, RequestInit])[1].body)) as Record<string, any>;
}

function setProvider(provider: string, model: string): void {
  process.env.OMC_IMAGE_PROVIDER = provider;
  process.env.OMC_IMAGE_MODEL = model;
}

/** A https.request stand-in that answers with one 200 reply carrying `bytes`. */
function serveImageUrl(bytes: Buffer): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(https, 'request').mockImplementation(((_url: string, _options: unknown, callback: (res: IncomingMessage) => void) => {
    const request = new EventEmitter() as EventEmitter & { end: () => void };
    request.end = () => {
      const stream = Readable.from([bytes]);
      queueMicrotask(() => callback(Object.assign(stream, { statusCode: 200, headers: {} }) as unknown as IncomingMessage));
    };
    return request;
  }) as unknown as typeof https.request);
}

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'omc-providers-'));
  process.env.OMC_IMAGE_API_KEY = KEY;
  delete process.env.OMC_IMAGE_BASE_URL;
  setProvider('gemini', 'gemini-2.5-flash-image');
  fetchMock = vi.fn(async () => json({}));
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('generate_image: Gemini', () => {
  it('posts a generateContent request with the key header and the image modality, and frames the reply text', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        candidates: [{ content: { parts: [{ text: 'a fox in the snow' }, { inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } }],
      }),
    );
    const result = await generateImageTool.handler({ subject: 'a fox', aspect_ratio: '16:9' });

    expect(result.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
    const body = bodyOf(0);
    expect(body.generationConfig.responseModalities).toEqual(['IMAGE']);
    expect(body.generationConfig.imageConfig.aspectRatio).toBe('16:9');
    expect(body.contents[0].parts.at(-1).text).toBe('a fox.');
    expect(textOf(result)).toContain('Generated 1 image(s) with gemini');
    expect(textOf(result)).toContain('--- UNTRUSTED CLI RESPONSE (generate_image:gemini) ---');
    expect(textOf(result)).toContain('a fox in the snow');
  });

  it('reports a blocked prompt as provider text and no image', async () => {
    fetchMock.mockResolvedValueOnce(json({ candidates: [], promptFeedback: { blockReason: 'SAFETY' } }));
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('No image data returned.');
    expect(textOf(result)).toContain('Blocked: SAFETY');
  });

  it('sends a project file as an inlineData part before the text', async () => {
    writeFileSync(join(projectRoot, 'source.png'), PNG_BYTES);
    fetchMock.mockResolvedValueOnce(
      json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } }] }),
    );
    await generateImageTool.handler({ subject: 'a fox', input_images: ['source.png'] });
    const parts = bodyOf(0).contents[0].parts;
    expect(parts[0]).toEqual({ inlineData: { mimeType: 'image/png', data: PNG_B64 } });
    expect(parts.at(-1)).toEqual({ text: 'a fox.' });
  });

  it('refuses image_size, which gemini does not take as a pixel size, before any request', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', image_size: '1024x1024' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not supported by the gemini provider: image_size');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a reply part whose bytes are not an image', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.from('text').toString('base64') } }] } }] }),
    );
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Provider returned bytes that are not an image.');
  });

  it('names the provider and status on an error reply, without the key', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { message: `bad key ${KEY}` } }, 403));
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Gemini image request failed (403)');
    expect(textOf(result)).not.toContain(KEY);
  });
});

describe('generate_image: OpenRouter', () => {
  beforeEach(() => setProvider('openrouter', 'gemini-2.5-flash-image'));

  it('posts a chat completion, resolves a bare model id to google/, and saves the data-URL image', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        choices: [{ message: { content: 'done', images: [{ image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }],
      }),
    );
    const result = await generateImageTool.handler({ subject: 'a fox' });

    expect(result.isError).toBeUndefined();
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(bodyOf(0).model).toBe('google/gemini-2.5-flash-image');
    expect(bodyOf(0).messages[0].content[0]).toEqual({ type: 'text', text: 'a fox.' });
    expect(textOf(result)).toContain('Generated 1 image(s) with openrouter');
  });

  it('asks for image output and sends the aspect ratio as image_config', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ choices: [{ message: { content: 'done', images: [{ image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }] }),
    );
    const result = await generateImageTool.handler({ subject: 'a fox', aspect_ratio: '16:9' });
    expect(result.isError).toBeUndefined();
    expect(bodyOf(0).modalities).toEqual(['image', 'text']);
    expect(bodyOf(0).image_config).toEqual({ aspect_ratio: '16:9' });
  });

  it('cuts a long error text of a reply with status 200 to 300 characters and masks the key in it', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { message: `bad key ${KEY} ${'A'.repeat(5000)}` } }));
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain(KEY);
    expect(textOf(result)).not.toContain('A'.repeat(301));
  });

  it('refuses a reply that carries no image', async () => {
    fetchMock.mockResolvedValueOnce(json({ choices: [{ message: { content: 'I cannot draw that.' } }] }));
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OpenRouter returned no image.');
  });

  it('names the error of a reply that carries an error object', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'model does not support image output' } }));
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('model does not support image output');
  });

  it('refuses image_size, which openrouter does not take, before any request', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', image_size: '1024x1024' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not supported by the openrouter provider: image_size');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a project file as an image_url part after the text', async () => {
    writeFileSync(join(projectRoot, 'source.png'), PNG_BYTES);
    fetchMock.mockResolvedValueOnce(
      json({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }] }),
    );
    await generateImageTool.handler({ subject: 'a fox', input_images: ['source.png'] });
    const content = bodyOf(0).messages[0].content;
    expect(content[0]).toEqual({ type: 'text', text: 'a fox.' });
    expect(content[1]).toEqual({ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } });
  });

  it('keeps a model id that already names a provider', async () => {
    setProvider('openrouter', 'acme/image-model');
    fetchMock.mockResolvedValueOnce(
      json({ choices: [{ message: { content: 'done', images: [{ image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }] }),
    );
    await generateImageTool.handler({ subject: 'a fox' });
    expect(bodyOf(0).model).toBe('acme/image-model');
  });
});

describe('generate_image: Alibaba', () => {
  beforeEach(() => setProvider('alibaba', 'wan2.7-image'));

  it('posts the generation request, sends the 1K size class, and downloads the result URL', async () => {
    const request = serveImageUrl(PNG_BYTES);
    fetchMock.mockResolvedValueOnce(
      json({ output: { choices: [{ message: { content: [{ image: `https://${PUBLIC_IP}/out.png` }] } }] } }),
    );
    const result = await generateImageTool.handler({ subject: 'a fox', image_size: '1024x1024' });

    expect(result.isError).toBeUndefined();
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    );
    expect(bodyOf(0).model).toBe('wan2.7-image');
    expect(bodyOf(0).parameters).toEqual({ n: 1, watermark: false, size: '1K' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(textOf(result)).toContain('Generated 1 image(s) with alibaba');
  });

  it('sends a project file as an image part before the text', async () => {
    writeFileSync(join(projectRoot, 'source.png'), PNG_BYTES);
    fetchMock.mockResolvedValueOnce(json({ output: { choices: [{ message: { content: [{ text: 'ok' }] } }] } }));
    await generateImageTool.handler({ subject: 'a fox', input_images: ['source.png'] });
    const content = bodyOf(0).input.messages[0].content;
    expect(content[0]).toEqual({ image: `data:image/png;base64,${PNG_B64}` });
    expect(content.at(-1)).toEqual({ text: 'a fox.' });
  });

  it('refuses an image_size alibaba cannot take before it reads the input image or sends a request', async () => {
    const request = serveImageUrl(PNG_BYTES);
    const result = await generateImageTool.handler({
      subject: 'a fox',
      image_size: '1536x1024',
      input_images: ['https://93.184.216.34/source.png'],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('alibaba takes only image_size 1024x1024');
    expect(request).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses aspect_ratio, which alibaba does not take, before any request', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', aspect_ratio: '16:9' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not supported by the alibaba provider: aspect_ratio');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a landscape image_size, which the 2K size class cannot keep, before any request', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', image_size: '1536x1024' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('1536x1024');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names the key variable and OMC_IMAGE_BASE_URL when no key is set', async () => {
    delete process.env.OMC_IMAGE_API_KEY;
    delete process.env.DASHSCOPE_API_KEY;
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('DASHSCOPE_API_KEY');
    expect(textOf(result)).toContain('OMC_IMAGE_BASE_URL');
  });

  it('cuts a long Bailian error message to 300 characters and masks the key in it', async () => {
    fetchMock.mockResolvedValueOnce(json({ code: 'InvalidParameter', message: `bad key ${KEY} ${'A'.repeat(5000)}` }));
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Alibaba image request failed: InvalidParameter: bad key [redacted] ');
    expect(textOf(result)).not.toContain(KEY);
    expect(textOf(result)).not.toContain('A'.repeat(301));
  });

  it('names the code and the message of a Bailian error', async () => {
    fetchMock.mockResolvedValueOnce(json({ code: 'InvalidParameter', message: 'bad size' }));
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Alibaba image request failed: InvalidParameter: bad size');
  });
});

describe('generate_image: provider selection and options', () => {
  it('lists the supported providers for an unknown OMC_IMAGE_PROVIDER', async () => {
    setProvider('mystery', 'x-model');
    const result = await generateImageTool.handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('openai, gemini, openrouter, alibaba');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('has no svg output: the schema refuses output_format svg', () => {
    expect(imageInput.safeParse({ subject: 'a fox', output_format: 'svg' }).success).toBe(false);
  });

  it('refuses an OpenAI-only option for another provider before any request', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', count: 2 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('only supported for the openai provider');
    expect(textOf(result)).toContain('count');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
