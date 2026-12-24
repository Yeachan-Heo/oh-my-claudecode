/**
 * Letta Cloud routes: the speech provider of tts, the video provider of video_generate (OMC_VIDEO_PROVIDER=letta) and the
 * generate_music tool of the `music` group. `fetch` is replaced by a stub, so no request leaves the test. The keys used here
 * are made-up values.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOptInTools } from '../opt-in-tools.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { ttsTool } from '../tts/tool.js';
import { generateMusicTool } from '../media/music.js';
import { musicGenerateTool, videoGenerateTool } from '../media/tool.js';
import { listJobs } from '../../../scripts/lib/media-jobs.mjs';
import { LETTA_WAV_MAX_CHARS } from '../tts/providers/letta.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { lettaVideoAdapter } from '../../../scripts/lib/media-letta.mjs';
import { providerChain, providerMessage, readMediaConfig, saveDownload } from '../../../scripts/lib/media-providers.mjs';

let projectRoot = '';
/** A config directory without .omc-config.json: the media settings are the defaults. Read at collection time, so made here. */
const emptyConfigDir = mkdtempSync(join(tmpdir(), 'letta-media-config-'));

vi.mock('../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

// The download guard looks up the name of a redirect target. cdn.example.com is answered with a public address here, so no DNS
// query leaves the test.
vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>();
  return {
    ...actual,
    lookup: (hostname: string, options: never) =>
      hostname === 'cdn.example.com' ? Promise.resolve([{ address: '93.184.216.34', family: 4 }]) : actual.lookup(hostname, options),
  };
});

const ENV_KEYS = [
  'OMC_TTS_CHAIN',
  'OMC_ENABLE_TOOLS',
  'OMC_VIDEO_PROVIDER',
  'LETTA_BASE_URL',
  'LETTA_API_KEY',
  'CLAUDE_CONFIG_DIR',
];
const BASE = 'https://x.test/';
const KEY = 'letta-test-key-0123456789abcdef';
const VOICE = 'JBFqnCBsd6RMkjVDRZzb';

let saved: Record<string, string | undefined>;
let fetchMock: ReturnType<typeof vi.fn>;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function run(tool: { handler: (args: Record<string, unknown>) => unknown }, args: Record<string, unknown>): Promise<ToolResult> {
  return tool.handler(args) as Promise<ToolResult>;
}

function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text).join('\n');
}

function setEnv(values: Record<string, string>): void {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
}

function bodyOf(call: number): Record<string, unknown> {
  return JSON.parse(String(fetchMock.mock.calls[call][1].body)) as Record<string, unknown>;
}

function urls(): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0]));
}

function audioReply(bytes: Buffer, status = 200): Response {
  return new Response(bytes, { status, headers: { 'content-type': 'audio/mpeg' } });
}

