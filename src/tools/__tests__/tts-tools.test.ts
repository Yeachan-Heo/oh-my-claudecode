/**
 * tts (OMC_ENABLE_TOOLS=tts): the output file, the OpenAI-compatible and xAI routes, the candidate chain, the
 * personas and the guards around them. `fetch` is replaced by a stub, so no request leaves the test. The keys
 * used here are made-up values.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOptInTools } from '../opt-in-tools.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { ttsTool } from '../tts/tool.js';

let projectRoot = '';
let configDir = '';

vi.mock('../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

const ENV_KEYS = [
  'OMC_TTS_API_KEY',
  'OMC_TTS_BASE_URL',
  'OMC_TTS_MODEL',
  'OMC_TTS_CHAIN',
  'XAI_API_KEY',
  'CLAUDE_CONFIG_DIR',
];
const KEY = 'tts-test-key-0123456789abcdef';
const XAI_KEY = 'xai-test-key-0123456789abcdef';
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

function audioReply(bytes: Buffer, status = 200): Response {
  return new Response(bytes, { status, headers: { 'content-type': 'audio/mpeg' } });
}

function setEnv(values: Record<string, string>): void {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
}

/** The JSON body of the n-th call to `fetch`. */
function bodyOf(call: number): Record<string, unknown> {
  return JSON.parse(String(fetchMock.mock.calls[call][1].body)) as Record<string, unknown>;
}

