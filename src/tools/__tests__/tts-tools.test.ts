/**
 * tts (OMC_ENABLE_TOOLS=tts): the OpenAI-compatible speech route, the output file and the guards around it. `fetch` is
 * replaced by a stub, so no request leaves the test. The keys used here are made-up values.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOptInTools } from '../opt-in-tools.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { ttsTool } from '../tts/tool.js';

let projectRoot = '';

vi.mock('../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

const ENV_KEYS = ['OMC_TTS_API_KEY', 'OMC_TTS_BASE_URL', 'OMC_TTS_MODEL'];
const KEY = 'tts-test-key-0123456789abcdef';
const BASE = 'https://speech.example.test/v1';

let saved: Record<string, string | undefined>;
let fetchMock: ReturnType<typeof vi.fn>;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function run(args: Record<string, unknown>): Promise<ToolResult> {
  return ttsTool.handler(args) as Promise<ToolResult>;
}

function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text).join('\n');
}

function audioReply(bytes: Buffer): Response {
  return new Response(bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
}

function setEnv(values: Record<string, string>): void {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
}

function requestBody(call = 0): Record<string, unknown> {
  return JSON.parse(String(fetchMock.mock.calls[call][1].body)) as Record<string, unknown>;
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
  projectRoot = mkdtempSync(join(tmpdir(), 'omc-tts-tools-'));
  setEnv({ OMC_TTS_API_KEY: KEY, OMC_TTS_BASE_URL: BASE, OMC_TTS_MODEL: 'speech-model-1' });
  fetchMock = vi.fn(async () => audioReply(Buffer.alloc(1000, 7)));
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('tts: registration', () => {
  it('is registered only when the tts group is named in OMC_ENABLE_TOOLS', () => {
    expect(buildOptInTools({}).map((t) => t.name)).not.toContain('tts');
    const tools = buildOptInTools({ OMC_ENABLE_TOOLS: 'tts' });
    expect(tools.map((t) => t.name)).toEqual(['tts']);
    expect(tools[0].annotations).toEqual({ openWorldHint: true });
  });
});

describe('tts: openai-compatible route', () => {
  it('writes the MP3 reply to the output file with mode 0600 and reports its size', async () => {
    const result = await run({ text: 'cześć', output_path: 'a.mp3' });
    expect(result.isError).toBeUndefined();
    const file = join(projectRoot, 'a.mp3');
    expect(statSync(file).size).toBe(1000);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/audio/speech`);
    expect(requestBody()).toMatchObject({ model: 'speech-model-1', input: 'cześć', response_format: 'mp3' });
    expect(textOf(result)).toContain('Saved 1000 bytes');
  });

  it('requests WAV for an output name with the .WAV suffix in any letter case', async () => {
    await run({ text: 'hi', output_path: 'A.WAV' });
    expect(requestBody()).toMatchObject({ response_format: 'wav' });
    expect(statSync(join(projectRoot, 'A.WAV')).size).toBe(1000);
  });

  it('sends the voice only when voice_id is given', async () => {
    await run({ text: 'hi', output_path: 'v.mp3', voice_id: 'alloy' });
    expect(requestBody()).toMatchObject({ voice: 'alloy' });
    await run({ text: 'hi', output_path: 'w.mp3' });
    expect(requestBody(1)).not.toHaveProperty('voice');
  });

  it('refuses an empty text or one over 15000 characters before any request', async () => {
    expect((await run({ text: '', output_path: 'a.mp3' })).isError).toBe(true);
    expect((await run({ text: 'x'.repeat(15001), output_path: 'a.mp3' })).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an output path outside the project before any request', async () => {
    const result = await run({ text: 'hi', output_path: '/etc/x.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project root');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an output file that is a symbolic link, and writes nothing through it', async () => {
    const target = join(projectRoot, 'real.bin');
    writeFileSync(target, 'keep');
    symlinkSync(target, join(projectRoot, 'link.mp3'));
    const result = await run({ text: 'hi', output_path: 'link.mp3' });
    expect(result.isError).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('keep');
  });

  it('names the variable when OMC_TTS_MODEL is not set, before any request', async () => {
    delete process.env.OMC_TTS_MODEL;
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_TTS_MODEL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a base URL that is plain http for a remote host', async () => {
    process.env.OMC_TTS_BASE_URL = 'http://speech.example.test/v1';
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_TTS_BASE_URL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses before any request when disableExternalLLM is set', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('masks the key and keeps the error text to 300 characters', async () => {
    const body = `bad key ${KEY} ${'e'.repeat(1000)}`;
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 401 }));
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).not.toContain(KEY);
    expect(text).toContain('[redacted]');
    expect(text).toContain('failed (401)');
    expect(text.length).toBeLessThan(400);
  });

  it('refuses a reply larger than 32 MB without reading it', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(Buffer.alloc(8), { status: 200, headers: { 'content-length': String(33 * 1024 * 1024) } }),
    );
    const result = await run({ text: 'hi', output_path: 'big.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('32 MB');
  });

  it('reports a missing key as an error that names the variable, before any request', async () => {
    delete process.env.OMC_TTS_API_KEY;
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_TTS_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
