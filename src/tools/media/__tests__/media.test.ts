/**
 * Background media jobs (video_generate, music_generate): the job store, the provider chain and adapters, the worker
 * that runs a job, the wake hook and the delivery at session start. Provider HTTP is a real local server; no test
 * reaches an external service.
 */
import { fork, spawn, spawnSync } from 'node:child_process';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildOptInTools } from '../../opt-in-tools.js';
import { isExternalLLMDisabled } from '../../../lib/security-config.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { mediaWorkerScriptPath, musicGenerateTool, videoGenerateTool } from '../tool.js';
import {
  MUSIC_REUSE_WINDOW_MS,
  TERMINAL_STATES,
  createJob,
  findReusableJob,
  jobsDirOf,
  listJobs,
  readJob,
  requestHashOf,
  undeliveredSummary,
  updateJob,
} from '../../../../scripts/lib/media-jobs.mjs';
import { resolveOmcStateRoot } from '../../../../scripts/lib/state-root.mjs';
import {
  ADAPTERS,
  isAllowedMediaUrl,
  providerChain,
  providerMessage,
  readMediaConfig,
  saveDownload,
  timeoutFor,
} from '../../../../scripts/lib/media-providers.mjs';

const WORKER = fileURLToPath(new URL('../../../../scripts/media-worker.mjs', import.meta.url));
const WAKE = fileURLToPath(new URL('../../../../scripts/media-wake.mjs', import.meta.url));
const HOOKS_JSON = fileURLToPath(new URL('../../../../hooks/hooks.json', import.meta.url));
const SESSION_ADVISORY = fileURLToPath(new URL('../../../../scripts/lib/session-advisory.mjs', import.meta.url));
const SESSION_START = fileURLToPath(new URL('../../../../scripts/session-start.mjs', import.meta.url));

let root = '';
let omcRoot = '';
let servers: Server[] = [];
let projectRoot = '';

vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

vi.mock('../../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-media-'));
  omcRoot = join(root, '.omc');
  mkdirSync(omcRoot, { recursive: true });
});

afterEach(async () => {
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  servers = [];
  rmSync(root, { recursive: true, force: true });
});

