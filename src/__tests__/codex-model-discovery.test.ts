import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexModelListed, discoverCodexModels } from '../lib/codex-model-discovery.js';
import { clearResolvedPathCache } from '../team/model-contract.js';

// Fake `codex app-server`: one JSON object per line on stdin and stdout. It refuses every method before `initialize`.
// STUB_MODE: list (two pages), unauthorized (model/list fails), logged-out (account is null), silent (never answers),
// custom-provider (account is null and requiresOpenaiAuth is false, so no OpenAI login is needed),
// rate-limits (primary window at 96%), rate-limits-individual (only individualLimit, 4% remaining), rate-limits-error
// (the question is refused), rate-limits-silent (last page answers after 1500 ms, the rate limit question never does).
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
    const lastPage = Boolean(message.params && message.params.cursor);
    const result = lastPage
      ? { data: [{ id: 'gpt-5.3-codex', model: 'gpt-5.3-codex' }], nextCursor: null }
      : { data: [{ id: 'gpt-5.5', model: 'gpt-5.5' }], nextCursor: 'page-2' };
    const reply = () => send({ id: message.id, result });
    if (lastPage && mode === 'rate-limits-silent') setTimeout(reply, 1500);
    else reply();
    return;
  }
  if (message.method === 'account/rateLimits/read') {
    // Codex 0.153 and older take no params: an object there is refused, so the question must omit them.
    if (message.params !== undefined) return fail(message.id, 'Invalid request: invalid type: map, expected unit');
    if (mode === 'rate-limits-error') return fail(message.id, 'rate limits unavailable');
    if (mode === 'rate-limits-silent') return;
    const windows = {
      'rate-limits': { primary: { usedPercent: 96, windowDurationMins: 300, resetsAt: 1798725900 }, secondary: null },
      'rate-limits-individual': { primary: null, secondary: null, individualLimit: { remainingPercent: 4 } },
    };
    send({ id: message.id, result: { rateLimits: windows[mode] ?? { primary: null, secondary: null } } });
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
    // A Windows lookup that succeeds is cached; clear it so each test resolves codex on its own PATH.
    clearResolvedPathCache();
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-codex-discovery-')));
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

  it('reads the primary usage window when rateLimits is requested', async () => {
    process.env.STUB_MODE = 'rate-limits';

    const result = await discoverCodexModels({ rateLimits: true });

    expect(result.rateLimits).toEqual([{ minutes: 300, usedPercent: 96, resetsAt: 1798725900 }]);
    expect(result.models).toEqual([{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }]);
  });

  it('reads individualLimit as one window when codex reports no primary or secondary window', async () => {
    process.env.STUB_MODE = 'rate-limits-individual';

    const result = await discoverCodexModels({ rateLimits: true });

    expect(result.rateLimits).toEqual([{ minutes: null, usedPercent: 96, resetsAt: null }]);
  });

  it('keeps the model list and sets no reason when the rate limit question is refused', async () => {
    process.env.STUB_MODE = 'rate-limits-error';

    const result = await discoverCodexModels({ rateLimits: true });

    expect(result).toStrictEqual({ models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }], entitlement: 'unverified' });
  });

  it('keeps the model list and sets no reason when the rate limit question gets no answer', async () => {
    process.env.STUB_MODE = 'rate-limits-silent';

    const started = Date.now();
    const result = await discoverCodexModels({ rateLimits: true, timeoutMs: 3000 });
    const elapsed = Date.now() - started;

    expect(result).toStrictEqual({ models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }], entitlement: 'unverified' });
    expect(elapsed).toBeLessThan(4000);
  });

  it('does not ask for usage windows unless rateLimits is requested', async () => {
    process.env.STUB_MODE = 'rate-limits';

    const result = await discoverCodexModels();

    expect(result).toStrictEqual({ models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }], entitlement: 'unverified' });
    const sent = readFileSync(log, 'utf8');
    expect(sent).not.toContain('account/rateLimits/read');
    expect(sent.match(/^method model\/list$/gm)).toHaveLength(2);
  });

  it('passes env to the app-server process', async () => {
    process.env.STUB_MODE = 'list';

    const result = await discoverCodexModels({ env: { ...process.env, STUB_MODE: 'unauthorized' } });

    expect(result).toMatchObject({ models: [], reason: 'unauthorized' });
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

  it('starts a .cmd shim through ComSpec on Windows, and stops its whole tree with taskkill', async () => {
    const cmdArgs = join(dir, 'cmd-args.txt');
    const taskkillArgs = join(dir, 'taskkill-args.txt');
    const taskkillBin = join(dir, 'taskkill-bin');
    const fakeCmd = join(dir, 'fake-cmd');
    mkdirSync(taskkillBin);
    // Stands in for cmd.exe: records its arguments, then runs the stub the way the shim would.
    writeFileSync(fakeCmd, `#!/bin/sh\nprintf '%s\\n' "$@" > "${cmdArgs}"\nexec "${join(bin, 'codex')}"\n`, { mode: 0o755 });
    // Stands in for taskkill: records its arguments, then kills the pid it is given.
    writeFileSync(join(taskkillBin, 'taskkill'), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${taskkillArgs}"\nkill -KILL "$2"\n`, { mode: 0o755 });
    process.env.PATH = `${taskkillBin}${delimiter}${process.env.PATH ?? ''}`;
    process.env.ComSpec = fakeCmd;
    process.env.STUB_MODE = 'list';

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let result: Awaited<ReturnType<typeof discoverCodexModels>>;
    try {
      result = await discoverCodexModels({ binary: 'C:\\omc\\codex.cmd' });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(result).toEqual({ models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }], entitlement: 'unverified' });
    expect(readFileSync(cmdArgs, 'utf8').split('\n')).toEqual(['/d', '/s', '/c', '""C:\\omc\\codex.cmd" "app-server""', '']);
    // The fake taskkill writes its arguments after stop() has resolved, so wait for them.
    await vi.waitFor(() => expect(readFileSync(taskkillArgs, 'utf8')).toMatch(/\/T\n\/F\n/));
  });

  it('finds codex.cmd through where on Windows when no binary is given', async () => {
    const whereBin = join(dir, 'where-bin');
    const cmdArgs = join(dir, 'cmd-args.txt');
    const fakeCmd = join(dir, 'fake-cmd');
    mkdirSync(whereBin);
    // Stands in for where.exe: reports the npm shim outside /tmp, so the location check trusts it.
    writeFileSync(join(whereBin, 'where'), "#!/bin/sh\nprintf '%s\\n' 'C:\\omc\\bin\\codex.cmd'\n", { mode: 0o755 });
    // Stands in for cmd.exe: records its arguments, then runs the stub the way the shim would.
    writeFileSync(fakeCmd, `#!/bin/sh\nprintf '%s\\n' "$@" > "${cmdArgs}"\nexec "${join(bin, 'codex')}"\n`, { mode: 0o755 });
    process.env.PATH = `${whereBin}${delimiter}${process.env.PATH ?? ''}`;
    process.env.ComSpec = fakeCmd;
    process.env.STUB_MODE = 'list';

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let result: Awaited<ReturnType<typeof discoverCodexModels>>;
    try {
      result = await discoverCodexModels();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(result).toEqual({ models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }], entitlement: 'unverified' });
    expect(readFileSync(cmdArgs, 'utf8').split('\n')).toEqual(['/d', '/s', '/c', '""C:\\omc\\bin\\codex.cmd" "app-server""', '']);
  });

  it('reports not_installed with the offline hint on Windows when where finds no codex', async () => {
    const whereBin = join(dir, 'where-bin');
    mkdirSync(whereBin);
    // Stands in for where.exe when codex is not on PATH: it finds nothing and exits 1.
    writeFileSync(join(whereBin, 'where'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    process.env.PATH = `${whereBin}${delimiter}${empty}`;

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let result: Awaited<ReturnType<typeof discoverCodexModels>>;
    try {
      result = await discoverCodexModels();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(result).toMatchObject({
      models: [{ id: 'gpt-5.3-codex', hint: true }],
      entitlement: 'unverified',
      reason: 'not_installed',
      message: 'codex CLI not found on PATH',
    });
  });

  it('resolves with reason error, and never rejects, when spawn throws synchronously', async () => {
    // A NUL byte in the file name makes spawn throw before it starts a process.
    const result = await discoverCodexModels({ binary: 'codex\0bad' });

    expect(result).toMatchObject({ models: [], entitlement: 'unverified', reason: 'error' });
  });

  it('reaches the codex list through the CLI: models discover always, config --validate only with OMC_CODEX_DISCOVERY=1', async () => {
    process.env.OMC_CLI_SKIP_PARSE = '1';
    process.env.STUB_MODE = 'list';
    const logs: string[] = [];
    const printed = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    try {
      const { buildProgram } = await import('../cli/index.js');
      const run = (...args: string[]) => buildProgram().parseAsync(['node', 'omc', ...args], { from: 'node' });

      await run('models', 'discover', 'codex', '--json');
      expect(JSON.parse(logs[logs.length - 1])).toMatchObject({
        provider: 'codex',
        entitlement: 'unverified',
        models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }],
      });
      expect(process.exitCode).toBe(0);

      rmSync(log, { force: true });
      logs.length = 0;
      await run('config', '--validate');
      expect(existsSync(log)).toBe(false);
      expect(logs.join('\n')).not.toContain('codex model');

      process.env.OMC_CODEX_DISCOVERY = '1';
      logs.length = 0;
      await run('config', '--validate');
      expect(readFileSync(log, 'utf8')).toContain('method model/list');
      expect(logs.join('\n')).not.toContain('codex model');

      process.env.STUB_MODE = 'unauthorized';
      logs.length = 0;
      await run('config', '--validate');
      expect(logs.join('\n')).toContain('codex model list unavailable (unauthorized)');
    } finally {
      printed.mockRestore();
      process.exitCode = undefined;
    }
  });
});