function jsonReply(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

/** A 200 reply whose body is cut off after its first bytes, as a reset connection leaves it. */
function cutOffReply(): Response {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"status":'));
      controller.error(new Error('connection reset'));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

function timedReply(): Response {
  return jsonReply({ audio_base64: Buffer.from('abc').toString('base64'), alignment: {}, normalized_alignment: {}, words: [] });
}

function chunk(index: number) {
  return {
    text: `[Verse]\nline ${index}`,
    duration_ms: 3000,
    positive_styles: ['pop'],
    negative_styles: [],
    context_adherence: 'high',
  };
}

beforeAll(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(emptyConfigDir, { recursive: true, force: true });
});

beforeEach(() => {
  // The project keeps OMC state (media jobs), so it lives under the home directory, as the other tests with state do.
  projectRoot = mkdtempSync(join(homedir(), 'letta-media-project-'));
  setEnv({ LETTA_BASE_URL: BASE, LETTA_API_KEY: KEY, OMC_TTS_CHAIN: 'letta', CLAUDE_CONFIG_DIR: emptyConfigDir });
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('letta speech provider of tts', () => {
  it('posts the text to the speech route and writes the audio with mode 0600', async () => {
    fetchMock.mockResolvedValueOnce(audioReply(Buffer.from('ID3-audio')));

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE });

    expect(result.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urls()[0]).toBe('https://x.test/v1/audio/speech');
    expect(fetchMock.mock.calls[0][1].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(bodyOf(0)).toMatchObject({ text: 'Hello', voice_id: VOICE, model_id: 'eleven_v4', output_format: 'mp3_44100_128' });
    const file = join(projectRoot, 'a.mp3');
    expect(readFileSync(file, 'utf8')).toBe('ID3-audio');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('refuses a 402 reply about credits without a retry', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'no credits' }), { status: 402 }));

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/credits/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a 500 reply once and then reports the failure', async () => {
    fetchMock.mockImplementation(async () => new Response('{"message":"boom"}', { status: 500 }));

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE });

    expect(result.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the suggestion of a 400 whole up to 32 000 characters and cuts a longer reply', async () => {
    const suggestion = 'x'.repeat(40_000);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'bad_prompt', suggestion }), { status: 400 }));

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('bad_prompt');
    expect(textOf(result)).toContain('x'.repeat(31_000));
    expect(textOf(result)).not.toContain('x'.repeat(32_000));
  });

  it('sends no request without LETTA_API_KEY and names the sign-in step', async () => {
    delete process.env.LETTA_API_KEY;

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/Authenticate with Letta Cloud/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('writes the word timings next to the audio when with_timestamps is set', async () => {
    const words = [{ text: 'Hello', type: 'word', start: 0, end: 0.5 }];
    fetchMock.mockResolvedValueOnce(
      jsonReply({
        audio_base64: Buffer.from('abc').toString('base64'),
        alignment: {},
        normalized_alignment: {},
        words,
      }),
    );

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE, with_timestamps: true });

    expect(result.isError).toBeUndefined();
    expect(urls()[0]).toBe('https://x.test/v1/audio/speech/with-timestamps');
    expect(readFileSync(join(projectRoot, 'a.mp3'), 'utf8')).toBe('abc');
    expect(JSON.parse(readFileSync(join(projectRoot, 'a.json'), 'utf8')).words).toEqual(words);
    expect(existsSync(join(projectRoot, 'a.json'))).toBe(true);
  });

  it('refuses word timings whose .json file is a symbolic link, before any request, and writes through nothing', async () => {
    const target = join(projectRoot, 'package.json');
    writeFileSync(target, '{"name":"demo"}');
    symlinkSync(target, join(projectRoot, 'a.json'));
    fetchMock.mockResolvedValueOnce(timedReply());

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE, with_timestamps: true });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('symbolic link');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readFileSync(target, 'utf8')).toBe('{"name":"demo"}');
  });

  it('refuses word timings when the .json file already exists, so an existing package.json is not replaced', async () => {
    writeFileSync(join(projectRoot, 'package.json'), '{"name":"demo"}');
    fetchMock.mockResolvedValueOnce(timedReply());

    const result = await run(ttsTool, { text: 'Hello', output_path: 'package.mp3', voice_id: VOICE, with_timestamps: true });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('already exists');
    expect(textOf(result)).toContain('remove it or choose another output_path');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readFileSync(join(projectRoot, 'package.json'), 'utf8')).toBe('{"name":"demo"}');
  });

  it('keeps the audio and reports the timings as not written when the .json file appears after the check', async () => {
    fetchMock.mockImplementationOnce(async () => {
      writeFileSync(join(projectRoot, 'a.json'), 'other');
      return timedReply();
    });

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE, with_timestamps: true });

    expect(result.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(projectRoot, 'a.mp3'), 'utf8')).toBe('abc');
    expect(readFileSync(join(projectRoot, 'a.json'), 'utf8')).toBe('other');
    expect(textOf(result)).toContain('Word timings not written');
    expect(textOf(result)).toContain('already exists');
  });

  it('refuses speech under disableExternalLLM before any request', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValueOnce(true);

    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.mp3', voice_id: VOICE });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(join(projectRoot, 'a.mp3'))).toBe(false);
  });

  it('skips Letta for a wav text longer than the wav limit, before any request', async () => {
    const result = await run(ttsTool, { text: 'x'.repeat(LETTA_WAV_MAX_CHARS + 1), output_path: 'long.wav', voice_id: VOICE });

    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(join(projectRoot, 'long.wav'))).toBe(false);
  });

  it('refuses word timings when output_path is itself the .json file, which would overwrite the audio', async () => {
    fetchMock.mockResolvedValueOnce(timedReply());
    const result = await run(ttsTool, { text: 'Hello', output_path: 'a.json', voice_id: VOICE, with_timestamps: true });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('overwrite the audio');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(join(projectRoot, 'a.json'))).toBe(false);
  });
});

