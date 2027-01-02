/**
 * `omc infer`: one-shot inference from the terminal, one JSON envelope per call. The provider CLIs are fake scripts on
 * PATH, the media provider is a fake command, the embedding endpoint is a local HTTP server. No test reaches an
 * external service.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { createJob, updateJob } from '../../../../scripts/lib/media-jobs.mjs';
import { registerInferCommand } from '../infer.js';

vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

const FAKE_CLI = [
  '#!/bin/sh',
  'printf "%s\\n" "$@" > "$ARGV_FILE"',
  'prompt=$(cat)',
  'if [ -n "$FAKE_SLEEP" ]; then sleep "$FAKE_SLEEP"; fi',
  'printf "stub:%s" "$prompt"',
  '',
].join('\n');

const FAKE_MEDIA = [
  '#!/bin/sh',
  'cat > "$OUT_DIR/request.json"',
  'printf x > "$OUT_DIR/clip.mp4"',
  'printf \'{"path":"%s"}\' "$OUT_DIR/clip.mp4"',
  '',
].join('\n');

/** A command provider whose output is 2 MiB: over the 1 MiB limit set by the test. */
const FAKE_MEDIA_BIG = [
  '#!/bin/sh',
  'cat > "$OUT_DIR/request.json"',
  'head -c 2097152 /dev/zero > "$OUT_DIR/clip.mp4"',
  'printf \'{"path":"%s"}\' "$OUT_DIR/clip.mp4"',
  '',
].join('\n');

const SAVED_ENV = [
  'PATH',
  'OMC_INFER',
  'OMC_SECURITY',
  'CLAUDE_CONFIG_DIR',
  'ARGV_FILE',
  'FAKE_SLEEP',
  'OUT_DIR',
  'OMC_TTS_CHAIN',
  'OMC_TTS_API_KEY',
  'OPENAI_API_KEY',
  'XAI_API_KEY',
  'LETTA_BASE_URL',
  'LETTA_API_KEY',
  'OMC_IMAGE_PROVIDER',
  'OMC_SEMANTIC_PROVIDER',
  'OMC_SEMANTIC_MODEL',
  'OMC_SEMANTIC_BASE_URL',
  'FAL_KEY',
] as const;

let root = '';
let projectRoot = '';
let binDir = '';
let configDir = '';
let savedEnv: Record<string, string | undefined> = {};
let stdinDescriptor: PropertyDescriptor | undefined;
const servers: Server[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-infer-'));
  projectRoot = join(root, 'project');
  binDir = join(root, 'bin');
  configDir = join(root, 'claude');
  for (const dir of [projectRoot, binDir, configDir]) mkdirSync(dir, { recursive: true });
  for (const name of ['codex', 'claude']) {
    writeFileSync(join(binDir, name), FAKE_CLI);
    chmodSync(join(binDir, name), 0o755);
  }
  savedEnv = Object.fromEntries(SAVED_ENV.map((key) => [key, process.env[key]]));
  for (const key of SAVED_ENV) delete process.env[key];
  process.env.PATH = `${binDir}:${savedEnv.PATH ?? ''}`;
  process.env.OMC_INFER = '1';
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.ARGV_FILE = join(root, 'argv.txt');
  process.env.OUT_DIR = root;
  stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
  process.exitCode = undefined;
  clearSecurityConfigCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  for (const key of SAVED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (stdinDescriptor) Object.defineProperty(process, 'stdin', stdinDescriptor);
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  clearSecurityConfigCache();
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function runInfer(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerInferCommand(program);
  await program.parseAsync(['node', 'omc', 'infer', ...args]);
}

/** The envelope printed by the last call with --json. */
function envelope(): any {
  return JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
}

/** The arguments the fake provider CLI received, one per line in the file it writes. */
function readArgv(): string[] {
  return readFileSync(process.env.ARGV_FILE as string, 'utf8').replace(/\n$/, '').split('\n');
}

function stubStdin(text: string): void {
  Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from(text, 'utf8')]), configurable: true });
}

function writeConfig(config: unknown): void {
  writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify(config));
}

function startEmbeddingServer(): Promise<number> {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ embeddings: [[0.5, 0.25, 0.125]] }));
    });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