/** A local HTTP server for one test. It answers `handler`; the base URL is returned. */
async function localServer(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('media jobs: the job store (08.1)', () => {
  it('creates a queued job file under state/media-jobs with the fields of the plan', () => {
    const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });

    expect(job.status).toBe('queued');
    expect(job.delivered).toBe(false);
    expect(job.attempts).toEqual([]);
    expect(job.outputPath).toBeNull();
    expect(job.requestHash).toBe(requestHashOf('video', 'x'));
    const onDisk = JSON.parse(readFileSync(join(jobsDirOf(omcRoot), `${job.id}.json`), 'utf8'));
    expect(onDisk).toMatchObject({ id: job.id, kind: 'video', status: 'queued', requestHash: job.requestHash });
  });

  it('returns the same job for the same request while it is queued or running', () => {
    const first = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });

    expect(findReusableJob(omcRoot, 'video', 'x', Date.now())?.id).toBe(first.id);
    updateJob(omcRoot, first.id, { status: 'running' });
    expect(findReusableJob(omcRoot, 'video', 'x', Date.now())?.id).toBe(first.id);
    expect(findReusableJob(omcRoot, 'video', 'other prompt', Date.now())).toBeUndefined();
  });

  it('reuses a finished music job for 120 s, but not a finished video job', () => {
    const music = createJob(omcRoot, { kind: 'music', prompt: 'x', candidates: ['fal'] });
    const video = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });
    const finishedAt = Date.now();
    updateJob(omcRoot, music.id, { status: 'succeeded', finishedAt });
    updateJob(omcRoot, video.id, { status: 'succeeded', finishedAt });

    expect(findReusableJob(omcRoot, 'music', 'x', finishedAt + MUSIC_REUSE_WINDOW_MS - 1)?.id).toBe(music.id);
    expect(findReusableJob(omcRoot, 'music', 'x', finishedAt + MUSIC_REUSE_WINDOW_MS)).toBeUndefined();
    expect(findReusableJob(omcRoot, 'video', 'x', finishedAt)).toBeUndefined();
  });

  it('does not reuse a job for another provider chain, or a queued job that no worker has updated within its budget', () => {
    const job = createJob(omcRoot, { kind: 'video', prompt: 'r', candidates: ['fal'] }, 1_000);

    expect(findReusableJob(omcRoot, 'video', 'r', 2_000, { candidates: ['fal'], liveMs: 5_000 })?.id).toBe(job.id);
    expect(findReusableJob(omcRoot, 'video', 'r', 2_000, { candidates: ['command'] })).toBeUndefined();
    expect(findReusableJob(omcRoot, 'video', 'r', 7_000, { candidates: ['fal'], liveMs: 5_000 })).toBeUndefined();
  });

  it('does not read a job whose id is not a UUID, so an id cannot point outside the jobs directory', () => {
    const job = createJob(omcRoot, { kind: 'video', prompt: 'p', candidates: ['fal'] });
    // The files that these ids address: <omcRoot>/secret.json, and a jobs file under a name that is not a UUID.
    writeFileSync(join(omcRoot, 'secret.json'), JSON.stringify({ ...job, id: '../../secret' }));
    writeFileSync(join(jobsDirOf(omcRoot), 'not-a-uuid.json'), JSON.stringify({ ...job, id: 'not-a-uuid' }));
    expect(readJob(omcRoot, '../../secret')).toBeNull();
    expect(readJob(omcRoot, 'not-a-uuid')).toBeNull();
  });

  it('reuses a job only for the same options, so the same prompt with another duration is a new job', () => {
    const five = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'], options: { duration: 5 } });
    updateJob(omcRoot, five.id, { status: 'running' });

    expect(findReusableJob(omcRoot, 'video', 'x', Date.now(), { options: { duration: 5 } })?.id).toBe(five.id);
    expect(findReusableJob(omcRoot, 'video', 'x', Date.now(), { options: { duration: 10 } })).toBeUndefined();
    expect(findReusableJob(omcRoot, 'video', 'x', Date.now())).toBeUndefined();
  });

  it('lists jobs of one kind, newest first, and leaves no temporary file behind', () => {
    const older = createJob(omcRoot, { kind: 'video', prompt: 'a', candidates: ['fal'] }, 1_000);
    const newer = createJob(omcRoot, { kind: 'video', prompt: 'b', candidates: ['fal'] }, 2_000);
    createJob(omcRoot, { kind: 'music', prompt: 'c', candidates: ['fal'] }, 3_000);

    expect(listJobs(omcRoot, 'video').map((job) => job.id)).toEqual([newer.id, older.id]);
    expect(readdirSync(jobsDirOf(omcRoot)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

/** A config directory whose .omc-config.json holds `config`. */
function configDirWith(config: unknown): string {
  const dir = mkdtempSync(join(root, 'config-'));
  writeFileSync(join(dir, '.omc-config.json'), JSON.stringify(config));
  return dir;
}

const MIB = 1024 * 1024;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('media providers: settings, chain and adapters (08.2)', () => {
  it('reads the defaults when the config has no media section', () => {
    const config = readMediaConfig(configDirWith({}));

    expect(config.maxBytes).toBe(16 * MIB);
    expect(timeoutFor('video', config)).toBe(300_000);
    expect(timeoutFor('music', config)).toBe(300_000);
  });

  it('raises a music timeout below 120 s to 120 s and leaves a video timeout as set', () => {
    const config = readMediaConfig(
      configDirWith({ media: { models: { music: { timeoutMs: 1000 }, video: { timeoutMs: 1000 } } } }),
    );

    expect(timeoutFor('music', config)).toBe(120_000);
    expect(timeoutFor('video', config)).toBe(1000);
  });

  it('refuses a fal base URL that is neither https nor a loopback http address, and an unknown provider name', () => {
    expect(() => readMediaConfig(configDirWith({ media: { falBaseUrl: 'http://example.com' } }))).toThrow(/falBaseUrl/);
    expect(() =>
      readMediaConfig(configDirWith({ media: { models: { video: { primary: 'nope' } } } })),
    ).toThrow(/nope/);
  });

  it('the chain is the requested model, then the configured primary, then the fallbacks, without repeats', () => {
    const config = readMediaConfig(
      configDirWith({ media: { models: { video: { primary: 'command', fallbacks: ['fal', 'command'] } } } }),
    );

    expect(providerChain('video', config, {}, 'fal')).toEqual(['fal', 'command']);
    expect(providerChain('video', config, {}, undefined)).toEqual(['command', 'fal']);
  });

  it('without a primary, autodetection keeps only the adapters that have their settings, in order fal, command', () => {
    const config = readMediaConfig(
      configDirWith({
        media: { models: { video: { fal: 'fal-ai/test-model', command: [process.execPath, 'x.mjs'] } } },
      }),
    );

    expect(providerChain('video', config, { FAL_KEY: 'key' }, undefined)).toEqual(['fal', 'command']);
    expect(providerChain('video', config, {}, undefined)).toEqual(['command']);
    expect(providerChain('music', config, { FAL_KEY: 'key' }, undefined)).toEqual([]);
  });

  it('accepts only https URLs and loopback http URLs', () => {
    expect(isAllowedMediaUrl('https://v3.fal.media/a.mp4')).toBe(true);
    expect(isAllowedMediaUrl('http://127.0.0.1:9/a.mp4')).toBe(true);
    expect(isAllowedMediaUrl('http://localhost:9/a.mp4')).toBe(true);
    expect(isAllowedMediaUrl('http://example.com/a.mp4')).toBe(false);
    expect(isAllowedMediaUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedMediaUrl('not a url')).toBe(false);
  });

  it('fal: a 500 reply fails the start with the status and without the key', async () => {
    const base = await localServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"detail":"boom"}');
    });
    const config = readMediaConfig(configDirWith({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t' } } } }));

    const started = ADAPTERS.fal.start({ kind: 'video', prompt: 'x', config, env: { FAL_KEY: 'SECRETKEY123' } });
    await expect(started).rejects.toThrow(/500/);
    await expect(started).rejects.not.toThrow(/SECRETKEY123/);
  });

  it('fal: the key is removed from an error body before the body is cut to the excerpt', async () => {
    const key = 'Q'.repeat(80);
    const base = await localServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`${'x'.repeat(240)}${key}`);
    });
    const config = readMediaConfig(configDirWith({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t' } } } }));
    const env = { FAL_KEY: key };
    const error = await ADAPTERS.fal.start({ kind: 'video', prompt: 'x', config, env }).catch((caught: unknown) => caught);
    expect(providerMessage(error, env)).not.toMatch(/Q/);
  });

  it('command: the key is removed from stderr before the stderr is cut to the excerpt', async () => {
    const key = 'Q'.repeat(80);
    const script = "process.stderr.write('x'.repeat(240) + process.env.FAL_KEY); process.exit(1);";
    const config = readMediaConfig(configDirWith({ media: { models: { video: { command: [process.execPath, '-e', script] } } } }));
    const env = { FAL_KEY: key };
    const handle = await ADAPTERS.command.start({ kind: 'video', prompt: 'x', config, env });
    let polled = await ADAPTERS.command.poll(handle, { env });
    while (polled.state === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 10));
      polled = await ADAPTERS.command.poll(handle, { env });
    }
    if (polled.state !== 'failed') throw new Error('the command did not fail');
    expect(providerMessage(new Error(polled.error), env)).toContain('[redacted]');
    expect(providerMessage(new Error(polled.error), env)).not.toMatch(/Q/);
  });

  it('fal: the start is not cut to one request window; it gets the time left until the attempt deadline', async () => {
    let base = '';
    base = await localServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status_url: `${base}/s`, response_url: `${base}/r` }));
    });
    const config = readMediaConfig(configDirWith({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t' } } } }));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await ADAPTERS.fal.start({ kind: 'video', prompt: 'x', config, env: { FAL_KEY: 'k' }, deadline: Date.now() + 300_000 });
      expect(Number(timeout.mock.calls[0]?.[0])).toBeGreaterThan(200_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('fal: the start body carries duration, resolution and aspect ratio, and leaves out the ones not set', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let base = '';
    base = await localServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8');
      });
      req.on('end', () => {
        bodies.push(JSON.parse(raw) as Record<string, unknown>);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ request_id: 'r1', status_url: `${base}/s`, response_url: `${base}/r` }));
      });
    });
    const config = readMediaConfig(configDirWith({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t' } } } }));
    const env = { FAL_KEY: 'key' };

    await ADAPTERS.fal.start({
      kind: 'video',
      prompt: 'x',
      options: { duration: 10, resolution: '720p', aspectRatio: '16:9' },
      config,
      env,
    });
    await ADAPTERS.fal.start({ kind: 'video', prompt: 'x', config, env });

    expect(bodies[0]).toEqual({ prompt: 'x', duration: 10, resolution: '720p', aspect_ratio: '16:9' });
    expect(Object.keys(bodies[1])).toEqual(['prompt']);
  });

  it('fal: the queue runs to COMPLETED, and the output names the video URL', async () => {
    let base = '';
    let statusCalls = 0;
    base = await localServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/fal-ai/t') {
        res.end(JSON.stringify({ request_id: 'r1', status_url: `${base}/s`, response_url: `${base}/r` }));
      } else if (req.url === '/s') {
        statusCalls += 1;
        res.end(JSON.stringify({ status: statusCalls === 1 ? 'IN_QUEUE' : statusCalls === 2 ? 'IN_PROGRESS' : 'COMPLETED' }));
      } else if (req.url === '/r') {
        res.end(JSON.stringify({ video: { url: `${base}/out.mp4` } }));
      } else {
        res.writeHead(404).end();
      }
    });
    const config = readMediaConfig(configDirWith({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t' } } } }));
    const env = { FAL_KEY: 'key' };

    const handle = await ADAPTERS.fal.start({ kind: 'video', prompt: 'x', config, env });
    const states: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const { state } = await ADAPTERS.fal.poll(handle, { env });
      states.push(state);
      if (state === 'done') break;
    }
    expect(states).toEqual(['running', 'running', 'done']);
    expect(await ADAPTERS.fal.download(handle, { config, env, kind: 'video' })).toEqual({ url: `${base}/out.mp4` });
  });

  it('command: the request arrives on stdin as JSON, the output path on stdout, and a non-zero exit fails', async () => {
    const script = join(root, 'provider.mjs');
    writeFileSync(
      script,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "let text = '';",
        "process.stdin.on('data', (chunk) => (text += chunk));",
        "process.stdin.on('end', () => {",
        '  const request = JSON.parse(text);',
        "  if (request.prompt === 'fail') { process.stderr.write('no quota'); process.exit(3); }",
        "  const file = join(process.env.OUT_DIR, 'out.mp4');",
        "  writeFileSync(file, `${request.kind}:${request.prompt}`);",
        '  process.stdout.write(JSON.stringify({ path: file }));',
        '});',
      ].join('\n'),
    );
    const config = readMediaConfig(configDirWith({ media: { models: { video: { command: [process.execPath, script] } } } }));
    const env = { OUT_DIR: root };

    const runTo = async (prompt: string) => {
      const handle = await ADAPTERS.command.start({ kind: 'video', prompt, config, env });
      let poll = await ADAPTERS.command.poll(handle, { env });
      for (let i = 0; i < 100 && poll.state === 'running'; i += 1) {
        await pause(20);
        poll = await ADAPTERS.command.poll(handle, { env });
      }
      return { handle, poll };
    };

    const ok = await runTo('hello');
    expect(ok.poll.state).toBe('done');
    const download = await ADAPTERS.command.download(ok.handle, { config, env, kind: 'video' });
    expect(readFileSync(download.file as string, 'utf8')).toBe('video:hello');

    const failed = await runTo('fail');
    expect(failed.poll).toMatchObject({ state: 'failed', error: expect.stringMatching(/exit 3/) });
  });

  it('saveDownload writes the body with its extension and refuses a body above the limit, leaving no file', async () => {
    const base = await localServer((req, res) => {
      const size = req.url === '/big.mp4' ? 2048 : 512;
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(size) });
      res.end(Buffer.alloc(size, 7));
    });
    const mediaDir = join(omcRoot, 'media');

    const saved = await saveDownload({ url: `${base}/small.mp4` }, join(mediaDir, 'job1'), 1024);
    expect(saved).toBe(join(mediaDir, 'job1.mp4'));
    expect(readFileSync(saved).length).toBe(512);

    await expect(saveDownload({ url: `${base}/big.mp4` }, join(mediaDir, 'job2'), 1024)).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(readdirSync(mediaDir).filter((name) => name.startsWith('job2'))).toEqual([]);
  });

  it('every provider request and download carries an abort signal, so a stalled connection cannot hang the worker', async () => {
    const base = await localServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end('abc');
    });
    const falBase = await localServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status_url: `${base}/status`, response_url: `${base}/response` }));
    });
    const spy = vi.spyOn(globalThis, 'fetch');
    try {
      const config = readMediaConfig(configDirWith({ media: { falBaseUrl: falBase, models: { video: { fal: 'm' } } } }));
      await ADAPTERS.fal.start({ kind: 'video', prompt: 'x', config, env: { FAL_KEY: 'k' } });
      expect(spy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
      await saveDownload({ url: `${base}/clip.mp4` }, join(root, 'clip'), 1024);
      expect(spy.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      spy.mockRestore();
    }
  });
});

