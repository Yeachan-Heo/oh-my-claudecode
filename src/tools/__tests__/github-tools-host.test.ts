/**
 * github_view host resolution, gh credential discovery and machine-readable JSON failure tests.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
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

describe.skipIf(IS_WINDOWS)('github_view host and JSON handling', () => {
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

  it('binds the resolved host for an unqualified repository before fetching', async () => {
    writeFileSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'), 'ghe.example.com:\n  user: enterprise\n');
    process.env.GH_TOKEN = 'public-token';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token';
    process.env.FAKE_GH_REPORT_TOKEN = '1';
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(firstLine(result)).toBe('Fetched live');
    expect(textOf(result)).toContain('token=enterprise-token');
    expect(textOf(result)).toContain('host=ghe.example.com');
    expect(callsOf('issue')[0]).toEqual(['issue', 'view', '1', '--repo', 'a/b']);
  });

  it('resolves an implicit repository in the session working directory and runs gh there', async () => {
    const other = join(root, 'session-work');
    mkdirSync(other);
    writeFileSync(join(other, 'repo.txt'), 'c/d\n');
    const handler = tool.handler as (
      args: unknown,
      context?: { workingDirectory?: string },
    ) => Promise<ToolResult>;
    const result = await handler({ kind: 'issue', number: 1 }, { workingDirectory: other });
    expect(firstLine(result)).toBe('Fetched live');
    expect(textOf(result)).toContain('Issue 1');
    expect(callsOf('issue')[0]).toEqual(['issue', 'view', '1', '--repo', 'github.com/c/d']);
  });

  it('uses XDG_CONFIG_HOME/gh/hosts.yml when GH_CONFIG_DIR is unset', async () => {
    delete process.env.GH_CONFIG_DIR;
    const xdg = join(root, 'xdg');
    mkdirSync(join(xdg, 'gh'), { recursive: true });
    writeFileSync(join(xdg, 'gh', 'hosts.yml'), 'ghe.example.com:\n  user: enterprise\n');
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.GH_TOKEN = 'public-token-one';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-one';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_TOKEN = 'public-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
  });

  it('discovers hosts.yml under HOME/.config/gh and invalidates on selected-credential changes', async () => {
    delete process.env.GH_CONFIG_DIR;
    delete process.env.XDG_CONFIG_HOME;
    const home = join(root, 'home');
    mkdirSync(join(home, '.config', 'gh'), { recursive: true });
    writeFileSync(join(home, '.config', 'gh', 'hosts.yml'), 'ghe.example.com:\n  user: enterprise\n');
    process.env.HOME = home;
    process.env.GH_TOKEN = 'public-token-one';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-one';
    process.env.FAKE_GH_REPORT_TOKEN = '1';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    const first = await tool.handler(unqualified);
    expect(firstLine(first)).toBe('Fetched live');
    expect(textOf(first)).toContain('token=enterprise-token-one');
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_TOKEN = 'public-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
  });

  it('prefers GH_CONFIG_DIR over a conflicting XDG_CONFIG_HOME configuration', async () => {
    const xdg = join(root, 'xdg');
    mkdirSync(join(xdg, 'gh'), { recursive: true });
    writeFileSync(join(xdg, 'gh', 'hosts.yml'), 'ghe.example.com:\n  user: enterprise\n');
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.GH_TOKEN = 'public-token-one';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-one';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_TOKEN = 'public-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
  });

  it('disables reuse for duplicate JSON host keys instead of redirecting to Enterprise', async () => {
    writeFileSync(
      join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'),
      '{"ghe.example.com":{},"ghe.example.com":{}}',
    );
    process.env.GH_TOKEN = 'public-token';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token';
    process.env.FAKE_GH_REPORT_TOKEN = '1';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    const first = await tool.handler(unqualified);
    expect(firstLine(first)).toBe('Cache disabled; fetched live');
    expect(textOf(first)).toContain('token=public-token');
    expect(textOf(first)).not.toContain('enterprise-token');
    expect(textOf(first)).not.toContain('ghe.example.com');
    expect(firstLine(await tool.handler(unqualified))).toBe('Cache disabled; fetched live');
    expect(cachedFiles()).toEqual([]);
  });

  it('disables the cache for a multi-document hosts.yml', async () => {
    writeFileSync(
      join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'),
      'ghe.example.com:\n  user: enterprise\n---\ngithub.com:\n  user: public\n',
    );
    process.env.GH_TOKEN = 'public-token';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    expect(firstLine(await tool.handler(unqualified))).toBe('Cache disabled; fetched live');
    expect(firstLine(await tool.handler(unqualified))).toBe('Cache disabled; fetched live');
    expect(cachedFiles()).toEqual([]);
  });

  it('clears GH_FORCE_TTY for text-rendering and cache-disabled gh calls', async () => {
    process.env.GH_FORCE_TTY = '80';
    process.env.FAKE_GH_REPORT_TOKEN = '1';
    const cached = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', comments: true });
    expect(textOf(cached)).toContain('ghForceTty=');
    expect(textOf(cached)).not.toContain('ghForceTty=80');

    rmSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'));
    delete process.env.GH_TOKEN;
    const disabled = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(firstLine(disabled)).toBe('Cache disabled; fetched live');
    expect(textOf(disabled)).toContain('ghForceTty=');
    expect(textOf(disabled)).not.toContain('ghForceTty=80');
  });

  it('reports a missing gh executable with an actionable diagnostic and no cache publication', async () => {
    const empty = join(root, 'empty-bin');
    mkdirSync(empty);
    process.env.PATH = empty;
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/gh executable could not be started \(ENOENT\)/);
    expect(cachedFiles()).toEqual([]);
  });

  it.each([
    ['block', 'tenant.ghe.com:\n  user: a\napi.tenant.ghe.com:\n  user: b\n'],
    ['JSON', '{"tenant.ghe.com":{"user":"a"},"api.tenant.ghe.com":{"user":"b"}}'],
  ])('counts raw hosts.yml entries before collapsing aliases (%s)', async (_label, hostsYml) => {
    writeFileSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'), hostsYml);
    process.env.GH_TOKEN = 'public-token-one';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-one';
    process.env.FAKE_GH_REPORT_TOKEN = '1';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    const first = await tool.handler(unqualified);
    expect(firstLine(first)).toBe('Fetched live');
    expect(textOf(first)).toContain('host=github.com');
    expect(textOf(first)).toContain('token=public-token-one');
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_TOKEN = 'public-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
  });

  it('rechecks expiry under the publication lock before sweeping a replaced view', async () => {
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '1';
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    vi.setSystemTime(T0 + 2 * 60 * 60 * 1000);
    writeFileSync(lock, 'in-flight-writer', { mode: 0o600 });
    const pending = tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0 + 2 * 60 * 60 * 1000, fetchStartedAt: T0 + 2 * 60 * 60 * 1000, text: 'newer publication' }),
    );
    rmSync(lock, { force: true });
    const result = await pending;
    expect(firstLine(result)).toBe('Cached: 0s ago');
    expect(textOf(result)).toContain('newer publication');
  });

  it('completes after reaper-lock contention is released', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const lock = join(cacheDir, `${file}.lock`);
    const reap = `${lock}.reap`;
    rmSync(join(cacheDir, file));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(reap, 'other-writer', { mode: 0o600 });
    const pending = tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    await vi.waitFor(() => expect(existsSync(lock)).toBe(true));
    rmSync(reap, { force: true });
    const result = await pending;
    expect(firstLine(result)).toBe('Fetched live');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(reap)).toBe(false);
  });

  it('bounds expired-sweep lock timeout and preserves the contended record', async () => {
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '1';
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0, fetchStartedAt: T0, fetchOrder: '1', text: 'expired contended record' }),
    );
    vi.setSystemTime(T0 + 2 * 60 * 60 * 1000);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(lock, 'held-writer', { mode: 0o600 });
    const started = performance.now();
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Fetched live');
    expect(result.isError).toBeFalsy();
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(7_000);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not remove a stored view: timed out waiting for the view cache lock'),
    );
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
    expect(stored.text).toBe('expired contended record');
  });

  it('reports expiry removal failures to stderr and still returns the live result', async () => {
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '1';
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    rmSync(path, { force: true });
    mkdirSync(path);
    writeFileSync(join(path, 'keep'), 'contended');
    vi.setSystemTime(T0 + 2 * 60 * 60 * 1000);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const started = performance.now();
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Fetched live');
    expect(result.isError).toBeFalsy();
    expect(elapsed).toBeLessThan(2_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('could not remove a stored view:'));
    expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('contended');
  });

  it('bounds the main-lock wait and preserves the live result without overwriting the contended record', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0, fetchStartedAt: T0, fetchOrder: '1', text: 'contended record' }),
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(lock, 'held-writer', { mode: 0o600 });
    const started = performance.now();
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Fetched live');
    expect(result.isError).toBeFalsy();
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(4_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('timed out waiting for the view cache lock'));
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
    expect(stored.text).toBe('contended record');
  });

  it('bounds storage wait and preserves the live result when a reaper lock stays held', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    const reap = `${lock}.reap`;
    rmSync(path);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(reap, 'held-reaper', { mode: 0o600 });
    const started = performance.now();
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Fetched live');
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(4_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('timed out waiting for the view cache reaper lock'));
    // The release timeout must not leave this live process's lock behind for future refreshes.
    expect(existsSync(lock)).toBe(false);
    rmSync(reap, { force: true });
    vi.setSystemTime(T0 + 301_000);
    process.env.FAKE_GH_ISSUE_BODY = 'recovered after reaper timeout';
    const recovered = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
    expect(firstLine(recovered)).toBe('Fetched live');
    expect(textOf(recovered)).toContain('recovered after reaper timeout');
    expect(JSON.parse(readFileSync(path, 'utf8')).text).toContain('recovered after reaper timeout');
    expect(existsSync(lock)).toBe(false);
  });

  it.each(['stale', 'symlink'])('rejects a %s reaper lock promptly without losing the live result', async (kind) => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const lock = join(cacheDir, `${file}.lock`);
    const reap = `${lock}.reap`;
    rmSync(join(cacheDir, file));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    if (kind === 'stale') {
      writeFileSync(reap, 'stale-reaper', { mode: 0o600 });
      const old = new Date(Date.now() - 60_000);
      utimesSync(reap, old, old);
    } else {
      symlinkSync(join(cacheDir, 'missing-reaper'), reap);
    }
    const started = performance.now();
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Fetched live');
    expect(elapsed).toBeLessThan(1_000);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(kind === 'stale' ? /stale view cache reaper lock/ : /view cache lock is a symlink/),
    );
  });

  it('uses monotonic fetch order to break equal-millisecond cross-process races', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const orderSpy = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(100n);
    try {
      vi.setSystemTime(T0 + 301_000);
      process.env.FAKE_GH_ISSUE_BODY = 'older equal-ms fetch';
      process.env.FAKE_GH_ISSUE_DELAY_MS = '300';
      const stale = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
      expect(firstLine(stale)).toBe('Cached: 5m ago (refreshing in background)');
      await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));
      writeFileSync(
        path,
        JSON.stringify({
          fetchedAt: T0 + 301_000,
          fetchStartedAt: T0 + 301_000,
          fetchOrder: '200',
          text: 'newer same-ms fetch',
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 450));
      const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
      expect(stored.text).toContain('newer same-ms fetch');
      expect(stored.text).not.toContain('older equal-ms fetch');
    } finally {
      orderSpy.mockRestore();
    }
  });

  it('waits for the interprocess lock before publishing a background refresh', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    vi.setSystemTime(T0 + 301_000);
    process.env.FAKE_GH_ISSUE_BODY = 'background locked';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '100';
    writeFileSync(lock, '', { mode: 0o600 });
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 250));
    const whileLocked = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
    expect(whileLocked.text).not.toContain('background locked');

    vi.setSystemTime(T0 + 301_500);
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0 + 301_500, fetchStartedAt: T0 + 301_500, text: 'newer while locked' }),
    );
    rmSync(lock, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 250));
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
    expect(stored.text).toContain('newer while locked');
    expect(stored.text).not.toContain('background locked');
  });

  it('does not reclaim a stale lock while its owner process is alive', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0, fetchStartedAt: T0, fetchOrder: '1', text: 'live-owner record' }),
    );
    vi.setSystemTime(T0 + 301_000);
    writeFileSync(lock, `${process.pid}:live-owner`, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const started = performance.now();
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Fetched live');
    expect(result.isError).toBeFalsy();
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(4_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('timed out waiting for the view cache lock'));
    expect(existsSync(lock)).toBe(true);
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
    expect(stored.text).toBe('live-owner record');
  });

  it('protects a stale lock held by a live foreign process', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0, fetchStartedAt: T0, fetchOrder: '1', text: 'live-foreign record' }),
    );
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      await vi.waitFor(() => expect(child.pid).toBeDefined());
      vi.setSystemTime(T0 + 301_000);
      writeFileSync(lock, `${child.pid}:foreign-live`, { mode: 0o600 });
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const started = performance.now();
      const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
      const elapsed = performance.now() - started;
      expect(firstLine(result)).toBe('Fetched live');
      expect(elapsed).toBeGreaterThan(1_500);
      expect(elapsed).toBeLessThan(4_000);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('timed out waiting for the view cache lock'));
      expect(existsSync(lock)).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8')).text).toBe('live-foreign record');
    } finally {
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
    }
  });

  it('reclaims a stale lock whose foreign owner PID is gone', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await vi.waitFor(() => expect(child.pid).toBeDefined());
    const pid = child.pid as number;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0, fetchStartedAt: T0, fetchOrder: '1', text: 'dead-foreign record' }),
    );
    vi.setSystemTime(T0 + 301_000);
    writeFileSync(lock, `${pid}:foreign-dead`, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
    expect(firstLine(result)).toBe('Fetched live');
    expect(textOf(result)).toContain('issue body');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(existsSync(lock)).toBe(false);
    expect(JSON.parse(readFileSync(path, 'utf8')).text).toContain('issue body');
  });

  it('treats an EPERM owner probe as alive and preserves the record', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0, fetchStartedAt: T0, fetchOrder: '1', text: 'eperm record' }),
    );
    vi.setSystemTime(T0 + 301_000);
    writeFileSync(lock, '1:foreign-eperm', { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const started = performance.now();
    const result = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
    const elapsed = performance.now() - started;
    expect(firstLine(result)).toBe('Fetched live');
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(4_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('timed out waiting for the view cache lock'));
    expect(existsSync(lock)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).text).toBe('eperm record');
  });

  it('refuses publication when lock ownership is lost at the replacement boundary', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const before = readFileSync(path, 'utf8');
    process.env.FAKE_GH_ISSUE_BODY = 'fenced live result';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
    const actualAtomic = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');
    vi.doMock('../../lib/atomic-write.js', () => ({
      ...actualAtomic,
      atomicWriteJsonSync: (
        filePath: string,
        data: unknown,
        hooks?: AtomicWriteHooks,
        operations?: AtomicWriteOperations,
      ): void => {
        writeFileSync(`${filePath}.lock`, `${process.pid}:replacement-owner`, 'utf8');
        actualAtomic.atomicWriteJsonSync(filePath, data, hooks, operations);
      },
    }));
    try {
      const { buildOptInTools } = await import('../opt-in-tools.js');
      const loaded = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view') as unknown as GithubTool;
      const result = await loaded.handler({ kind: 'issue', number: 1, repo: 'a/b', refresh: true });
      expect(firstLine(result)).toBe('Fetched live');
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain('fenced live result');
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('view cache lock ownership was lost before publication'),
      );
      expect(readFileSync(path, 'utf8')).toBe(before);
    } finally {
      vi.doUnmock('../../lib/atomic-write.js');
    }
  });

  it('reclaims a stale lock and completes the background publication', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    writeFileSync(lock, 'crashed-owner');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    vi.setSystemTime(T0 + 301_000);
    process.env.FAKE_GH_ISSUE_BODY = 'reclaimed refresh';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '50';
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    await vi.waitFor(
      () => {
        const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
        expect(stored.text).toContain('reclaimed refresh');
      },
      { timeout: 2_000 },
    );
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(`${lock}.reap`)).toBe(false);
  });

  it('fails storage without busy-looping on a dangling lock symlink', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    const lock = join(cacheDir, `${file}.lock`);
    symlinkSync(join(cacheDir, 'missing-target'), lock);
    vi.setSystemTime(T0 + 301_000);
    process.env.FAKE_GH_ISSUE_BODY = 'dangling refresh';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '50';
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('view cache lock is a symlink')));
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
    expect(stored.text).not.toContain('dangling refresh');
  });

  it('does not let an older background refresh overwrite a newer publication from another process', async () => {
    await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    vi.setSystemTime(T0 + 301_000);
    process.env.FAKE_GH_ISSUE_BODY = 'background old';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '500';
    const stale = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b' });
    expect(firstLine(stale)).toBe('Cached: 5m ago (refreshing in background)');
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));

    vi.setSystemTime(T0 + 301_500);
    writeFileSync(
      path,
      JSON.stringify({ fetchedAt: T0 + 301_500, fetchStartedAt: T0 + 301_500, text: 'newer from other process' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 800));
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
    expect(stored.text).toContain('newer from other process');
    expect(stored.text).not.toContain('background old');
  });

  it('binds the session working directory for default-directory sessions across a later chdir', async () => {
    const dirA = join(root, 'session-a');
    const dirB = join(root, 'session-b');
    mkdirSync(dirA);
    mkdirSync(dirB);
    writeFileSync(join(dirA, 'repo.txt'), 'a/b\n');
    writeFileSync(join(dirB, 'repo.txt'), 'c/d\n');
    const savedEnable = process.env.OMC_ENABLE_TOOLS;
    process.env.OMC_ENABLE_TOOLS = 'github';
    try {
      process.chdir(dirA);
      vi.resetModules();
      const { createOmcSession } = await import('../../index.js');
      const session = createOmcSession({ workingDirectory: dirA, skipConfigLoad: true, skipContextInjection: true });
      process.chdir(dirB);
      const server = (session.queryOptions.options.mcpServers as Record<string, unknown>).t as unknown as {
        instance: {
          _registeredTools: Record<
            string,
            { handler: (args: unknown, extra: unknown) => Promise<ToolResult> }
          >;
        };
      };
      const result = await server.instance._registeredTools.github_view.handler({ kind: 'issue', number: 1 }, {});
      expect(firstLine(result)).toBe('Fetched live');
      expect(textOf(result)).toContain('Issue 1');
      expect(callsOf('issue')[0]).toEqual(['issue', 'view', '1', '--repo', 'github.com/a/b']);
    } finally {
      process.chdir(join(root, 'work'));
      if (savedEnable === undefined) delete process.env.OMC_ENABLE_TOOLS;
      else process.env.OMC_ENABLE_TOOLS = savedEnable;
      vi.resetModules();
    }
  });

  it('resolves relative gh credentials in the session working directory', async () => {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_ENTERPRISE_TOKEN;
    delete process.env.GITHUB_ENTERPRISE_TOKEN;
    const other = join(root, 'cred-work');
    mkdirSync(other);
    mkdirSync(join(other, 'rel-gh'));
    writeFileSync(join(other, 'rel-gh', 'hosts.yml'), 'github.com:\n  user: session\n');
    writeFileSync(join(other, 'token.txt'), 'token-session\n');
    process.env.GH_CONFIG_DIR = 'rel-gh';
    process.env.FAKE_GH_TOKEN_FILE = 'token.txt';
    process.env.FAKE_GH_REPORT_TOKEN = '1';
    const handler = tool.handler as (
      args: unknown,
      context?: { workingDirectory?: string },
    ) => Promise<ToolResult>;
    const result = await handler({ kind: 'issue', number: 1, repo: 'a/b' }, { workingDirectory: other });
    expect(firstLine(result)).toBe('Fetched live');
    expect(textOf(result)).toContain('token=token-session');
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