describe('omc infer', () => {
  it('is off unless OMC_INFER is 1', async () => {
    delete process.env.OMC_INFER;

    await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--json']);

    expect(process.exitCode).toBe(2);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'disabled' } });
  });

  it('model run sends the prompt to codex read-only, without the sandbox bypass', async () => {
    await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--json']);

    expect(process.exitCode).toBeUndefined();
    expect(envelope()).toMatchObject({
      ok: true,
      capability: 'model.run',
      transport: 'local',
      provider: 'codex',
      outputs: [{ type: 'text', text: 'stub:hi' }],
    });
    expect(envelope().attempts).toHaveLength(1);
    expect(readArgv()).toContain('read-only');
    expect(readArgv()).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('model run with claude passes an empty tool list, no MCP servers and no settings or session history', async () => {
    await runInfer(['model', 'run', '--provider', 'claude', '--prompt', 'hi', '--json']);

    const argv = readArgv();
    const tools = argv.indexOf('--tools');
    expect(tools).toBeGreaterThan(-1);
    expect(argv[tools + 1]).toBe('');
    expect(argv).toContain('--strict-mcp-config');
    const settings = argv.indexOf('--setting-sources');
    expect(settings).toBeGreaterThan(-1);
    expect(argv[settings + 1]).toBe('');
    expect(argv).toContain('--no-session-persistence');
    expect(argv).toContain('--disable-slash-commands');
  });

  it('model run takes the model from provider/model', async () => {
    await runInfer(['model', 'run', '--model', 'codex/gpt-test', '--prompt', 'hi', '--json']);

    expect(envelope()).toMatchObject({ ok: true, provider: 'codex', model: 'gpt-test' });
    const argv = readArgv();
    expect(argv[argv.indexOf('-m') + 1]).toBe('gpt-test');
  });

  it('model run refuses a prompt over 1 MiB read from stdin, and accepts exactly 1 MiB', async () => {
    stubStdin('a'.repeat(1_048_577));
    await runInfer(['model', 'run', '--provider', 'codex', '--prompt-stdin', '--json']);

    expect(process.exitCode).toBe(2);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'prompt_too_large' } });

    process.exitCode = undefined;
    stubStdin('a'.repeat(1_048_576));
    await runInfer(['model', 'run', '--provider', 'codex', '--prompt-stdin', '--json']);

    expect(process.exitCode).toBeUndefined();
    expect(envelope().ok).toBe(true);
  });

  it('model run with --output writes the text in one step and leaves no temporary file', async () => {
    const output = join(root, 'out.txt');

    await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--output', output, '--json']);

    expect(readFileSync(output, 'utf8')).toBe('stub:hi\n');
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('model run exits 130 and writes no output when interrupted', async () => {
    process.env.FAKE_SLEEP = '5';
    const output = join(root, 'interrupted.txt');

    const call = runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--output', output, '--json']);
    await new Promise((resolve) => setTimeout(resolve, 300));
    process.emit('SIGINT');
    await call;

    expect(process.exitCode).toBe(130);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'interrupted' } });
    expect(existsSync(output)).toBe(false);
  });

  it('model run refuses an external provider under the strict security policy before it starts', async () => {
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();

    await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--json']);

    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'external_llm_disabled' } });
    expect(existsSync(process.env.ARGV_FILE as string)).toBe(false);
  });

  it('model run refuses an external provider when the checkout root sets disableExternalLLM, run from a subdirectory', async () => {
    const checkout = join(realpathSync.native(root), 'checkout');
    const subdir = join(checkout, 'packages', 'app');
    mkdirSync(join(checkout, '.claude'), { recursive: true });
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(checkout, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    execFileSync('git', ['init', '-q'], { cwd: checkout });
    const previousCwd = process.cwd();
    vi.stubEnv('XDG_CONFIG_HOME', root);
    process.chdir(subdir);
    clearSecurityConfigCache();
    try {
      await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--json']);
    } finally {
      process.chdir(previousCwd);
      vi.unstubAllEnvs();
      clearSecurityConfigCache();
    }

    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'external_llm_disabled' } });
    expect(existsSync(process.env.ARGV_FILE as string)).toBe(false);
  });

  it('video generate refuses to start when the checkout root sets disableExternalLLM, run from a subdirectory', async () => {
    const checkout = join(realpathSync.native(root), 'checkout');
    const subdir = join(checkout, 'packages', 'app');
    mkdirSync(join(checkout, '.claude'), { recursive: true });
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(checkout, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    execFileSync('git', ['init', '-q'], { cwd: checkout });
    const script = join(root, 'media.sh');
    writeFileSync(script, FAKE_MEDIA);
    chmodSync(script, 0o755);
    writeConfig({ media: { models: { video: { command: [script] } } } });
    const previousCwd = process.cwd();
    vi.stubEnv('XDG_CONFIG_HOME', root);
    process.chdir(subdir);
    clearSecurityConfigCache();
    try {
      await runInfer(['video', 'generate', '--prompt', 'clip', '--json']);
    } finally {
      process.chdir(previousCwd);
      vi.unstubAllEnvs();
      clearSecurityConfigCache();
    }

    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'external_llm_disabled' } });
    expect(existsSync(join(root, 'request.json'))).toBe(false);
  });

  it('model providers reports which provider CLIs are on PATH; model list keeps only those', async () => {
    await runInfer(['model', 'providers', '--json']);
    const providers = envelope().outputs[0].value as Array<{ name: string; onPath: boolean }>;
    expect(providers.find((entry) => entry.name === 'codex')?.onPath).toBe(true);
    expect(providers.find((entry) => entry.name === 'gemini')?.onPath).toBe(false);

    await runInfer(['model', 'list', '--json']);
    const listed = envelope().outputs[0].value.map((entry: { name: string }) => entry.name);
    expect(listed).toEqual(['claude', 'codex']);
  });

  it('list reports every capability unavailable without its settings', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';

    await runInfer(['list', '--json']);

    const value = envelope().outputs[0].value;
    expect(value.model.available).toBe(true);
    expect(value.video.available).toBe(false);
    expect(value.music.available).toBe(false);
    expect(value.image.available).toBe(false);
    expect(value.tts.available).toBe(false);
    expect(value.embedding.available).toBe(false);
  });

  it('tts convert exits 2 with unavailable when no speech provider is configured', async () => {
    process.env.OMC_TTS_CHAIN = 'openai,xai';

    await runInfer(['tts', 'convert', '--prompt', 'hi', '--output', 'out.mp3', '--json']);

    expect(process.exitCode).toBe(2);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });

  it('tts providers lists only the cloud providers of the chain', async () => {
    await runInfer(['tts', 'providers', '--json']);

    const providers = envelope().outputs[0].value as Array<{ name: string }>;
    expect(providers.map((entry) => entry.name)).toEqual(['openai', 'xai', 'letta']);
  });

  it('tts providers marks letta ready only with LETTA_BASE_URL and LETTA_API_KEY', async () => {
    process.env.OMC_TTS_CHAIN = 'letta';
    delete process.env.XAI_API_KEY;
    process.env.LETTA_BASE_URL = 'https://letta.test';
    process.env.LETTA_API_KEY = 'letta-test-key';

    await runInfer(['tts', 'providers', '--json']);

    expect(envelope().outputs[0].value).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'letta', ready: true })]));
  });

  it('tts convert exits 2 with unavailable for letta without its settings', async () => {
    process.env.OMC_TTS_CHAIN = 'letta';
    delete process.env.XAI_API_KEY;
    delete process.env.LETTA_BASE_URL;
    delete process.env.LETTA_API_KEY;

    await runInfer(['tts', 'convert', '--prompt', 'hi', '--output', 'out.mp3', '--json']);

    expect(process.exitCode).toBe(2);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'unavailable', message: expect.stringContaining('LETTA_API_KEY') } });
  });

  it('refuses the local speech provider by name and lists the supported ones', async () => {
    process.env.OMC_TTS_CHAIN = 'local';

    for (const args of [['tts', 'convert', '--prompt', 'hi', '--output', 'out.mp3'], ['tts', 'providers']]) {
      await runInfer([...args, '--json']);

      expect(process.exitCode).toBe(1);
      expect(envelope()).toMatchObject({
        ok: false,
        error: { code: 'failed', message: 'OMC_TTS_CHAIN "local" is not supported: use one or more of openai, xai, letta' },
      });
    }
  });

  it('has no tts voices command', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(runInfer(['tts', 'voices', '--json'])).rejects.toMatchObject({ code: 'commander.unknownCommand' });
  });

  it('model run fails with output_too_large above 10 MiB and returns no cut answer', async () => {
    writeFileSync(join(binDir, 'codex'), '#!/bin/sh\ncat > /dev/null\nhead -c 11534336 /dev/zero | tr "\\0" a\n');
    chmodSync(join(binDir, 'codex'), 0o755);

    await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--json']);

    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'output_too_large' } });
  });

  it('image generate exits 2 with unavailable without an image provider', async () => {
    await runInfer(['image', 'generate', '--prompt', 'cat', '--json']);

    expect(process.exitCode).toBe(2);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });

  it('video generate runs the command provider, waits for the file, and passes the duration', async () => {
    const script = join(root, 'media.sh');
    writeFileSync(script, FAKE_MEDIA);
    chmodSync(script, 0o755);
    writeConfig({ media: { models: { video: { command: [script] } } } });

    await runInfer(['video', 'generate', '--prompt', 'clip', '--duration', '5', '--json']);

    expect(process.exitCode).toBeUndefined();
    const result = envelope().outputs[0].value;
    expect(result.status).toBe('succeeded');
    expect(result.provider).toBe('command');
    expect(existsSync(result.outputPath)).toBe(true);
    const request = JSON.parse(readFileSync(join(root, 'request.json'), 'utf8'));
    expect(request).toMatchObject({ kind: 'video', prompt: 'clip', options: { duration: 5 } });
  });

  it('video status reads a finished job by its job_id', async () => {
    const script = join(root, 'media.sh');
    writeFileSync(script, FAKE_MEDIA);
    chmodSync(script, 0o755);
    writeConfig({ media: { models: { video: { command: [script] } } } });
    await runInfer(['video', 'generate', '--prompt', 'clip', '--json']);
    const jobId = envelope().outputs[0].value.job_id;

    await runInfer(['video', 'status', '--job-id', jobId, '--json']);

    expect(envelope().outputs[0].value).toMatchObject({ job_id: jobId, status: 'succeeded' });
  });

  it('video providers reports the command provider as available and fal as unavailable without a key', async () => {
    writeConfig({ media: { models: { video: { command: ['/unused'] } } } });

    await runInfer(['video', 'providers', '--json']);

    const providers = envelope().outputs[0].value as Array<{ name: string; available: boolean }>;
    expect(providers.find((entry) => entry.name === 'command')?.available).toBe(true);
    expect(providers.find((entry) => entry.name === 'fal')?.available).toBe(false);
  });

  it('embedding create returns the vector from the configured local endpoint', async () => {
    const port = await startEmbeddingServer();
    process.env.OMC_SEMANTIC_PROVIDER = 'ollama';
    process.env.OMC_SEMANTIC_MODEL = 'test-embed';
    process.env.OMC_SEMANTIC_BASE_URL = `http://127.0.0.1:${port}`;

    await runInfer(['embedding', 'create', '--prompt', 'hello', '--json']);

    expect(process.exitCode).toBeUndefined();
    expect(envelope().outputs[0].value).toEqual({ dimensions: 3, vector: [0.5, 0.25, 0.125] });
  });

  it('tts convert is refused under the strict security policy before it starts', async () => {
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();

    await runInfer(['tts', 'convert', '--prompt', 'hi', '--output', 'out.mp3', '--json']);

    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'external_llm_disabled' } });
  });

  it('video status marks a queued job without a live worker as failed with worker_lost', async () => {
    writeConfig({});
    const job = createJob(getOmcRoot(projectRoot), { kind: 'video', prompt: 'stale', candidates: ['fal'] }, 1_000);

    await runInfer(['video', 'status', '--job-id', job.id, '--json']);

    expect(envelope().outputs[0].value).toMatchObject({ status: 'failed', error: 'worker_lost' });
  });

  it('video generate fails with too_large when the output is over the limit, and names the paid output and the limit', async () => {
    const script = join(root, 'media-big.sh');
    writeFileSync(script, FAKE_MEDIA_BIG);
    chmodSync(script, 0o755);
    writeConfig({ media: { maxMb: 1, models: { video: { command: [script] } } } });

    await runInfer(['video', 'generate', '--prompt', 'clip', '--json']);

    expect(envelope()).toMatchObject({ ok: false, error: { code: 'failed' } });
    expect(envelope().error.message).toContain(`the paid output at ${join(root, 'clip.mp4')} is over the 1048576-byte limit`);
  });

  it('video status shows a too_large job with the location of its paid output and the limit', async () => {
    writeConfig({});
    const omcRoot = getOmcRoot(projectRoot);
    const job = createJob(omcRoot, { kind: 'video', prompt: 'big', candidates: ['fal'] }, 1_000);
    updateJob(omcRoot, job.id, {
      status: 'failed',
      error: 'too_large',
      finishedAt: 1_000,
      oversized: { location: 'https://v3.fal.media/out.mp4', limitBytes: 1048576 },
    });

    await runInfer(['video', 'status', '--job-id', job.id, '--json']);

    expect(envelope().outputs[0].value).toMatchObject({
      status: 'failed',
      error: 'too_large',
      oversized: { location: 'https://v3.fal.media/out.mp4', limitBytes: 1048576 },
    });
  });

  it('embedding create refuses a remote endpoint under the strict security policy', async () => {
    process.env.OMC_SECURITY = 'strict';
    process.env.OMC_SEMANTIC_PROVIDER = 'openai-compatible';
    process.env.OMC_SEMANTIC_MODEL = 'test-embed';
    process.env.OMC_SEMANTIC_BASE_URL = 'https://embeddings.example.invalid/v1';
    clearSecurityConfigCache();

    await runInfer(['embedding', 'create', '--prompt', 'hello', '--json']);

    expect(process.exitCode).toBe(1);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'external_llm_disabled' } });
  });
});