/** A fal queue on a local server: POST <model> returns the status and response URLs; the status steps through `statuses`. */
async function falQueueServer(options: { startStatus?: number; statuses?: string[]; fileBytes?: Buffer }): Promise<string> {
  const ref = { base: '' };
  const statuses = options.statuses ?? ['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'];
  const fileBytes = options.fileBytes ?? Buffer.alloc(1024, 1);
  let polls = 0;
  ref.base = await localServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/fal-ai/t') {
      if (options.startStatus) {
        res.writeHead(options.startStatus).end('{}');
        return;
      }
      res.end(JSON.stringify({ status_url: `${ref.base}/s`, response_url: `${ref.base}/r` }));
    } else if (req.url === '/s') {
      res.end(JSON.stringify({ status: statuses[Math.min(polls, statuses.length - 1)] }));
      polls += 1;
    } else if (req.url === '/r') {
      res.end(JSON.stringify({ video: { url: `${ref.base}/out.mp4` } }));
    } else if (req.url === '/out.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(fileBytes.length) });
      res.end(fileBytes);
    } else {
      res.writeHead(404).end();
    }
  });
  return ref.base;
}

/** A command provider: reads the request from stdin and writes out.mp4 to OUT_DIR, then prints its path. */
function writeCommandProvider(): string[] {
  const script = join(root, 'provider.mjs');
  writeFileSync(
    script,
    [
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "let text = '';",
      "process.stdin.on('data', (chunk) => (text += chunk));",
      "process.stdin.on('end', () => {",
      "  const file = join(process.env.OUT_DIR, 'out.mp4');",
      "  writeFileSync(file, Buffer.alloc(2048, 2));",
      '  process.stdout.write(JSON.stringify({ path: file }));',
      '});',
    ].join('\n'),
  );
  return [process.execPath, script];
}

