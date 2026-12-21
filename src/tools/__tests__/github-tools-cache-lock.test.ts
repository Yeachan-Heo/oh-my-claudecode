/**
 * github_view cache freshness, lock/order persistence and output-budget regressions.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AtomicWriteHooks, AtomicWriteOperations } from '../../lib/atomic-write.js';
import {
  FAKE_GH,
  IS_WINDOWS,
  savedEnv,
  T0,
  type GithubTool,
  type ToolResult,
} from './github-tools-fixture.js';

const SAVED_CWD = process.cwd();

let root: string;
let logPath: string;
let cacheDir: string;
let tool: GithubTool;

const calls = (): string[][] =>
  existsSync(logPath)
    ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
    : [];
const callsOf = (command: string): string[][] => calls().filter((args) => args[0] === command);
const textOf = (result: ToolResult): string => result.content[0].text;
const firstLine = (result: ToolResult): string => textOf(result).split('\n')[0];
const cachedFiles = (): string[] => (existsSync(cacheDir) ? readdirSync(cacheDir) : []);

async function loadTool(): Promise<GithubTool> {
  vi.resetModules();
  const { buildOptInTools } = await import('../opt-in-tools.js');
  const found = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view');
  if (!found) throw new Error('github_view is not registered with OMC_ENABLE_TOOLS=github');
  return found as unknown as GithubTool;
}

describe.skipIf(IS_WINDOWS)('github_view cache lock, ordering and output handling', () => {
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'omc-github-host-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
    logPath = join(root, 'gh-calls.log');
    cacheDir = join(root, 'plugin-data', 'github-cache');
    const ghConfig = join(root, 'gh-config');
    mkdirSync(ghConfig);
    writeFileSync(join(ghConfig, 'hosts.yml'), 'github.com:\n  user: tester\n');
    const work = join(root, 'work');
    mkdirSync(work);
    writeFileSync(join(work, 'repo.txt'), 'a/b\n');
    process.chdir(work);

    process.env.PATH = `${bin}${delimiter}${savedEnv.get('PATH') ?? ''}`;
    process.env.FAKE_GH_LOG = logPath;
    process.env.CLAUDE_PLUGIN_DATA = join(root, 'plugin-data');
    process.env.GH_CONFIG_DIR = ghConfig;
    process.env.GH_TOKEN = 'token-one';
    for (const name of [
      'XDG_CONFIG_HOME',
      'GH_HOST',
      'GITHUB_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
      'OMC_GITHUB_CACHE_SOFT_TTL_SEC',
      'OMC_GITHUB_CACHE_HARD_TTL_SEC',
      'OMC_HOME',
      'AppData',
      'APPDATA',
      'FAKE_GH_FAIL',
      'FAKE_GH_STDERR_BYTES',
      'FAKE_GH_BODY_BYTES',
      'FAKE_GH_TOKEN',
      'FAKE_GH_GHE_TOKEN',
      'FAKE_GH_AUTH_FAIL',
      'FAKE_GH_ISSUE_BODY',
      'FAKE_GH_ISSUE_DELAY_MS',
      'FAKE_GH_REPO_HOST',
      'FAKE_GH_COMMENT_BODY',
      'FAKE_GH_HANG',
      'FAKE_GH_PID_FILE',
      'FAKE_GH_HANG_CHILD_PID_FILE',
      'FAKE_GH_TOKEN_FILE',
      'FAKE_GH_REPORT_TOKEN',
      'FAKE_GH_REPO_BROKEN',
      'FAKE_GH_API_BROKEN',
      'CLICOLOR_FORCE',
      'GH_FORCE_TTY',
      'NO_COLOR',
      'CLICOLOR',
    ]) {
      delete process.env[name];
    }

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    tool = await loadTool();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.chdir(SAVED_CWD);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('recomputes freshness after a due sweep waits on another expired view lock', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const unrelated = `${'b'.repeat(64)}.json`;
    writeFileSync(join(cacheDir, unrelated), JSON.stringify({ fetchedAt: T0 - 5_000, text: 'expired' }));
    writeFileSync(join(cacheDir, `${unrelated}.lock`), 'held-writer', { mode: 0o600 });
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '1';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
    const { buildOptInTools } = await import('../opt-in-tools.js');
    const freshTool = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
    vi.setSystemTime(T0 + 100);
    const advance = setTimeout(() => vi.setSystemTime(T0 + 2_200), 250);
    const started = performance.now();
    const result = await freshTool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    clearTimeout(advance);
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Fetched live');
    expect(elapsed).toBeGreaterThan(1_500);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not remove a stored view: timed out waiting for the view cache lock'),
    );
  });

  it('writes the complete lock token when the first write is short', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    const shortBytes = String(process.pid).length + 1;
    let shortWrites = 0;
    vi.doMock('fs', () => ({
      ...actualFs,
      writeSync: (fd: number, buffer: Buffer | string, offset?: number, length?: number, position?: number): number => {
        if (shortWrites === 0) {
          shortWrites += 1;
          const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
          const start = offset ?? 0;
          return (actualFs.writeSync as (...args: unknown[]) => number)(
            fd,
            data,
            start,
            Math.min(shortBytes, data.length - start),
            position,
          );
        }
        return (actualFs.writeSync as (...args: unknown[]) => number)(fd, buffer, offset, length, position);
      },
    }));
    try {
      const { buildOptInTools } = await import('../opt-in-tools.js');
      const loaded = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
      const result = await loaded.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
      expect(firstLine(result)).toBe('Fetched live');
      expect(shortWrites).toBe(1);
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(`${lock}.reap`)).toBe(false);
      expect(JSON.parse(readFileSync(path, 'utf8')).text).toContain('issue body');
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('does not publish a background claim that outlived the hard TTL after its ordering record was swept', async () => {
    process.env.OMC_GITHUB_CACHE_SOFT_TTL_SEC = '0';
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '1';
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    vi.setSystemTime(T0 + 500);
    process.env.FAKE_GH_ISSUE_BODY = 'older in-flight snapshot';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '300';
    const stale = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(firstLine(stale)).toBe('Cached: 1s ago (refreshing in background)');
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));
    // The newer stored view has been expired and removed; only the deliberately removed ordering fence remembered it.
    rmSync(path, { force: true });
    vi.setSystemTime(T0 + 1_600);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(existsSync(path)).toBe(false);
  });

  it('bounds a due sweep with one shared deadline across held locks', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    for (let index = 1; index <= 3; index += 1) {
      const name = `${String(index).repeat(64)}.json`;
      writeFileSync(join(cacheDir, name), JSON.stringify({ fetchedAt: T0 - 5_000, text: `expired ${index}` }));
      writeFileSync(join(cacheDir, `${name}.lock`), 'held-writer', { mode: 0o600 });
    }
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '1';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
    const { buildOptInTools } = await import('../opt-in-tools.js');
    const sweepTool = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
    vi.setSystemTime(T0 + 100);
    const started = performance.now();
    const result = await sweepTool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Cached: 0s ago');
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(4_000);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not remove a stored view: timed out waiting for the view cache lock'),
    );
  });

  it('propagates the shared sweep deadline through lock release with held reaper locks', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    for (let index = 1; index <= 3; index += 1) {
      const name = `${String(index).repeat(64)}.json`;
      writeFileSync(join(cacheDir, name), JSON.stringify({ fetchedAt: T0 - 5_000, text: `expired ${index}` }));
      writeFileSync(join(cacheDir, `${name}.lock.reap`), 'held-writer', { mode: 0o600 });
    }
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '1';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
    const { buildOptInTools } = await import('../opt-in-tools.js');
    const sweepTool = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
    vi.setSystemTime(T0 + 100);
    const started = performance.now();
    const result = await sweepTool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Cached: 0s ago');
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(4_000);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not remove a stored view: timed out waiting for the view cache reaper lock'),
    );
  });

  it('stops sweeping remaining entries once the shared sweep deadline is exhausted', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const expiredNames: string[] = [];
    for (let index = 1; index <= 3; index += 1) {
      const name = `${String(index + 4).repeat(64)}.json`;
      expiredNames.push(name);
      writeFileSync(join(cacheDir, name), JSON.stringify({ fetchedAt: T0 - 5_000, text: `expired ${index}` }));
    }
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '1';
    vi.resetModules();
    const { buildOptInTools } = await import('../opt-in-tools.js');
    const sweepTool = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
    vi.setSystemTime(T0 + 100);
    const realNow = performance.now.bind(performance);
    let calls = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      calls += 1;
      return calls <= 2 ? realNow() : realNow() + 10_000;
    });
    try {
      const result = await sweepTool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
      expect(firstLine(result)).toBe('Cached: 0s ago');
    } finally {
      nowSpy.mockRestore();
    }
    expect(expiredNames.some((name) => existsSync(join(cacheDir, name)))).toBe(true);
  });

  it.each([
    ['main lock', 'zero'],
    ['main lock', 'throw'],
    ['reaper lock', 'zero'],
    ['reaper lock', 'throw'],
  ] as const)('cleans up after a %s token write %s failure', async (lockKind, failure) => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    const reap = `${lock}.reap`;
    const targetPath = lockKind === 'main lock' ? lock : reap;
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    const fdPaths = new Map<number, string>();
    const closed = new Set<number>();
    let capturedFd: number | undefined;
    let failed = false;
    vi.doMock('fs', () => ({
      ...actualFs,
      openSync: (target: Parameters<typeof actualFs.openSync>[0], ...rest: unknown[]) => {
        const fd = (actualFs.openSync as (...args: unknown[]) => number)(target, ...rest);
        fdPaths.set(fd, String(target));
        return fd;
      },
      writeSync: (fd: number, buffer: unknown, ...rest: unknown[]) => {
        if (!failed && fdPaths.get(fd) === targetPath) {
          failed = true;
          capturedFd = fd;
          if (failure === 'throw') throw new Error('simulated token write failure');
          return 0;
        }
        return (actualFs.writeSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
      },
      closeSync: (fd: number) => {
        closed.add(fd);
        return actualFs.closeSync(fd);
      },
    }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      delete process.env.FAKE_GH_ISSUE_DELAY_MS;
      process.env.FAKE_GH_ISSUE_BODY = 'live before retry';
      const { buildOptInTools } = await import('../opt-in-tools.js');
      const loaded = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
      const result = await loaded.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
      expect(firstLine(result)).toBe('Fetched live');
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain('live before retry');
      expect(failed).toBe(true);
      expect(capturedFd).toBeDefined();
      expect(closed.has(capturedFd as number)).toBe(true);
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(reap)).toBe(false);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          failure === 'throw' ? 'simulated token write failure' : 'view cache lock token write failed',
        ),
      );
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
    process.env.FAKE_GH_ISSUE_BODY = 'persisted after failure';
    const { buildOptInTools: buildAfter } = await import('../opt-in-tools.js');
    const recovered = buildAfter({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
    const again = await recovered.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
    expect(firstLine(again)).toBe('Fetched live');
    expect(JSON.parse(readFileSync(path, 'utf8')).text).toContain('persisted after failure');
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(reap)).toBe(false);
  });

  it('does not publish when the retained ordering fence is unreadable', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const ordersFile = join(`${cacheDir}-orders`, file);
    const before = readFileSync(path, 'utf8');
    writeFileSync(ordersFile, '{broken');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.FAKE_GH_ISSUE_BODY = 'blocked by unreadable fence';
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
    expect(firstLine(result)).toBe('Fetched live');
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('the view ordering could not be read'));
  });

  it('does not publish a newer payload when the ordering fence cannot be stored', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const before = readFileSync(path, 'utf8');
    rmSync(join(`${cacheDir}-orders`, file), { force: true });
    const actualAtomic = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');
    vi.resetModules();
    vi.doMock('../../lib/atomic-write.js', () => ({
      ...actualAtomic,
      atomicWriteJsonSync: (
        filePath: string,
        data: unknown,
        hooks?: AtomicWriteHooks,
        operations?: AtomicWriteOperations,
      ): void => {
        if (filePath.includes('-orders')) throw new Error('simulated orders write failure');
        actualAtomic.atomicWriteJsonSync(filePath, data, hooks, operations);
      },
    }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.env.FAKE_GH_ISSUE_BODY = 'unfenced live update';
      const { buildOptInTools } = await import('../opt-in-tools.js');
      const loaded = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
      const result = await loaded.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
      expect(firstLine(result)).toBe('Fetched live');
      expect(textOf(result)).toContain('unfenced live update');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('the view ordering was not stored'));
      expect(readFileSync(path, 'utf8')).toBe(before);
    } finally {
      vi.doUnmock('../../lib/atomic-write.js');
      vi.resetModules();
    }
  });

  it('retries when the newly created lock pathname disappears before entering the critical section', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    const fdPaths = new Map<number, string>();
    let sabotaged = false;
    vi.doMock('fs', () => ({
      ...actualFs,
      openSync: (target: Parameters<typeof actualFs.openSync>[0], ...rest: unknown[]) => {
        const fd = (actualFs.openSync as (...args: unknown[]) => number)(target, ...rest);
        fdPaths.set(fd, String(target));
        return fd;
      },
      closeSync: (fd: number) => {
        const target = fdPaths.get(fd);
        actualFs.closeSync(fd);
        if (!sabotaged && target === lock) {
          sabotaged = true;
          rmSync(lock, { force: true });
        }
      },
    }));
    try {
      process.env.FAKE_GH_ISSUE_BODY = 'stored after retry';
      const { buildOptInTools } = await import('../opt-in-tools.js');
      const loaded = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
      const result = await loaded.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
      expect(firstLine(result)).toBe('Fetched live');
      expect(sabotaged).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8')).text).toContain('stored after retry');
      expect(existsSync(lock)).toBe(false);
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('retains publication ordering after a newer view is removed by an independent TTL sweep', async () => {
    process.env.OMC_GITHUB_CACHE_SOFT_TTL_SEC = '0';
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '600';
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    vi.setSystemTime(T0 + 301_000);
    process.env.FAKE_GH_ISSUE_BODY = 'older A snapshot';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '700';
    const stale = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(firstLine(stale)).toBe('Cached: 5m ago (refreshing in background)');
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));
    vi.setSystemTime(T0 + 301_500);
    process.env.FAKE_GH_ISSUE_DELAY_MS = '0';
    process.env.FAKE_GH_ISSUE_BODY = 'newer B snapshot';
    const newer = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
    expect(firstLine(newer)).toBe('Fetched live');
    expect(textOf(newer)).toContain('newer B snapshot');
    expect(JSON.parse(readFileSync(path, 'utf8')).text).toContain('newer B snapshot');
    // Another process with a shorter hard TTL removes B's payload; the ordering fence must survive.
    rmSync(path, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(existsSync(path)).toBe(false);
  });

  it('rejects stdout and stderr overflows without publishing cache', async () => {
    process.env.FAKE_GH_BODY_BYTES = String(33 * 1024 * 1024);
    const stdoutOverflow = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(stdoutOverflow.isError).toBe(true);
    expect(textOf(stdoutOverflow)).toMatch(/output exceeded/);
    expect(cachedFiles()).toEqual([]);

    delete process.env.FAKE_GH_BODY_BYTES;
    process.env.FAKE_GH_FAIL = '1';
    process.env.FAKE_GH_STDERR_BYTES = String(33 * 1024 * 1024);
    const stderrOverflow = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(stderrOverflow.isError).toBe(true);
    expect(textOf(stderrOverflow)).toMatch(/output exceeded/);
    expect(cachedFiles()).toEqual([]);
  }, 20_000);

  it('caps large failed gh diagnostics to the result budget', async () => {
    process.env.FAKE_GH_FAIL = '1';
    process.env.FAKE_GH_STDERR_BYTES = '100000';
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(result.isError).toBe(true);
    expect(Buffer.byteLength(textOf(result))).toBeLessThanOrEqual(40 * 1024);
    expect(textOf(result)).toContain('bytes cut');
  });

  it('rejects malformed and invalid repository JSON with a diagnostic and no cache publication', async () => {
    const work = join(root, 'bad-repo');
    mkdirSync(work);
    writeFileSync(join(work, 'repo.txt'), 'a/b\n');
    process.chdir(work);
    process.env.FAKE_GH_REPO_BROKEN = 'malformed';
    const malformed = await tool.handler({ kind: 'issue', number: 1 });
    expect(malformed.isError).toBe(true);
    expect(textOf(malformed)).toMatch(/invalid JSON/);
    expect(cachedFiles()).toEqual([]);

    process.env.FAKE_GH_REPO_BROKEN = 'object';
    const invalid = await tool.handler({ kind: 'issue', number: 1 });
    expect(invalid.isError).toBe(true);
    expect(textOf(invalid)).toMatch(/gh repo view returned/);
    expect(cachedFiles()).toEqual([]);
    expect(callsOf('issue')).toHaveLength(0);
  });

  it('rejects a truncated inline-comment JSON array with a diagnostic and no cache publication', async () => {
    process.env.FAKE_GH_API_BROKEN = 'truncated';
    const result = await tool.handler({ kind: 'pr', number: 2, repo: 'a/b', comments: true });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/ends inside a JSON array/);
    expect(cachedFiles()).toEqual([]);
  });
});
