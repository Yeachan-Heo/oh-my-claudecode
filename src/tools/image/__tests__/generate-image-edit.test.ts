/**
 * generate_image with input_images (an edit): project files and https URLs as the source images, and the multipart
 * form that the OpenAI Images edits route receives. `fetch` and `https.request` are stubbed; no request leaves the test.
 */
import { EventEmitter } from 'node:events';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateImageTool } from '../tool.js';
import { isExternalLLMDisabled } from '../../../lib/security-config.js';

let projectRoot = '';
let outsideRoot = '';

vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

vi.mock('../../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

const KEY = 'img-test-key-0123456789abcdef';
const MIB = 1024 * 1024;
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('source')]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const PUBLIC_IP = '93.184.216.34';

let fetchMock: ReturnType<typeof vi.fn>;

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

function imageReply(bytes: Buffer): Response {
  return new Response(JSON.stringify({ data: [{ b64_json: bytes.toString('base64') }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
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
  projectRoot = mkdtempSync(join(tmpdir(), 'omc-edit-project-'));
  outsideRoot = mkdtempSync(join(tmpdir(), 'omc-edit-outside-'));
  process.env.OMC_IMAGE_PROVIDER = 'openai';
  process.env.OMC_IMAGE_MODEL = 'gpt-image-2.6-sunburst';
  process.env.OMC_IMAGE_API_KEY = KEY;
  delete process.env.OMC_IMAGE_BASE_URL;
  fetchMock = vi.fn(async () => imageReply(WEBP_BYTES));
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(outsideRoot, { recursive: true, force: true });
});

describe('generate_image: input_images from the project', () => {
  it('refuses a file outside the project, before any request', async () => {
    const outside = join(outsideRoot, 'secret.png');
    writeFileSync(outside, PNG_BYTES);
    const result = await generateImageTool.handler({ subject: 'a fox', input_images: [outside] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project root');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a symlink inside the project that points at a file outside it, before any request', async () => {
    const outside = join(outsideRoot, 'secret.png');
    writeFileSync(outside, PNG_BYTES);
    symlinkSync(outside, join(projectRoot, 'link.png'));
    const result = await generateImageTool.handler({ subject: 'a fox', input_images: ['link.png'] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project root');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a relative path that climbs out of the project, before any request', async () => {
    writeFileSync(join(outsideRoot, 'secret.png'), PNG_BYTES);
    const relative = `../${basename(outsideRoot)}/secret.png`;
    const result = await generateImageTool.handler({ subject: 'a fox', input_images: [relative] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project root');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses more than 16 input images before reading any of them', async () => {
    const names = Array.from({ length: 17 }, (_, index) => `missing-${index}.png`);
    const result = await generateImageTool.handler({ subject: 'a fox', input_images: names });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('at most 16');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a project file to /images/edits as a multipart form with the image field', async () => {
    writeFileSync(join(projectRoot, 'source.png'), PNG_BYTES);
    const result = await generateImageTool.handler({
      subject: 'a fox',
      changes: ['make it blue'],
      input_images: ['source.png'],
      output_format: 'webp',
    });
    expect(result.isError).toBeUndefined();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/images/edits');
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    const image = form.get('image') as File;
    expect(image.size).toBe(PNG_BYTES.length);
    expect(image.type).toBe('image/png');
    expect(form.get('prompt')).toContain('make it blue');
    expect(form.get('model')).toBe('gpt-image-2.6-sunburst');
    expect(form.get('output_format')).toBe('webp');
  });

  it('sends several input images under image[]', async () => {
    writeFileSync(join(projectRoot, 'a.png'), PNG_BYTES);
    writeFileSync(join(projectRoot, 'b.png'), PNG_BYTES);
    await generateImageTool.handler({ subject: 'a fox', input_images: ['a.png', 'b.png'] });
    const form = (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as FormData;
    expect(form.getAll('image[]')).toHaveLength(2);
    expect(form.get('image')).toBeNull();
  });

  it('refuses a project file above 35 MiB, before any request', async () => {
    const big = join(projectRoot, 'big.png');
    writeFileSync(big, PNG_BYTES);
    truncateSync(big, 35 * MIB + 1);
    const result = await generateImageTool.handler({ subject: 'a fox', input_images: ['big.png'] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('larger than 35 MiB');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a project file that is not a png, jpeg, gif or webp image', async () => {
    mkdirSync(join(projectRoot, 'docs'));
    writeFileSync(join(projectRoot, 'docs', 'notes.png'), 'plain text, not an image');
    const result = await generateImageTool.handler({ subject: 'a fox', input_images: ['docs/notes.png'] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not a png, jpeg, gif or webp image');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('generate_image: input_images from a URL', () => {
  it('downloads an https input image and sends it to the edits route', async () => {
    const request = serveImageUrl(PNG_BYTES);
    const result = await generateImageTool.handler({ subject: 'a fox', input_images: [`https://${PUBLIC_IP}/source.png`] });
    expect(result.isError).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    const form = (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as FormData;
    expect((form.get('image') as File).size).toBe(PNG_BYTES.length);
  });

  it('refuses a plain http input URL before any request', async () => {
    const request = serveImageUrl(PNG_BYTES);
    const result = await generateImageTool.handler({ subject: 'a fox', input_images: ['http://93.184.216.34/source.png'] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('https://');
    expect(request).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