/** Runs the worker for one job as a child process, as the tool does detached, and resolves with its exit code. */
function runWorker(jobId: string, configDir: string): Promise<number | null> {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir, FAL_KEY: 'test-key', OUT_DIR: root };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER, omcRoot, jobId], { env, stdio: 'ignore' });
    child.once('exit', (code) => resolve(code));
  });
}

describe('media worker: runs one job (08.3)', { timeout: 20_000 }, () => {
  it('queued, running, succeeded: the output lands in .omc/media and the job records it', async () => {
    const base = await falQueueServer({});
    const configDir = configDirWith({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t' } } } });
    const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });

    expect(await runWorker(job.id, configDir)).toBe(0);

    const done = readJob(omcRoot, job.id);
    expect(done).toMatchObject({ status: 'succeeded', provider: 'fal', error: null, delivered: false });
    expect(done?.outputPath).toBe(join(omcRoot, 'media', `${job.id}.mp4`));
    expect(readFileSync(done?.outputPath as string).length).toBe(1024);
    expect(done?.attempts).toMatchObject([{ provider: 'fal', status: 'succeeded' }]);
  });

  it('a first provider that fails to start hands over to the second, and the job records both attempts', async () => {
    const base = await falQueueServer({ startStatus: 500 });
    const command = writeCommandProvider();
    const configDir = configDirWith({
      media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t', command } } },
    });
    const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal', 'command'] });

    await runWorker(job.id, configDir);

    const done = readJob(omcRoot, job.id);
    expect(done).toMatchObject({ status: 'succeeded', provider: 'command' });
    expect(done?.attempts).toMatchObject([
      { provider: 'fal', status: 'failed', error: 'provider_error' },
      { provider: 'command', status: 'succeeded' },
    ]);
  });

  it('an output of 17 MiB with the 16 MiB limit fails with too_large and leaves no file', async () => {
    const base = await falQueueServer({ fileBytes: Buffer.alloc(17 * MIB, 3) });
    const configDir = configDirWith({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t' } } } });
    const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });

    await runWorker(job.id, configDir);

    expect(readJob(omcRoot, job.id)).toMatchObject({ status: 'failed', error: 'too_large', outputPath: null });
    const mediaDir = join(omcRoot, 'media');
    expect(existsSync(mediaDir) ? readdirSync(mediaDir).filter((name) => name.startsWith(job.id)) : []).toEqual([]);
  });

  it('the worker gives the fal start the time left until the attempt deadline, not one request window', async () => {
    const base = await falQueueServer({ statuses: ['COMPLETED'] });
    const configDir = configDirWith({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t', timeoutMs: 120_000 } } } });
    const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });
    // A preload inside the worker's own process records the timeout of every request signal, so the start's window is read there.
    const probe = join(root, 'record-timeouts.mjs');
    const record = join(root, 'timeouts.txt');
    writeFileSync(
      probe,
      [
        "import { appendFileSync } from 'node:fs';",
        'const timeoutOf = AbortSignal.timeout.bind(AbortSignal);',
        'AbortSignal.timeout = (ms) => {',
        `  appendFileSync(${JSON.stringify(record)}, \`\${ms}\\n\`);`,
        '  return timeoutOf(ms);',
        '};',
      ].join('\n'),
    );
    const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir, FAL_KEY: 'test-key', OUT_DIR: root };
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, ['--import', pathToFileURL(probe).href, WORKER, omcRoot, job.id], { env, stdio: 'ignore' });
      child.once('exit', (exit) => resolve(exit));
    });

    expect(code).toBe(0);
    expect(readJob(omcRoot, job.id)).toMatchObject({ status: 'succeeded' });
    const [start] = readFileSync(record, 'utf8').trim().split('\n');
    expect(Number(start)).toBeGreaterThan(100_000);
  });

  it('a job that runs past its timeout fails with timeout and the provider request is not waited for', async () => {
    const base = await falQueueServer({ statuses: ['IN_PROGRESS'] });
    const configDir = configDirWith({
      media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t', timeoutMs: 1000 } } },
    });
    const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });

    const started = Date.now();
    await runWorker(job.id, configDir);

    expect(readJob(omcRoot, job.id)).toMatchObject({ status: 'failed', error: 'timeout' });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('a job with no provider in its chain fails with no_provider', async () => {
    const configDir = configDirWith({});
    const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: [] });

    await runWorker(job.id, configDir);

    expect(readJob(omcRoot, job.id)).toMatchObject({ status: 'failed', error: 'no_provider' });
  });
});