/** The URLs `fetch` was called with, in order. */
function urls(): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0]));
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
  // An empty configuration directory: no voice section, so no persona, unless a test writes one.
  configDir = mkdtempSync(join(tmpdir(), 'omc-tts-config-'));
  // The routes under test are the OpenAI-compatible one alone unless a test names a chain.
  setEnv({ OMC_TTS_API_KEY: KEY, OMC_TTS_BASE_URL: BASE, OMC_TTS_MODEL: 'speech-model-1', OMC_TTS_CHAIN: 'openai' });
  process.env.CLAUDE_CONFIG_DIR = join(configDir, 'claude');
  fetchMock = vi.fn(async () => audioReply(Buffer.alloc(1000, 7)));
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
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
    expect(urls()[0]).toBe(`${BASE}/audio/speech`);
    expect(bodyOf(0)).toMatchObject({ model: 'speech-model-1', input: 'cześć', response_format: 'mp3' });
    expect(textOf(result)).toContain('Saved 1000 bytes');
  });

  it('requests WAV for an output name with the .WAV suffix in any letter case', async () => {
    await run({ text: 'hi', output_path: 'A.WAV' });
    expect(bodyOf(0)).toMatchObject({ response_format: 'wav' });
    expect(statSync(join(projectRoot, 'A.WAV')).size).toBe(1000);
  });

  it('sends the voice only when voice_id is given', async () => {
    await run({ text: 'hi', output_path: 'v.mp3', voice_id: 'alloy' });
    expect(bodyOf(0)).toMatchObject({ voice: 'alloy' });
    await run({ text: 'hi', output_path: 'w.mp3' });
    expect(bodyOf(1)).not.toHaveProperty('voice');
  });

  it('refuses an empty text or one over 15000 characters before any request', async () => {
    expect((await run({ text: '', output_path: 'a.mp3' })).isError).toBe(true);
    expect((await run({ text: '   ', output_path: 'a.mp3' })).isError).toBe(true);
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
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readFileSync(target, 'utf8')).toBe('keep');
  });

  it('refuses a symbolic link that appears at the file name while the speech request runs', async () => {
    const target = join(projectRoot, 'keep.txt');
    writeFileSync(target, 'source');
    fetchMock.mockImplementation(async () => {
      symlinkSync(target, join(projectRoot, 'race.mp3'));
      return audioReply(Buffer.alloc(900, 3));
    });
    const result = await run({ text: 'hi', output_path: 'race.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('symbolic link');
    expect(readFileSync(target, 'utf8')).toBe('source');
  });

  it('refuses an existing file that is not .mp3 or .wav before any request, and leaves it as it is', async () => {
    writeFileSync(join(projectRoot, 'README.md'), '# Project');
    const result = await run({ text: 'hi', output_path: 'README.md' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('README.md');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readFileSync(join(projectRoot, 'README.md'), 'utf8')).toBe('# Project');
  });

  it('replaces an existing MP3 file at output_path with mode 0600', async () => {
    writeFileSync(join(projectRoot, 'old.mp3'), 'old');
    chmodSync(join(projectRoot, 'old.mp3'), 0o644);
    const result = await run({ text: 'hi', output_path: 'old.mp3' });
    expect(result.isError).toBeUndefined();
    expect(statSync(join(projectRoot, 'old.mp3')).size).toBe(1000);
    expect(statSync(join(projectRoot, 'old.mp3')).mode & 0o777).toBe(0o600);
  });

  it('keeps the existing file unchanged when the reply has no audio', async () => {
    writeFileSync(join(projectRoot, 'old.mp3'), 'old');
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(0), { status: 200 }));
    const result = await run({ text: 'hi', output_path: 'old.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('returned no audio');
    expect(readFileSync(join(projectRoot, 'old.mp3'), 'utf8')).toBe('old');
  });

  it('sends the voice alloy to the default endpoint when no voice is given', async () => {
    delete process.env.OMC_TTS_BASE_URL;
    await run({ text: 'hi', output_path: 'def.mp3' });
    expect(urls()[0]).toBe('https://api.openai.com/v1/audio/speech');
    expect(bodyOf(0)).toMatchObject({ voice: 'alloy' });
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

  it('refuses before any request when the only candidate is a cloud one and disableExternalLLM is set', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('masks the key and keeps the error text short', async () => {
    const body = `bad key ${KEY} ${'e'.repeat(1000)}`;
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 401 }));
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).not.toContain(KEY);
    expect(text).toContain('[redacted]');
    expect(text).toContain('failed (401)');
    expect(text.length).toBeLessThan(500);
  });

  it('frames the error text of a non-2xx reply as untrusted and reads only its first kilobytes', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1024;
        controller.enqueue(new Uint8Array(1024).fill(65));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(stream, { status: 500 }));
    const result = await run({ text: 'hi', output_path: 'e.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('UNTRUSTED CLI RESPONSE (tts:');
    expect(pulled).toBeLessThan(64 * 1024);
  });

  it('refuses a reply larger than 32 MB without reading it', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(Buffer.alloc(8), { status: 200, headers: { 'content-length': String(33 * 1024 * 1024) } }),
    );
    const result = await run({ text: 'hi', output_path: 'big.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('32 MB');
    expect(existsSync(join(projectRoot, 'big.mp3'))).toBe(false);
  });

  it('refuses a streamed reply larger than 32 MB that has no content-length', async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 40) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(stream, { status: 200 }));
    const result = await run({ text: 'hi', output_path: 'stream.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('32 MB');
    expect(sent).toBeLessThan(40);
    expect(existsSync(join(projectRoot, 'stream.mp3'))).toBe(false);
  });

  it('reports a missing key as an error that names the variable, before any request', async () => {
    delete process.env.OMC_TTS_API_KEY;
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_TTS_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('tts: candidate chain', () => {
  beforeEach(() => {
    process.env.XAI_API_KEY = XAI_KEY;
  });

  it('falls from a 401 of openai to xai, and the result names both candidates', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/audio/speech') ? new Response('no', { status: 401 }) : audioReply(Buffer.alloc(900, 3)),
    );
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBeUndefined();
    expect(statSync(join(projectRoot, 'a.mp3')).size).toBe(900);
    const text = textOf(result);
    expect(text).toContain('Saved 900 bytes');
    expect(text).toContain('openai');
    expect(text).toContain('xai');
  });

  it('skips openai without a request when its key is not set', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';
    delete process.env.OMC_TTS_API_KEY;
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBeUndefined();
    expect(urls()).toEqual(['https://api.x.ai/v1/tts']);
    expect(textOf(result)).toContain('OMC_TTS_API_KEY');
  });

  it('sends the xai body with the default voice and language, and no output_format for MP3', async () => {
    process.env.OMC_TTS_CHAIN = 'xai';
    await run({ text: 'hi', output_path: 'x.mp3' });
    expect(bodyOf(0)).toEqual({ text: 'hi', voice_id: 'eve', language: 'auto' });
  });

  it('sends output_format with the codec for WAV from xai', async () => {
    process.env.OMC_TTS_CHAIN = 'xai';
    await run({ text: 'hi', output_path: 'x.WAV', voice_id: 'rex', language: 'pl' });
    expect(bodyOf(0)).toEqual({
      text: 'hi',
      voice_id: 'rex',
      language: 'pl',
      output_format: { codec: 'wav', sample_rate: 24000 },
    });
  });

  it('sends the xai sample and bit rate overrides for MP3', async () => {
    process.env.OMC_TTS_CHAIN = 'xai';
    await run({ text: 'hi', output_path: 'x.mp3', sample_rate: 16000 });
    expect(bodyOf(0)).toMatchObject({ output_format: { codec: 'mp3', sample_rate: 16000, bit_rate: 128000 } });
  });

  it('sends a non-default bit rate to xai for MP3', async () => {
    process.env.OMC_TTS_CHAIN = 'xai';
    await run({ text: 'hi', output_path: 'x.mp3', bit_rate: 192000 });
    expect(bodyOf(0)).toMatchObject({ output_format: { codec: 'mp3', sample_rate: 24000, bit_rate: 192000 } });
  });

  it('skips openai when a sample rate is asked for, since it cannot honour it', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';
    const result = await run({ text: 'hi', output_path: 'a.mp3', sample_rate: 16000 });
    expect(urls()).toEqual(['https://api.x.ai/v1/tts']);
    expect(textOf(result)).toContain('sample_rate');
  });

  it('skips openai when a bit rate is asked for, since it cannot honour it', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';
    const result = await run({ text: 'hi', output_path: 'a.mp3', bit_rate: 128000 });
    expect(urls()).toEqual(['https://api.x.ai/v1/tts']);
    expect(textOf(result)).toContain('bit_rate');
  });

  it('skips openai on the default endpoint when the text is over 4096 characters', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';
    delete process.env.OMC_TTS_BASE_URL;
    const result = await run({ text: 'x'.repeat(4097), output_path: 'long.mp3' });
    expect(result.isError).toBeUndefined();
    expect(urls()).toEqual(['https://api.x.ai/v1/tts']);
    expect(textOf(result)).toContain('4096');
  });

  it('stops the chain when the audio cannot be written, without a second paid synthesis', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';
    mkdirSync(join(projectRoot, 'd.mp3'));
    const result = await run({ text: 'hi', output_path: 'd.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('EISDIR');
    expect(urls()).toEqual([`${BASE}/audio/speech`]);
  });

  it('reports a speech request that passes the 60 second limit as a timeout', async () => {
    const controller = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    try {
      fetchMock.mockImplementation(async () => {
        controller.abort();
        throw new Error('aborted');
      });
      const result = await run({ text: 'hi', output_path: 'slow.mp3' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('did not finish within 60 seconds');
      expect(spy).toHaveBeenCalledWith(60 * 1000);
      expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses local in OMC_TTS_CHAIN, since the voice engine writes no files', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,local';
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_TTS_CHAIN');
    expect(textOf(result)).toContain('local');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the default chain openai, xai when OMC_TTS_CHAIN is not set', async () => {
    delete process.env.OMC_TTS_CHAIN;
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/audio/speech') ? new Response('no', { status: 401 }) : audioReply(Buffer.alloc(900, 3)),
    );
    await run({ text: 'hi', output_path: 'd.mp3' });
    expect(urls()).toEqual([`${BASE}/audio/speech`, 'https://api.x.ai/v1/tts']);
  });

  it('fails with every cloud candidate skipped when disableExternalLLM is set', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const result = await run({ text: 'hi', output_path: 'strict.mp3' });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(existsSync(join(projectRoot, 'strict.mp3'))).toBe(false);
  });

  it('keeps the masked key of xai out of the error text', async () => {
    process.env.OMC_TTS_CHAIN = 'xai';
    fetchMock.mockResolvedValueOnce(new Response(`echo ${XAI_KEY}`, { status: 403 }));
    const result = await run({ text: 'hi', output_path: 'a.mp3' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain(XAI_KEY);
    expect(textOf(result)).toContain('[redacted]');
  });
});

/** Writes the voice section of .omc-config.json in the test configuration directory. */
function writeVoiceSection(voice: unknown): void {
  mkdirSync(join(configDir, 'claude'), { recursive: true });
  writeFileSync(join(configDir, 'claude', '.omc-config.json'), JSON.stringify({ voice }));
}

const NARR = {
  narr: { label: 'Narrator', provider: 'openai', providers: { openai: { voice: 'alloy' } } },
};

describe('tts: personas', () => {
  it('sends the voice bound to the persona for the provider', async () => {
    writeVoiceSection({ personas: NARR });
    const result = await run({ text: 'hi', output_path: 'p.mp3', persona: 'narr' });
    expect(result.isError).toBeUndefined();
    expect(bodyOf(0)).toMatchObject({ voice: 'alloy' });
  });

  it('lets an explicit voice_id win over the persona voice', async () => {
    writeVoiceSection({ personas: NARR });
    await run({ text: 'hi', output_path: 'p.mp3', persona: 'narr', voice_id: 'echo' });
    expect(bodyOf(0)).toMatchObject({ voice: 'echo' });
  });

  it('takes the model from the persona binding over OMC_TTS_MODEL', async () => {
    writeVoiceSection({
      personas: { narr: { label: 'Narrator', provider: 'openai', providers: { openai: { voice: 'alloy', model: 'narr-model' } } } },
    });
    await run({ text: 'hi', output_path: 'p.mp3', persona: 'narr' });
    expect(bodyOf(0)).toMatchObject({ model: 'narr-model' });
  });

  it('uses voice.persona from the configuration when the call names no persona', async () => {
    writeVoiceSection({ persona: 'narr', personas: NARR });
    await run({ text: 'hi', output_path: 'p.mp3' });
    expect(bodyOf(0)).toMatchObject({ voice: 'alloy' });
  });

  it('ignores a persona provider that is not in OMC_TTS_CHAIN', async () => {
    process.env.XAI_API_KEY = XAI_KEY;
    writeVoiceSection({ personas: { rex: { label: 'Rex', provider: 'xai', providers: { xai: { voice: 'rex' } } } } });
    const result = await run({ text: 'hi', output_path: 'p.mp3', persona: 'rex' });
    expect(result.isError).toBeUndefined();
    expect(urls()).toEqual([`${BASE}/audio/speech`]);
  });

  it('refuses a persona that binds a key which is not a speech provider, before any request', async () => {
    writeVoiceSection({ personas: { odd: { label: 'Odd', provider: 'openai', providers: { local: { voice: 'a' } } } } });
    const result = await run({ text: 'hi', output_path: 'p.mp3', persona: 'odd' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('unknown provider "local"');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an unknown persona before any request', async () => {
    writeVoiceSection({ personas: NARR });
    const result = await run({ text: 'hi', output_path: 'p.mp3', persona: 'nope' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('nope');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a persona whose providers entry is not an object', async () => {
    writeVoiceSection({ personas: { bad: { label: 'Bad', provider: 'openai', providers: 'openai' } } });
    const result = await run({ text: 'hi', output_path: 'p.mp3', persona: 'bad' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('bad');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('tries the persona provider first among the candidates, with its own voice', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';
    process.env.XAI_API_KEY = XAI_KEY;
    writeVoiceSection({
      personas: { rex: { label: 'Rex', provider: 'xai', providers: { xai: { voice: 'rex' } } } },
    });
    await run({ text: 'hi', output_path: 'p.mp3', persona: 'rex' });
    expect(urls()[0]).toBe('https://api.x.ai/v1/tts');
    expect(bodyOf(0)).toMatchObject({ voice_id: 'rex' });
  });
});
