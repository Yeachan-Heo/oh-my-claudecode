import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AppServerClient, TimeoutError, withCodexAppServer } from '../team/codex-app-server.js';

// Fake `codex app-server`: one JSON object per line on stdin and stdout. It logs each received message and its pid to
// STUB_LOG, and appends each signal it receives to STUB_SIGNALS before it exits.
// STUB_MODE: answer (replies to initialize and to every request) or silent (never replies, and ignores the end of stdin).
const STUB = `#!${process.execPath}
const fs = require('node:fs');
const env = process.env;
const note = (file, line) => fs.appendFileSync(file, line + '\\n');
note(env.STUB_LOG, 'pid ' + process.pid);
process.on('SIGTERM', () => {
  note(env.STUB_SIGNALS, 'SIGTERM');
  process.exit(0);
});
if (env.STUB_MODE === 'silent') {
  // Keeps the process alive after stdin ends.
  setInterval(() => {}, 1000);
  // Orphan guard: a failing test must not leave this process running for good.
  setTimeout(() => process.exit(0), 20000);
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf('\\n'); end >= 0; end = buffer.indexOf('\\n')) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    note(env.STUB_LOG, 'received ' + message.method);
    if (message.id === undefined || env.STUB_MODE === 'silent') continue;
    const result = message.method === 'initialize' ? {} : { data: [{ id: 'gpt-5.5', model: 'gpt-5.5' }], nextCursor: null };
    process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
  }
});
`;

const isWindows = process.platform === 'win32';

// The exit listeners are stored unwrapped, so `once` entries come back as the functions themselves.
function exitHooks(): Array<() => void> {
  return process.listeners('exit') as Array<() => void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(isWindows)('codex app-server client', () => {
  let dir: string;
  let bin: string;
  let log: string;
  let signals: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-codex-app-server-'));
    bin = join(dir, 'codex');
    log = join(dir, 'stub.log');
    signals = join(dir, 'signals.txt');
    writeFileSync(bin, STUB, 'utf8');
    chmodSync(bin, 0o755);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // The fake program gets its mode and its files through the env option, which is what the spawn must honor.
  const stubEnv = (mode: 'answer' | 'silent'): NodeJS.ProcessEnv => ({
    ...process.env,
    STUB_MODE: mode,
    STUB_LOG: log,
    STUB_SIGNALS: signals,
  });
  const readSignals = (): string => (existsSync(signals) ? readFileSync(signals, 'utf8') : '');
  const pidOf = (): number => Number(/^pid (\d+)$/m.exec(readFileSync(log, 'utf8'))?.[1]);
  const listAll = (client: AppServerClient): Promise<unknown> => client.request('model/list', {});

  it('rejects at the timeout, and sends SIGTERM only after exitGraceMs when the app-server ignores the end of stdin', async () => {
    const started = Date.now();
    await expect(
      withCodexAppServer({ binary: bin, env: stubEnv('silent'), timeoutMs: 200, exitGraceMs: 1500 }, listAll),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(Date.now() - started).toBeLessThan(1000);

    await sleep(700);
    expect(readSignals()).toBe('');

    await vi.waitFor(() => expect(readSignals()).toBe('SIGTERM\n'), { timeout: 5000 });
    const pid = pidOf();
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
  });

  it('returns at once with exitGraceMs, adds one exit hook, and removes it when the app-server exits', async () => {
    const before = exitHooks();
    await expect(
      withCodexAppServer({ binary: bin, env: stubEnv('silent'), timeoutMs: 200, exitGraceMs: 30000 }, listAll),
    ).rejects.toBeInstanceOf(TimeoutError);

    const added = exitHooks().filter((hook) => !before.includes(hook));
    expect(added).toHaveLength(1);
    expect(readSignals()).toBe('');

    // Calling the hook as omc exits sends SIGTERM to the app-server that is still running. The fake registers its SIGTERM
    // handler after it logs its pid, so wait for `initialize`, which it logs only after that handler is registered.
    await vi.waitFor(() => expect(readFileSync(log, 'utf8')).toContain('received initialize'), { timeout: 5000 });
    added[0]!();

    await vi.waitFor(() => expect(readSignals()).toBe('SIGTERM\n'), { timeout: 5000 });
    await vi.waitFor(() => expect(exitHooks()).toHaveLength(before.length), { timeout: 5000 });
  });

  it('sends initialize and initialized before run, and stops the app-server after run', async () => {
    const result = await withCodexAppServer({ binary: bin, env: stubEnv('answer'), timeoutMs: 5000 }, listAll);

    expect(result).toEqual({ data: [{ id: 'gpt-5.5', model: 'gpt-5.5' }], nextCursor: null });
    expect(readFileSync(log, 'utf8').split('\n').filter((line) => line.startsWith('received'))).toEqual([
      'received initialize',
      'received initialized',
      'received model/list',
    ]);
    const pid = pidOf();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
  });

  it('starts a .cmd shim through ComSpec with its path, when the path holds a non-ASCII letter', async () => {
    const shimDir = join(dir, 'Ścieżka');
    mkdirSync(shimDir);
    const shim = join(shimDir, 'codex.cmd');
    writeFileSync(shim, '@echo off\r\ncodex.exe %*\r\n', 'utf8');
    const argsFile = join(dir, 'comspec-args.json');
    // Stands in for cmd.exe: it records the arguments the shim line is started with, then exits.
    const comspec = join(dir, 'comspec');
    writeFileSync(
      comspec,
      `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`,
      'utf8',
    );
    chmodSync(comspec, 0o755);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const comspecBefore = process.env.ComSpec;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.ComSpec = comspec;
    try {
      await expect(withCodexAppServer({ binary: shim, env: stubEnv('answer'), timeoutMs: 5000 }, listAll)).rejects.toThrow();
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
      if (comspecBefore === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = comspecBefore;
    }

    const args = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(args[3]).toContain(shim);
    expect(args[3]).toContain('app-server');
  });

  it('adds no exit hook when the app-server never started', async () => {
    const before = exitHooks();

    await expect(
      withCodexAppServer({ binary: join(dir, 'missing'), env: stubEnv('answer'), timeoutMs: 5000, exitGraceMs: 30000 }, listAll),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    expect(exitHooks()).toHaveLength(before.length);
  });
});