function names(tools: Array<{ name: string }>): string[] {
  return tools.map((tool) => tool.name);
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

/** The config dir, FAL_KEY and OMC_STATE_DIR of the tool calls; the worker inherits them, so the environment is restored after each test. */
const SAVED_ENV = ['CLAUDE_CONFIG_DIR', 'FAL_KEY', 'OMC_STATE_DIR'] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = Object.fromEntries(SAVED_ENV.map((key) => [key, process.env[key]]));
  delete process.env.OMC_STATE_DIR;
  projectRoot = root;
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  for (const key of SAVED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function useConfig(config: unknown, falKey: string | undefined = 'test-key'): void {
  process.env.CLAUDE_CONFIG_DIR = configDirWith(config);
  if (falKey === undefined) delete process.env.FAL_KEY;
  else process.env.FAL_KEY = falKey;
}

async function waitForTerminal(id: string): Promise<{ status: string }> {
  for (let i = 0; i < 300; i += 1) {
    const job = readJob(getOmcRoot(projectRoot), id);
    if (job && TERMINAL_STATES.includes(job.status)) return job;
    await pause(50);
  }
  throw new Error(`job ${id} did not finish`);
}

describe('media tools: registration and input (08.4)', () => {
  it('registers the two tools only with the media group and a provider for that kind', () => {
    useConfig({ media: { models: { video: { fal: 'fal-ai/t' } } } });

    expect(names(buildOptInTools({ OMC_ENABLE_TOOLS: 'media', FAL_KEY: 'key' }))).toEqual(['video_generate']);
    expect(names(buildOptInTools({ OMC_ENABLE_TOOLS: 'media' }))).toEqual([]);
    expect(names(buildOptInTools({ FAL_KEY: 'key' }))).toEqual([]);
    expect(names(buildOptInTools({ OMC_ENABLE_TOOLS: 'media', OMC_DISABLE_TOOLS: 'media', FAL_KEY: 'key' }))).toEqual([]);
  });

  it('takes the three actions and rejects any other', () => {
    const schema = z.object(videoGenerateTool.schema as z.ZodRawShape);

    expect(schema.safeParse({ action: 'generate', prompt: 'x' }).success).toBe(true);
    expect(schema.safeParse({ action: 'status', job_id: 'x' }).success).toBe(true);
    expect(schema.safeParse({ action: 'list' }).success).toBe(true);
    expect(schema.safeParse({ action: 'cancel' }).success).toBe(false);
  });
});

describe('media wake hook (08.5)', { timeout: 20_000 }, () => {
  const PLUGIN_TOOL = (name: string) => `mcp__plugin_oh-my-claudecode_t__${name}`;

  function wakeEntry(): { matcher: string; hooks: Array<{ command: string; args: string[]; timeout: number; asyncRewake?: boolean }> } {
    const manifest = JSON.parse(readFileSync(HOOKS_JSON, 'utf8')) as { hooks: { PostToolUse: Array<{ matcher: string; hooks: Array<{ command: string; args: string[]; timeout: number; asyncRewake?: boolean }> }> } };
    const entry = manifest.hooks.PostToolUse.find((group) => group.hooks.some((hook) => hook.args.some((arg) => arg.endsWith('media-wake.mjs'))));
    if (!entry) throw new Error('no PostToolUse entry runs media-wake.mjs');
    return entry;
  }

  /** Runs the wake hook with a PostToolUse input on stdin and resolves with its exit code and stderr. */
  function runWake(input: unknown): Promise<{ code: number | null; stderr: string; elapsedMs: number }> {
    const started = Date.now();
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [WAKE], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.once('exit', (code) => resolve({ code, stderr, elapsedMs: Date.now() - started }));
      child.stdin.end(JSON.stringify(input));
    });
  }

  function hookInput(action: string, jobId: string, cwd: string) {
    return {
      session_id: 'test-session',
      cwd,
      hook_event_name: 'PostToolUse',
      tool_name: PLUGIN_TOOL('video_generate'),
      tool_input: { action, prompt: 'x' },
      tool_response: [{ type: 'text', text: JSON.stringify({ job_id: jobId, status: 'queued' }) }],
    };
  }

  it('the hooks.json entry matches only the plugin server video and music generate tools', () => {
    const entry = wakeEntry();
    const matcher = new RegExp(entry.matcher);

    expect(matcher.test(PLUGIN_TOOL('video_generate'))).toBe(true);
    expect(matcher.test(PLUGIN_TOOL('music_generate'))).toBe(true);
    expect(matcher.test('mcp__t__video_generate')).toBe(false);
    expect(matcher.test(PLUGIN_TOOL('video_status'))).toBe(false);
  });

  it('the entry is asyncRewake with a 900 s timeout and runs the wake script through run.cjs', () => {
    const hook = wakeEntry().hooks[0];

    expect(hook).toMatchObject({ command: 'node', asyncRewake: true, timeout: 900 });
    expect(hook.args[0]).toMatch(/scripts\/run\.cjs$/);
    expect(hook.args[1]).toMatch(/scripts\/media-wake\.mjs$/);
  });

  it('status and list exit 0 at once, without waiting for the job', async () => {
    const stateRoot = await resolveOmcStateRoot(root);
    const job = createJob(stateRoot, { kind: 'video', prompt: 'w', candidates: [] });

    const result = await runWake(hookInput('status', job.id, root));

    expect(result.code).toBe(0);
    expect(result.elapsedMs).toBeLessThan(1000);
  });

  it('a generate whose job already succeeded exits 2 with the path on stderr, and marks the job delivered', async () => {
    const stateRoot = await resolveOmcStateRoot(root);
    const job = createJob(stateRoot, { kind: 'video', prompt: 'done', candidates: [] });
    updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: join(stateRoot, 'media', `${job.id}.mp4`), finishedAt: Date.now() });

    const result = await runWake(hookInput('generate', job.id, root));

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`media job ${job.id} succeeded: ${join(stateRoot, 'media', `${job.id}.mp4`)}`);
    expect(readJob(stateRoot, job.id)?.delivered).toBe(true);
  });

  it('a generate whose job is still running waits, then exits 2 when the worker finishes', async () => {
    const stateRoot = await resolveOmcStateRoot(root);
    const job = createJob(stateRoot, { kind: 'video', prompt: 'slow', candidates: [] });
    setTimeout(() => updateJob(stateRoot, job.id, { status: 'failed', error: 'timeout', finishedAt: Date.now() }), 1200);

    const result = await runWake(hookInput('generate', job.id, root));

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`media job ${job.id} failed: timeout`);
  });
});

