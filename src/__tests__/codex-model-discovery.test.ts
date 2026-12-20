import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexModelListed, discoverCodexModels } from '../lib/codex-model-discovery.js';

// Fake `codex app-server`: one JSON object per line on stdin and stdout. It refuses every method before `initialize`.
// STUB_MODE: list (two pages), unauthorized (model/list fails), logged-out (account is null), silent (never answers),
// custom-provider (account is null and requiresOpenaiAuth is false, so no OpenAI login is needed).
const STUB = `#!${process.execPath}
const fs = require('node:fs');
const log = (line) => fs.appendFileSync(process.env.STUB_LOG, line + '\\n');
const mode = process.env.STUB_MODE;
log('pid ' + process.pid);
let initialized = false;
let buffer = '';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const fail = (id, message) => send({ id, error: { code: -32000, message } });
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf('\\n'); end >= 0; end = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    handle(JSON.parse(line));
  }
});
function handle(message) {
  if (message.method === 'initialized') {
    log('initialized');
    return;
  }
  log('method ' + message.method);
  if (message.id === undefined || mode === 'silent') return;
  if (message.method === 'initialize') {
    initialized = true;
    send({ id: message.id, result: { userAgent: 'codex-stub' } });
    return;
  }
  if (!initialized) return fail(message.id, 'Not initialized');
  if (message.method === 'account/read') {
    const custom = mode === 'custom-provider';
    send({ id: message.id, result: { account: mode === 'logged-out' || custom ? null : { type: 'apiKey' }, requiresOpenaiAuth: !custom } });
    return;
  }
  if (message.method === 'model/list') {
    if (mode === 'unauthorized') return fail(message.id, 'unauthorized: sign in required');
    const result = message.params && message.params.cursor
      ? { data: [{ id: 'gpt-5.3-codex', model: 'gpt-5.3-codex' }], nextCursor: null }
      : { data: [{ id: 'gpt-5.5', model: 'gpt-5.5' }], nextCursor: 'page-2' };
    send({ id: message.id, result });
    return;
  }
  fail(message.id, 'unknown method ' + message.method);
}
`;

const isWindows = process.platform === 'win32';

describe.skipIf(isWindows)('codex model discovery', () => {
  let dir: string;
  let bin: string;
  let empty: string;
  let log: string;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-codex-discovery-'));
    bin = join(dir, 'bin');
    empty = join(dir, 'empty');
    log = join(dir, 'stub.log');
    mkdirSync(bin, { recursive: true });
    mkdirSync(empty, { recursive: true });
    writeFileSync(join(bin, 'codex'), STUB, 'utf8');
    chmodSync(join(bin, 'codex'), 0o755);
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('OMC_') || key === 'STUB_MODE') delete process.env[key];
    }
    process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.STUB_LOG = log;
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    rmSync(dir, { recursive: true, force: true });
  });

  it('initializes first, then lists every page of models, and marks the list unverified', async () => {
    process.env.STUB_MODE = 'list';

    const result = await discoverCodexModels();

    expect(result).toEqual({ models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }], entitlement: 'unverified' });
    expect(readFileSync(log, 'utf8')).toContain('initialized');
  });

  it('returns no models with reason unauthorized when model/list is refused', async () => {
    process.env.STUB_MODE = 'unauthorized';

    const result = await discoverCodexModels();

    expect(result).toMatchObject({ models: [], reason: 'unauthorized', entitlement: 'unverified' });
  });

  it('returns no models with reason unauthorized when the account is null', async () => {
    process.env.STUB_MODE = 'logged-out';

    const result = await discoverCodexModels();

    expect(result).toMatchObject({ models: [], reason: 'unauthorized' });
  });

  it('lists the models when the account is null but the provider does not require OpenAI auth', async () => {
    process.env.STUB_MODE = 'custom-provider';

    const result = await discoverCodexModels();

    expect(result).toEqual({ models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }], entitlement: 'unverified' });
  });

  it('stops at the timeout, reports reason timeout, and leaves no app-server process behind', async () => {
    process.env.STUB_MODE = 'silent';
    process.env.OMC_CODEX_DISCOVERY_TIMEOUT_MS = '300';

    const started = Date.now();
    const result = await discoverCodexModels();
    const elapsed = Date.now() - started;

    expect(result).toMatchObject({ models: [], reason: 'timeout' });
    expect(elapsed).toBeLessThan(2000);
    const pid = Number(/^pid (\d+)$/m.exec(readFileSync(log, 'utf8'))?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('reports not_installed with the offline hint when codex is not on PATH', async () => {
    process.env.PATH = empty;

    const result = await discoverCodexModels();

    expect(result).toMatchObject({ models: [{ id: 'gpt-5.3-codex', hint: true }], entitlement: 'unverified', reason: 'not_installed' });
  });

  it('tells whether the configured model is listed, and is unknown when no list came back', async () => {
    process.env.STUB_MODE = 'list';
    const listed = await discoverCodexModels();
    expect(codexModelListed(listed, 'gpt-5.5')).toBe(true);
    expect(codexModelListed(listed, 'gpt-9-missing')).toBe(false);

    process.env.PATH = empty;
    const missing = await discoverCodexModels();
    expect(codexModelListed(missing, 'gpt-5.3-codex')).toBeNull();
  });
});