describe('generate_music in the music group', () => {
  it('is registered only when the music group is named in OMC_ENABLE_TOOLS', () => {
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'music' }).map((tool) => tool.name)).toContain('generate_music');
    expect(buildOptInTools({}).map((tool) => tool.name)).not.toContain('generate_music');
  });

  it('refuses a length under 3 seconds before any request', async () => {
    const result = await run(generateMusicTool, { prompt: 'lofi', music_length_ms: 2000, output_path: 'm.mp3' });

    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('streams the song to the file with the format in the query and not in the body', async () => {
    fetchMock.mockResolvedValueOnce(audioReply(Buffer.from('song')));

    const result = await run(generateMusicTool, { prompt: 'lofi', music_length_ms: 30000, output_path: 'm.mp3' });

    expect(result.isError).toBeUndefined();
    expect(urls()[0]).toBe('https://x.test/v1/audio/music/stream?output_format=mp3_48000_192');
    expect(bodyOf(0)).toMatchObject({ prompt: 'lofi', music_length_ms: 30000, model_id: 'music_v2_5' });
    expect(bodyOf(0)).not.toHaveProperty('output_format');
    expect(readFileSync(join(projectRoot, 'm.mp3'), 'utf8')).toBe('song');
    expect(statSync(join(projectRoot, 'm.mp3')).mode & 0o777).toBe(0o600);
  });

  it('refuses a song under disableExternalLLM before any request', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValueOnce(true);

    const result = await run(generateMusicTool, { prompt: 'lofi', music_length_ms: 30000, output_path: 'm.mp3' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(join(projectRoot, 'm.mp3'))).toBe(false);
  });

  it('refuses a .wav output_path and a plan of 603000 ms before any request', async () => {
    const wav = await run(generateMusicTool, { prompt: 'lofi', music_length_ms: 30000, output_path: 'm.wav' });
    const long = await run(generateMusicTool, {
      composition_plan: {
        chunks: [...Array.from({ length: 5 }, (_, index) => ({ ...chunk(index), duration_ms: 120000 })), { ...chunk(5), duration_ms: 3000 }],
      },
      output_path: 'm.mp3',
    });

    expect(wav.isError).toBe(true);
    expect(textOf(wav)).toContain('must end with .mp3');
    expect(long.isError).toBe(true);
    expect(textOf(long)).toContain('603000 ms long: the limit is 600000 ms');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a plan with 31 chunks, or a prompt together with a plan, before any request', async () => {
    const tooMany = await run(generateMusicTool, {
      composition_plan: { chunks: Array.from({ length: 31 }, (_, index) => chunk(index)) },
      output_path: 'm.mp3',
    });
    const both = await run(generateMusicTool, {
      prompt: 'lofi',
      composition_plan: { chunks: [chunk(0)] },
      output_path: 'm.mp3',
    });

    expect(tooMany.isError).toBe(true);
    expect(both.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('letta video provider of video_generate', () => {
  const config = readMediaConfig(emptyConfigDir);
  const env = () => ({ OMC_VIDEO_PROVIDER: 'letta', LETTA_BASE_URL: BASE, LETTA_API_KEY: KEY });
  const models = {
    data: [
      {
        id: 'bytedance/seedance-2.5',
        supported_durations: [4, 6, 8],
        supported_resolutions: ['720p'],
        supported_aspect_ratios: ['16:9'],
      },
    ],
  };

  it('refuses a duration outside the model set before POST /v1/videos', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply(models));

    await expect(
      lettaVideoAdapter.start({ kind: 'video', prompt: 'a fox', options: { duration: 7 }, config, env: env() }),
    ).rejects.toThrow(/duration/);
    expect(urls()).toEqual(['https://x.test/v1/videos/models']);
  });

  it('does not mark a failed start request retryable, so the worker cannot submit a second paid video', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"message":"boom"}', { status: 502 }));

    const error = await lettaVideoAdapter.start({ kind: 'video', prompt: 'a fox', config, env: env() }).catch((caught) => caught);

    expect(error).toMatchObject({ status: 502, retryable: false });
    expect(urls()).toEqual(['https://x.test/v1/videos']);
  });

  it('submits a job with the values the model lists', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply(models));
    fetchMock.mockResolvedValueOnce(jsonReply({ id: 'vid1', polling_url: 'https://x.test/v1/videos/vid1', status: 'pending' }));

    const handle = await lettaVideoAdapter.start({ kind: 'video', prompt: 'a fox', options: { duration: 6 }, config, env: env() });

    expect(urls()[1]).toBe('https://x.test/v1/videos');
    expect(bodyOf(1)).toMatchObject({ model: 'bytedance/seedance-2.5', prompt: 'a fox', duration: 6 });
    expect(handle).toMatchObject({ id: 'vid1' });
  });

  it('polls until completed and downloads the content with the auth header', async () => {
    const handle = { base: BASE, id: 'vid1' };
    fetchMock.mockResolvedValueOnce(jsonReply({ status: 'pending' }));
    fetchMock.mockResolvedValueOnce(jsonReply({ status: 'in_progress' }));
    fetchMock.mockResolvedValueOnce(jsonReply({ status: 'completed' }));

    const states = [];
    for (let i = 0; i < 3; i += 1) states.push((await lettaVideoAdapter.poll(handle, { env: env() })).state);
    const download = await lettaVideoAdapter.download(handle, { env: env(), kind: 'video', config });

    expect(states).toEqual(['running', 'running', 'done']);
    expect(download).toMatchObject({
      url: 'https://x.test/v1/videos/vid1/content?index=0',
      trustedBase: BASE,
      headers: { authorization: `Bearer ${KEY}` },
    });
  });

  it('aborts a request when the job is interrupted', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply({ status: 'in_progress' }));
    const stop = new AbortController();

    await lettaVideoAdapter.poll({ base: BASE, id: 'vid1' }, { env: env(), signal: stop.signal });
    stop.abort();

    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('sends the key only to the letta origin, also after a redirect of the content', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/v.mp4' } }));
    fetchMock.mockResolvedValueOnce(new Response('video', { headers: { 'content-type': 'video/mp4' } }));
    const download = await lettaVideoAdapter.download({ base: BASE, id: 'vid1' }, { env: env(), kind: 'video', config });

    await saveDownload(download, join(projectRoot, 'out'), 1024);

    expect(fetchMock.mock.calls[0][1].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(urls()[1]).toBe('https://cdn.example.com/v.mp4');
    expect(fetchMock.mock.calls[1][1].headers).toBeUndefined();
  });

  it('reports an expired job with its error text', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply({ status: 'expired', error: 'x' }));

    const result = await lettaVideoAdapter.poll({ base: BASE, id: 'vid1' }, { env: env() });

    expect(result).toEqual({ state: 'failed', error: 'x' });
  });

  it('keeps a poll whose body is cut off retryable, so a paid video is not failed', async () => {
    fetchMock.mockResolvedValueOnce(cutOffReply());

    await expect(lettaVideoAdapter.poll({ base: BASE, id: 'vid1' }, { env: env() })).rejects.toMatchObject({ transient: true, paid: true });
  });

  it('ends a start whose body is cut off as paid and not retryable, so no other provider runs', async () => {
    fetchMock.mockResolvedValueOnce(cutOffReply());

    await expect(lettaVideoAdapter.start({ kind: 'video', prompt: 'a cat', options: {}, config, env: env() })).rejects.toMatchObject({
      paid: true,
      transient: false,
    });
  });

  it('masks the Letta key in a provider message', () => {
    expect(providerMessage(new Error(`bad key ${KEY}`), { LETTA_API_KEY: KEY })).toBe('bad key [redacted]');
  });

  it('is refused without LETTA_API_KEY and sends no request', async () => {
    await expect(
      lettaVideoAdapter.start({ kind: 'video', prompt: 'a fox', config, env: { OMC_VIDEO_PROVIDER: 'letta', LETTA_BASE_URL: BASE } }),
    ).rejects.toThrow(/Authenticate with Letta Cloud/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a 429 or a 502 during the poll as running, so the attempt deadline alone ends the wait', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"message":"slow"}', { status: 429 }));
    fetchMock.mockResolvedValueOnce(new Response('{"message":"boom"}', { status: 502 }));
    fetchMock.mockResolvedValueOnce(jsonReply({ status: 'completed' }));

    const handle = { base: BASE, id: 'vid1' };
    expect(await lettaVideoAdapter.poll(handle, { env: env() })).toEqual({ state: 'running' });
    expect(await lettaVideoAdapter.poll(handle, { env: env() })).toEqual({ state: 'running' });
    expect(await lettaVideoAdapter.poll(handle, { env: env() })).toEqual({ state: 'done' });
  });

  it('marks a failure after the POST was sent as paid, so the worker ends the job and does not start another provider', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply(models));
    fetchMock.mockResolvedValueOnce(new Response('{"message":"boom"}', { status: 500 }));

    const error = await lettaVideoAdapter
      .start({ kind: 'video', prompt: 'a fox', options: { duration: 6 }, config, env: env() })
      .catch((caught) => caught);

    expect(error).toMatchObject({ status: 500, paid: true, retryable: false });
  });

  it('marks a 303 on the start as paid and sends the POST without following the redirect', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply(models));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 303, headers: { location: `${BASE}/v1/videos/vid1` } }));

    const error = await lettaVideoAdapter
      .start({ kind: 'video', prompt: 'a fox', options: { duration: 6 }, config, env: env() })
      .catch((caught) => caught);

    expect(error).toMatchObject({ status: 303, paid: true, retryable: false });
    expect(fetchMock.mock.calls[1][1].redirect).toBe('manual');
  });

  it('is chosen only by OMC_VIDEO_PROVIDER=letta and never for music', () => {
    expect(providerChain('video', config, env(), undefined)[0]).toBe('letta');
    expect(providerChain('video', config, { LETTA_BASE_URL: BASE, LETTA_API_KEY: KEY }, undefined)).not.toContain('letta');
    expect(providerChain('music', config, env(), undefined)).not.toContain('letta');
  });
});

