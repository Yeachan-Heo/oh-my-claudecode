/**
 * generate_image with `gif`: the provider draws a sprite sheet of the frames, and the GIF is assembled from it. `fetch`
 * is replaced by a stub, so no request leaves the test. The key used here is a made-up value.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeGif } from '../gif/decode.js';
import { encodePng } from '../gif/png.js';
import { generateImageTool } from '../tool.js';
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
const SHEET_3X3 = encodePng({ width: 3, height: 3, data: new Uint8Array(3 * 3 * 4).fill(200) });

let fetchMock: ReturnType<typeof vi.fn>;

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

function sentBody(call = 0): Record<string, unknown> {
  return JSON.parse(String((fetchMock.mock.calls[call] as [string, RequestInit])[1].body)) as Record<string, unknown>;
}

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'omc-generate-gif-'));
  for (const key of Object.keys(process.env).filter((name) => name.startsWith('OMC_IMAGE_'))) {
    delete process.env[key];
  }
  process.env.OMC_IMAGE_PROVIDER = 'openai';
  process.env.OMC_IMAGE_MODEL = 'gpt-image-2.6-sunburst';
  process.env.OMC_IMAGE_API_KEY = KEY;
  fetchMock = vi.fn(async () =>
    new Response(JSON.stringify({ data: [{ b64_json: SHEET_3X3.toString('base64') }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('generate_image: gif', () => {
  it('asks for a PNG sprite sheet of 9 cells in a 3 by 3 grid by default and writes the GIF of its cells', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', gif: {} });
    expect(result.isError).toBeUndefined();

    const body = sentBody();
    expect(body.output_format).toBe('png');
    expect(String(body.prompt)).toContain('3 columns and 3 rows');

    const path = textOf(result).match(/\/\S*artifacts\/images\/[0-9a-f]{16}\.gif/)?.[0];
    expect(path).toBeDefined();
    const bytes = readFileSync(path!);
    expect(bytes.subarray(0, 6).toString('ascii')).toBe('GIF89a');
    const decoded = decodeGif(bytes);
    expect(decoded.frames).toHaveLength(9);
    expect(decoded.frames.map((frame) => frame.delayMs)).toEqual(Array(9).fill(200));
  });

  it('refuses output_format with gif, before any request', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', gif: {}, output_format: 'webp' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('output_format');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a count other than 1 with gif, before any request', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', gif: {}, count: 2 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('count');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a sheet that is not a PNG, names the provider and the mime type, and keeps the sheet', async () => {
    process.env.OMC_IMAGE_PROVIDER = 'gemini';
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: jpeg.toString('base64') } }] } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const result = await generateImageTool.handler({ subject: 'a bouncing ball', gif: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('gemini');
    expect(textOf(result)).toContain('image/jpeg');
    expect(textOf(result)).toContain('saved at');
  });

  it('refuses a frame_count above 16, before any request', async () => {
    const result = await generateImageTool.handler({ subject: 'a fox', gif: { frame_count: 17 } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('gif.frame_count');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