describe('media delivery at session start (08.6)', () => {
  /** Finished jobs with created times 1..n, so the newest is the last one created. */
  function finishedJobs(count: number, delivered: (index: number) => boolean): string[] {
    return Array.from({ length: count }, (_, index) => {
      const job = createJob(omcRoot, { kind: 'video', prompt: `p${index}`, candidates: [] }, 1_000 + index);
      updateJob(omcRoot, job.id, {
        status: index % 2 === 0 ? 'succeeded' : 'failed',
        error: index % 2 === 0 ? null : 'timeout',
        delivered: delivered(index),
        finishedAt: 1_000 + index,
      });
      return job.id;
    });
  }

  it('lists up to five finished jobs that were not delivered, newest first, and skips delivered and running ones', () => {
    const ids = finishedJobs(7, (index) => index === 6);
    createJob(omcRoot, { kind: 'video', prompt: 'running', candidates: [] }, 9_000);

    const lines = (undeliveredSummary(omcRoot) ?? '').split('\n');

    expect(lines).toHaveLength(6);
    expect(lines[1]).toContain(ids[5]);
    expect(lines[5]).toContain(ids[1]);
    expect(lines.join('\n')).not.toContain(ids[6]);
    expect(lines[3]).toContain(ids[3]);
    expect(lines[3]).toContain('failed: timeout');
  });

  it('lists a job that finished long ago, since no time limit applies to the delivery', () => {
    const job = createJob(omcRoot, { kind: 'music', prompt: 'old', candidates: [] }, 1_000);
    updateJob(omcRoot, job.id, { status: 'succeeded', outputPath: '/x.mp3', finishedAt: 1_000 });

    expect(undeliveredSummary(omcRoot)).toContain(job.id);
  });

  it('returns null when nothing is left to report', () => {
    expect(undeliveredSummary(omcRoot)).toBeNull();
  });

  it('flattens and bounds the stored error, and leaves out a file that is not a job', () => {
    const failed = createJob(omcRoot, { kind: 'video', prompt: 'f', candidates: [] }, 1_000);
    updateJob(omcRoot, failed.id, { status: 'failed', error: `timeout\n- media job injected${'x'.repeat(1_000)}`, finishedAt: 1_000 });
    // A file under a UUID name that lacks the job fields (no createdAt, no updatedAt).
    const forgedId = '00000000-0000-4000-8000-000000000001';
    writeFileSync(join(jobsDirOf(omcRoot), `${forgedId}.json`), JSON.stringify({ id: forgedId, kind: 'video', status: 'failed', delivered: false, error: 'forged' }));

    const lines = (undeliveredSummary(omcRoot) ?? '').split('\n');
    const detail = `timeout - media job injected${'x'.repeat(1_000)}`.slice(0, 300);

    expect(lines).toEqual(['Finished media jobs not yet reported:', `- media job ${failed.id} (video) failed: ${detail}`]);
  });

  it('the advisory child step reports the same summary to SessionStart', async () => {
    const ids = finishedJobs(2, () => false);
    const expected = undeliveredSummary(omcRoot);
    const child = fork(SESSION_ADVISORY, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const reply = await new Promise((resolve) => {
      child.once('message', resolve);
      child.send({ step: 'media', options: { stateRoot: omcRoot }, deadline: Date.now() + 10_000 });
    });
    child.kill();

    expect(reply).toEqual({ text: expected, jobIds: [ids[1], ids[0]] });
  });

  it('the advisory child step leaves the jobs it reports undelivered; SessionStart marks them once their notice is in its output', async () => {
    const ids = finishedJobs(2, () => false);
    const child = fork(SESSION_ADVISORY, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const reply = await new Promise((resolve) => {
      child.once('message', resolve);
      child.send({ step: 'media', options: { stateRoot: omcRoot }, deadline: Date.now() + 10_000 });
    });
    child.kill();

    expect((reply as { text: string }).text).toContain(ids[0]);
    expect(undeliveredSummary(omcRoot)).toContain(ids[0]);
  });
});

describe('media notice at SessionStart (session-start.mjs)', () => {
  /**
   * The SessionStart output for `cwd`, with the media group on or off. HOME is its own directory, so the hook reads no state
   * of the developer's home, and the state variables that would move the state root are unset.
   */
  function sessionStart(cwd: string, home: string, media: boolean, extraEnv: Record<string, string> = {}): string {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
    delete env.OMC_STATE_DIR;
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.OMC_ENABLE_TOOLS;
    delete env.OMC_DISABLE_TOOLS;
    delete env.OMC_TEAM_WORKER;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    if (media) env.OMC_ENABLE_TOOLS = 'media';
    Object.assign(env, extraEnv);
    const result = spawnSync(process.execPath, [SESSION_START], {
      cwd,
      input: JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: `media-${Math.random().toString(36).slice(2)}`,
        cwd,
        source: 'startup',
      }),
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    return String(result.stdout);
  }

  /** The state root that the hook resolves for a checkout under this HOME. */
  async function stateRootOf(project: string, home: string, extraEnv: Record<string, string> = {}): Promise<string> {
    vi.stubEnv('HOME', home);
    for (const [key, value] of Object.entries(extraEnv)) vi.stubEnv(key, value);
    try {
      return await resolveOmcStateRoot(project);
    } finally {
      vi.unstubAllEnvs();
    }
  }

  /** A checkout under the working directory, not under tmpdir(): OMC does not anchor state in tmpdir (isSensitiveStateLocation). */
  // Directories made under the working directory are removed after each test, whether or not the test passed.
  const checkouts: string[] = [];
  afterEach(() => {
    for (const dir of checkouts.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeCheckout(): string {
    const project = mkdtempSync(join(process.cwd(), 'omc-media-start-'));
    checkouts.push(project);
    expect(spawnSync('git', ['init', '-q'], { cwd: project }).status).toBe(0);
    return project;
  }

  it('a team worker start reports no media notice and leaves the job undelivered', async () => {
    const project = makeCheckout();
    const home = join(root, 'home-team-worker');
    mkdirSync(home);
    const stateRoot = await stateRootOf(project, home);
    const job = createJob(stateRoot, { kind: 'video', prompt: 'p', candidates: ['fal'] }, 1_000);
    updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: '/x.mp4', finishedAt: 1_000 });

    expect(sessionStart(project, home, true, { OMC_TEAM_WORKER: '1' })).not.toContain(job.id);
    expect(readJob(stateRoot, job.id)?.delivered).toBe(false);
  });

  it('a notice that does not fit the SessionStart budget is not delivered and its jobs stay undelivered', async () => {
    const project = makeCheckout();
    const home = join(root, 'home-budget');
    mkdirSync(home);
    const stateRoot = await stateRootOf(project, home);
    const job = createJob(stateRoot, { kind: 'video', prompt: 'p', candidates: ['fal'] }, 1_000);
    updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: '/x.mp4', finishedAt: 1_000 });

    expect(sessionStart(project, home, true, { OMC_SESSION_START_CONTEXT_BUDGET: '1' })).not.toContain(job.id);
    expect(readJob(stateRoot, job.id)?.delivered).toBe(false);
  });

  /** A directory under `root` that is not a checkout, so the hook takes the no-workspace path for it. */
  function makeOutside(name: string): string {
    const dir = join(root, name);
    mkdirSync(dir);
    return dir;
  }

  it('a team worker start outside a checkout reports no media notice and leaves the job undelivered', async () => {
    const outside = makeOutside('outside-team-worker');
    const home = join(root, 'home-outside-team-worker');
    mkdirSync(home);
    const stateRoot = await stateRootOf(outside, home);
    const job = createJob(stateRoot, { kind: 'video', prompt: 'p', candidates: ['fal'] }, 1_000);
    updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: '/x.mp4', finishedAt: 1_000 });

    expect(sessionStart(outside, home, true, { OMC_TEAM_WORKER: '1' })).not.toContain(job.id);
    expect(readJob(stateRoot, job.id)?.delivered).toBe(false);
  });

  it('a notice of more than 200 characters outside a checkout does not fit the SessionStart budget and its jobs stay undelivered', async () => {
    const outside = makeOutside('outside-budget');
    const home = join(root, 'home-outside-budget');
    mkdirSync(home);
    const stateRoot = await stateRootOf(outside, home);
    const job = createJob(stateRoot, { kind: 'video', prompt: 'p', candidates: ['fal'] }, 1_000);
    updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: `/x/${'a'.repeat(300)}.mp4`, finishedAt: 1_000 });

    expect(sessionStart(outside, home, true, { OMC_SESSION_START_CONTEXT_BUDGET: '200' })).not.toContain(job.id);
    expect(readJob(stateRoot, job.id)?.delivered).toBe(false);
  });

  it('reads the job from the state root of the tool when HOME is a repository and OMC_STATE_DIR is set', async () => {
    const stateDir = join(root, 'state-dir');
    // A checkout under the working directory, not under tmpdir(): OMC does not anchor state in tmpdir (isSensitiveStateLocation).
    const home = mkdtempSync(join(process.cwd(), 'omc-media-home-'));
    checkouts.push(home);
    expect(spawnSync('git', ['init', '-q'], { cwd: home }).status).toBe(0);
    const project = join(home, 'project');
    mkdirSync(project);
    const stateRoot = await stateRootOf(project, home, { OMC_STATE_DIR: stateDir });
    const job = createJob(stateRoot, { kind: 'video', prompt: 'p', candidates: ['fal'] }, 1_000);
    updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: '/x.mp4', finishedAt: 1_000 });

    expect(sessionStart(project, home, true, { OMC_STATE_DIR: stateDir })).toContain(job.id);
    expect(readJob(stateRoot, job.id)?.delivered).toBe(true);
  });

  it('reports a finished job in a checkout, and marks it delivered only once the notice is in the output', async () => {
    const project = makeCheckout();
    const home = join(root, 'home');
    mkdirSync(home);
    try {
      const stateRoot = await stateRootOf(project, home);
      const job = createJob(stateRoot, { kind: 'video', prompt: 'p', candidates: ['fal'] }, 1_000);
      updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: '/x.mp4', finishedAt: 1_000 });

      expect(sessionStart(project, home, false)).not.toContain(job.id);
      expect(readJob(stateRoot, job.id)?.delivered).toBe(false);

      expect(sessionStart(project, home, true)).toContain(job.id);
      expect(readJob(stateRoot, job.id)?.delivered).toBe(true);

      expect(sessionStart(project, home, true)).not.toContain(job.id);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('reports a finished job when the session starts outside any checkout, from the non-git state root', () => {
    const outside = join(root, 'outside');
    const home = join(root, 'home');
    mkdirSync(outside);
    mkdirSync(home);
    const stateRoot = join(home, '.omc');
    const job = createJob(stateRoot, { kind: 'music', prompt: 'p', candidates: ['fal'] }, 1_000);
    updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: '/x.mp3', finishedAt: 1_000 });

    expect(sessionStart(outside, home, false)).not.toContain(job.id);
    expect(readJob(stateRoot, job.id)?.delivered).toBe(false);

    expect(sessionStart(outside, home, true)).toContain(job.id);
    expect(readJob(stateRoot, job.id)?.delivered).toBe(true);

    expect(sessionStart(outside, home, true)).not.toContain(job.id);
  });

  it('keeps the notice in the output and leaves the job undelivered when the delivery mark cannot be written', async () => {
    const project = makeCheckout();
    const home = join(root, 'home');
    mkdirSync(home);
    try {
      const stateRoot = await stateRootOf(project, home);
      const job = createJob(stateRoot, { kind: 'video', prompt: 'p', candidates: ['fal'] }, 1_000);
      updateJob(stateRoot, job.id, { status: 'succeeded', outputPath: '/x.mp4', finishedAt: 1_000 });
      const jobsDir = jobsDirOf(stateRoot);
      chmodSync(jobsDir, 0o500);
      try {
        // The mode bits stop the write the mark needs. A root user ignores them, and the test then stops here.
        expect(() => writeFileSync(join(jobsDir, 'probe.tmp'), '')).toThrow();

        expect(sessionStart(project, home, true)).toContain(job.id);
        expect(readJob(stateRoot, job.id)?.delivered).toBe(false);
      } finally {
        chmodSync(jobsDir, 0o700);
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('media worker script location (tool.ts)', () => {
  it('finds scripts/media-worker.mjs from the source tree and from the bundled bridge/ script', () => {
    expect(mediaWorkerScriptPath(fileURLToPath(new URL('..', import.meta.url)))).toBe(WORKER);

    // The bundle layout: <root>/bridge/mcp-server.cjs next to <root>/scripts/media-worker.mjs.
    const bundle = mkdtempSync(join(tmpdir(), 'omc-media-bundle-'));
    try {
      mkdirSync(join(bundle, 'bridge'));
      mkdirSync(join(bundle, 'scripts'));
      writeFileSync(join(bundle, 'scripts', 'media-worker.mjs'), '');
      expect(mediaWorkerScriptPath(join(bundle, 'bridge'))).toBe(join(bundle, 'scripts', 'media-worker.mjs'));
    } finally {
      rmSync(bundle, { recursive: true, force: true });
    }
  });
});

describe('media tools: actions (08.4)', { timeout: 20_000 }, () => {
  it('generate answers at once with a queued job, and the same request while it runs answers with the same id', async () => {
    const base = await falQueueServer({ statuses: ['IN_PROGRESS'] });
    useConfig({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t', timeoutMs: 1000 } } } });

    const started = Date.now();
    const first = await videoGenerateTool.handler({ action: 'generate', prompt: 'x' });
    expect(Date.now() - started).toBeLessThan(500);
    const second = await videoGenerateTool.handler({ action: 'generate', prompt: 'x' });

    const job = JSON.parse(textOf(first));
    expect(job).toMatchObject({ status: 'queued' });
    expect(JSON.parse(textOf(second)).job_id).toBe(job.job_id);
    await waitForTerminal(job.job_id);
  });

  it('status of a finished job returns succeeded with its outputPath, and marks the job delivered', async () => {
    const base = await falQueueServer({ statuses: ['COMPLETED'] });
    useConfig({ media: { falBaseUrl: base, models: { video: { fal: 'fal-ai/t' } } } });
    const { job_id } = JSON.parse(textOf(await videoGenerateTool.handler({ action: 'generate', prompt: 'y' })));
    await waitForTerminal(job_id);

    const status = JSON.parse(textOf(await videoGenerateTool.handler({ action: 'status', job_id })));
    expect(status).toMatchObject({ job_id, status: 'succeeded', delivered: true });
    expect(existsSync(status.outputPath)).toBe(true);
    expect(readJob(getOmcRoot(projectRoot), job_id)?.delivered).toBe(true);
  });

  it('status shows the message and cancelError of each attempt, and the oversized output', async () => {
    useConfig({});
    const omc = getOmcRoot(projectRoot);
    const job = createJob(omc, { kind: 'video', prompt: 'big', candidates: ['fal'] }, 1_000);
    updateJob(omc, job.id, {
      status: 'failed',
      error: 'too_large',
      finishedAt: 1_000,
      attempts: [
        {
          provider: 'fal',
          status: 'failed',
          startedAt: 1_000,
          error: 'timeout',
          message: 'The provider did not finish within the timeout.',
          cancelError: 'fal request failed (500)',
        },
      ],
      oversized: { location: 'https://v3.fal.media/out.mp4', limitBytes: 16 * 1024 * 1024 },
    });

    const status = JSON.parse(textOf(await videoGenerateTool.handler({ action: 'status', job_id: job.id })));

    expect(status.attempts).toEqual([
      {
        provider: 'fal',
        status: 'failed',
        error: 'timeout',
        message: 'The provider did not finish within the timeout.',
        cancelError: 'fal request failed (500)',
      },
    ]);
    expect(status.oversized).toEqual({ location: 'https://v3.fal.media/out.mp4', limitBytes: 16 * 1024 * 1024 });
  });

  it('status marks a queued job that no worker has updated within its budget as failed with worker_lost', async () => {
    useConfig({});
    const job = createJob(getOmcRoot(projectRoot), { kind: 'video', prompt: 'stale', candidates: ['fal'] }, 1_000);

    const result = await videoGenerateTool.handler({ action: 'status', job_id: job.id });

    expect(JSON.parse(textOf(result))).toMatchObject({ job_id: job.id, status: 'failed', error: 'worker_lost' });
  });

  it('list returns the jobs of this kind only', async () => {
    useConfig({});
    const omc = getOmcRoot(projectRoot);
    const video = createJob(omc, { kind: 'video', prompt: 'a', candidates: [] });
    const music = createJob(omc, { kind: 'music', prompt: 'b', candidates: [] });

    // The store of a directory that is not a git repo is shared by the whole test run, so other tests' jobs can be listed too.
    const listed = JSON.parse(textOf(await videoGenerateTool.handler({ action: 'list' })));
    const ids = listed.jobs.map((job: { job_id: string }) => job.job_id);
    expect(ids).toContain(video.id);
    expect(ids).not.toContain(music.id);
    expect(listed.jobs.every((job: { kind: string }) => job.kind === 'video')).toBe(true);
  });

  it('generate without a provider answers with an error that names the settings it needs', async () => {
    useConfig({}, undefined);

    const result = await musicGenerateTool.handler({ action: 'generate', prompt: 'x' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/media\.models\.music/);
  });

  it('generate is refused when disableExternalLLM is set, and an unknown job id is an error', async () => {
    useConfig({ media: { models: { video: { fal: 'fal-ai/t' } } } });
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);

    expect((await videoGenerateTool.handler({ action: 'generate', prompt: 'x' })).isError).toBe(true);

    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
    const unknown = await videoGenerateTool.handler({ action: 'status', job_id: '00000000-0000-4000-8000-000000000000' });
    expect(unknown.isError).toBe(true);
  });
});