describe('video_generate parameters through the job and the real worker', () => {
  const MODEL = 'bytedance/seedance-2.5';
  let server: ReturnType<typeof createServer>;
  let posts: Array<Record<string, unknown>> = [];
  let stateDir = '';
  let savedStateDir: string | undefined;

  function readBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      let text = '';
      request.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
      });
      request.on('end', () => resolve(text));
    });
  }

  /** The Letta stand-in on loopback: the model list, a job that completes at once, and the MP4 content. */
  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url ?? '';
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && path === '/v1/videos/models') {
      response.end(JSON.stringify({ data: [{ id: MODEL, supported_durations: [4, 6, 8], supported_resolutions: ['720p'], supported_aspect_ratios: ['16:9'] }] }));
      return;
    }
    if (request.method === 'POST' && path === '/v1/videos') {
      posts.push(JSON.parse(await readBody(request)) as Record<string, unknown>);
      response.end(JSON.stringify({ id: `vid${posts.length}` }));
      return;
    }
    if (request.method === 'GET' && path.endsWith('/content?index=0')) {
      response.setHeader('content-type', 'video/mp4');
      response.end('fake-mp4');
      return;
    }
    if (request.method === 'GET' && path.startsWith('/v1/videos/')) {
      response.end(JSON.stringify({ status: 'completed' }));
      return;
    }
    response.statusCode = 404;
    response.end();
  }

  beforeEach(async () => {
    // The job store lives in a directory of its own: the tool and the worker read OMC_STATE_DIR, so no job of another test
    // is listed. The variable is restored after each test.
    savedStateDir = process.env.OMC_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), 'letta-media-state-'));
    process.env.OMC_STATE_DIR = stateDir;
    // The real fetch: the parameter check and the worker (a separate process) reach the loopback stand-in.
    vi.unstubAllGlobals();
    posts = [];
    server = createServer((request, response) => {
      answer(request, response).catch(() => response.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('the stand-in has no loopback port');
    setEnv({
      OMC_VIDEO_PROVIDER: 'letta',
      LETTA_BASE_URL: `http://127.0.0.1:${address.port}/`,
      LETTA_API_KEY: KEY,
      CLAUDE_CONFIG_DIR: emptyConfigDir,
    });
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** Reads the job until the worker has finished it. */
  async function finished(jobId: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const job = JSON.parse(textOf(await run(videoGenerateTool, { action: 'status', job_id: jobId }))) as Record<string, unknown>;
      if (job.status === 'succeeded' || job.status === 'failed') return job;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`job ${jobId} did not finish`);
  }

  it('sends the duration the call sets, and another duration is another job', async () => {
    const six = await run(videoGenerateTool, { action: 'generate', prompt: 'a fox', duration: 6 });
    const four = await run(videoGenerateTool, { action: 'generate', prompt: 'a fox', duration: 4 });
    expect(six.isError).toBeFalsy();
    expect(four.isError).toBeFalsy();
    const jobSix = JSON.parse(textOf(six)) as { job_id: string };
    const jobFour = JSON.parse(textOf(four)) as { job_id: string };
    expect(jobFour.job_id).not.toBe(jobSix.job_id);

    const doneSix = await finished(jobSix.job_id);
    const doneFour = await finished(jobFour.job_id);
    expect(doneSix.status).toBe('succeeded');
    expect(doneFour.status).toBe('succeeded');
    expect(existsSync(String(doneSix.outputPath))).toBe(true);
    expect(posts).toEqual(
      expect.arrayContaining([
        { model: MODEL, prompt: 'a fox', duration: 6 },
        { model: MODEL, prompt: 'a fox', duration: 4 },
      ]),
    );
  }, 60_000);

  it('refuses a duration the model does not list before any job is created or POST is sent', async () => {
    const result = await run(videoGenerateTool, { action: 'generate', prompt: 'a fox', duration: 7 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/duration 7 is not supported/);
    expect(posts).toEqual([]);
    expect(listJobs(getOmcRoot(projectRoot), 'video')).toEqual([]);
  });

  it('refuses duration for music_generate before any request', async () => {
    const result = await run(musicGenerateTool, { action: 'generate', prompt: 'a song', duration: 6 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/video_generate only/);
    expect(posts).toEqual([]);
  });
});
