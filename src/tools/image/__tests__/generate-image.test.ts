/**
 * generate_image (OMC_ENABLE_TOOLS=image): the configuration checks, the OpenAI Images API route and the guards around
 * it. `fetch` is replaced by a stub, so no request leaves the test. The key used here is a made-up value.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOptInTools } from '../../opt-in-tools.js';
import { isExternalLLMDisabled } from '../../../lib/security-config.js';
import { generateImageTool } from '../tool.js';

let projectRoot = '';

vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

vi.mock('../../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

const ENV_KEYS = [
  'OMC_IMAGE_PROVIDER',
  'OMC_IMAGE_MODEL',
  'OMC_IMAGE_API_KEY',
  'OMC_IMAGE_BASE_URL',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'DASHSCOPE_API_KEY',
];
const KEY = 'img-test-key-0123456789abcdef';
const MIB = 1024 * 1024;
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('body')]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

let saved: Record<string, string | undefined>;
let fetchMock: ReturnType<typeof vi.fn>;

function tool() {
  return generateImageTool;
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

function jsonReply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function imageReply(bytes: Buffer): Response {
  return jsonReply({ data: [{ b64_json: bytes.toString('base64'), revised_prompt: 'a red fox' }] });
}

function setEnv(values: Record<string, string>): void {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
}

beforeAll(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'omc-generate-image-'));
  setEnv({ OMC_IMAGE_PROVIDER: 'openai', OMC_IMAGE_MODEL: 'gpt-image-2.6-sunburst', OMC_IMAGE_API_KEY: KEY });
  fetchMock = vi.fn(async () => imageReply(WEBP_BYTES));
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('generate_image: registration', () => {
  it('is registered only when the image group is named in OMC_ENABLE_TOOLS', () => {
    expect(buildOptInTools({}).map((t) => t.name)).not.toContain('generate_image');
    const tools = buildOptInTools({ OMC_ENABLE_TOOLS: 'image' });
    expect(tools.map((t) => t.name)).toEqual(['generate_image', 'make_gif', 'gif_frames']);
    expect(tools[0].annotations).toEqual({ openWorldHint: true });
  });
});

describe('generate_image: configuration', () => {
  it('names OMC_IMAGE_PROVIDER when it is not set, and lists the providers', async () => {
    delete process.env.OMC_IMAGE_PROVIDER;
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_IMAGE_PROVIDER');
    expect(textOf(result)).toContain('openai, gemini, openrouter, alibaba');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names OMC_IMAGE_MODEL when it is not set, and the two Images API model ids for openai', async () => {
    delete process.env.OMC_IMAGE_MODEL;
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_IMAGE_MODEL');
    expect(textOf(result)).toContain('gpt-image-2.6-sunburst');
    expect(textOf(result)).toContain('gpt-image-2.6-flare');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names the key variables when no key is set', async () => {
    delete process.env.OMC_IMAGE_API_KEY;
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_IMAGE_API_KEY');
    expect(textOf(result)).toContain('OPENAI_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the provider key when OMC_IMAGE_API_KEY is not set', async () => {
    delete process.env.OMC_IMAGE_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-provider-fallback-0123456789';
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBeUndefined();
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer sk-provider-fallback-0123456789');
  });

  it('refuses plain http in OMC_IMAGE_BASE_URL before any request', async () => {
    process.env.OMC_IMAGE_BASE_URL = 'http://example.com/v1';
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_IMAGE_BASE_URL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a base URL with a user name or password, without echoing it, before any request', async () => {
    process.env.OMC_IMAGE_BASE_URL = 'https://user:s3cretPass@gw.example.com/v1';
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_IMAGE_BASE_URL');
    expect(textOf(result)).not.toContain('s3cretPass');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses before any request when disableExternalLLM is set, and names the setting', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('generate_image: input images', () => {
  it('refuses a directory given as an input image, before any request, with a clean message', async () => {
    setEnv({ OMC_IMAGE_PROVIDER: 'gemini', OMC_IMAGE_MODEL: 'gemini-2.5-flash-image', OMC_IMAGE_API_KEY: KEY });
    mkdirSync(join(projectRoot, 'folder.png'));
    const result = await tool().handler({ subject: 'a fox', input_images: ['folder.png'] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not a regular file');
    expect(textOf(result)).toContain('folder.png');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses input images that together pass 64 MiB, before the second one is read or any request is sent', async () => {
    setEnv({ OMC_IMAGE_PROVIDER: 'gemini', OMC_IMAGE_MODEL: 'gemini-2.5-flash-image', OMC_IMAGE_API_KEY: KEY });
    for (const name of ['first.png', 'second.png']) {
      writeFileSync(join(projectRoot, name), PNG_BYTES);
      truncateSync(join(projectRoot, name), 35 * MIB);
    }
    const result = await tool().handler({ subject: 'a fox', input_images: ['first.png', 'second.png'] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('total of 64 MiB');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('generate_image: OpenAI Images API', () => {
  it('posts the prompt to /images/generations, saves the image with mode 0600 and reports the path', async () => {
    const result = await tool().handler({ subject: 'a fox', scene: 'a forest', style: 'watercolor' });
    expect(result.isError).toBeUndefined();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/images/generations');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe('gpt-image-2.6-sunburst');
    expect(body.prompt).toBe('a fox, a forest. watercolor.');
    expect(body.output_format).toBe('webp');
    expect(body.n).toBe(1);

    const match = textOf(result).match(/\.omc\/artifacts\/images\/[0-9a-f]{16}\.webp|artifacts\/images\/[0-9a-f]{16}\.webp/);
    expect(match).not.toBeNull();
  });

  it('sends the size that matches aspect_ratio', async () => {
    fetchMock.mockResolvedValueOnce(imageReply(PNG_BYTES));
    await tool().handler({ subject: 'a fox', aspect_ratio: '16:9', output_format: 'png' });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body.size).toBe('1536x1024');
    expect(body.output_format).toBe('png');
  });

  it('sends the request with redirect set to error, so the key is not sent on to a host a redirect names', async () => {
    await tool().handler({ subject: 'a fox' });
    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    expect(init.redirect).toBe('error');
  });

  it('writes the saved file with mode 0600', async () => {
    fetchMock.mockResolvedValueOnce(imageReply(PNG_BYTES));
    const result = await tool().handler({ subject: 'a fox', output_format: 'png' });
    const path = textOf(result).match(/\/[^\s]*artifacts\/images\/[0-9a-f]{16}\.png/)?.[0];
    expect(path).toBeDefined();
    expect(statSync(path!).mode & 0o777).toBe(0o600);
    expect(readFileSync(path!)).toEqual(PNG_BYTES);
  });

  it('rejects a count above 10 before any request', async () => {
    const result = await tool().handler({ subject: 'a fox', count: 11 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('count');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a reply whose bytes are not the requested format', async () => {
    fetchMock.mockResolvedValueOnce(imageReply(JPEG_BYTES));
    const result = await tool().handler({ subject: 'a fox', output_format: 'png' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Provider returned a jpeg image, not png.');
  });

  it('does not echo the key when the provider does', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonReply({ error: { message: `Incorrect API key provided: ${KEY}` } }, 401),
    );
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OpenAI image request failed (401)');
    expect(textOf(result)).not.toContain(KEY);
  });

  it('refuses a reply over 64 MB', async () => {
    const chunk = new Uint8Array(MIB);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await tool().handler({ subject: 'a fox' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('exceeded the supported size');
  });

  it('stops a request that has no answer after 3 minutes', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const pending = tool().handler({ subject: 'a fox' });
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('did not finish within 3 minutes');
  });
});
