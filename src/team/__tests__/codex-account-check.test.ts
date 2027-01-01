import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverCodexModels, type CodexModelDiscovery } from '../../lib/codex-model-discovery.js';
import { readCodexAccount } from '../codex-account-check.js';

vi.mock('../../lib/codex-model-discovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/codex-model-discovery.js')>();
  return { ...actual, discoverCodexModels: vi.fn() };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const ANSWER: CodexModelDiscovery = {
  models: [{ id: 'gpt-5.5' }],
  entitlement: 'unverified',
  rateLimits: [{ minutes: 300, usedPercent: 96, resetsAt: 1798725900 }],
};
const TIMEOUT: CodexModelDiscovery = {
  models: [],
  entitlement: 'unverified',
  reason: 'timeout',
  message: 'codex app-server did not answer within 5000 ms',
};

const MANAGED_ENV = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'OMC_CODEX_DISCOVERY_TIMEOUT_MS'] as const;
const saved = new Map<string, string | undefined>();

let root = '';
let codexHome = '';
let authFile = '';
let cacheFile = '';

const discover = vi.mocked(discoverCodexModels);

beforeEach(() => {
  for (const key of MANAGED_ENV) saved.set(key, process.env[key]);
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'codex-account-check-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  delete process.env.OMC_CODEX_DISCOVERY_TIMEOUT_MS;

  codexHome = join(root, 'codex');
  mkdirSync(codexHome);
  authFile = join(codexHome, 'auth.json');
  writeFileSync(authFile, 'SECRET-TOKEN-NOT-TO-READ');
  cacheFile = join(root, 'claude', '.omc', 'codex-account-check.json');

  discover.mockReset();
  discover.mockResolvedValue(ANSWER);
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of MANAGED_ENV) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(root, { recursive: true, force: true });
});

function options(overrides: { binary?: string; home?: string; fresh?: boolean } = {}) {
  return { binary: 'codex', home: codexHome, env: { CODEX_HOME: codexHome }, ...overrides };
}

describe('readCodexAccount', () => {
  it('runs codex once for two reads within the cache time', async () => {
    expect(await readCodexAccount(options())).toEqual(ANSWER);
    expect(await readCodexAccount(options())).toEqual(ANSWER);
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('runs codex once for two reads when the first one timed out', async () => {
    discover.mockResolvedValue(TIMEOUT);
    expect(await readCodexAccount(options())).toEqual(TIMEOUT);
    expect(await readCodexAccount(options())).toEqual(TIMEOUT);
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('shares one run between two reads that are in progress together', async () => {
    discover.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(ANSWER), 10)));
    const [first, second] = await Promise.all([readCodexAccount(options()), readCodexAccount(options())]);
    expect(first).toEqual(ANSWER);
    expect(second).toEqual(ANSWER);
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('runs codex again when auth.json has a new modification time', async () => {
    utimesSync(authFile, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    await readCodexAccount(options());
    utimesSync(authFile, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'));
    await readCodexAccount(options());
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('runs codex again with fresh and caches its new answer', async () => {
    const newer: CodexModelDiscovery = { models: [{ id: 'gpt-5.3-codex' }], entitlement: 'unverified' };
    discover.mockResolvedValueOnce(ANSWER).mockResolvedValueOnce(newer);
    await readCodexAccount(options());
    expect(await readCodexAccount(options({ fresh: true }))).toEqual(newer);
    expect(await readCodexAccount(options())).toEqual(newer);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('runs codex again once the cached answer is five minutes old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T10:00:00Z'));
    await readCodexAccount(options());
    vi.setSystemTime(new Date('2026-12-31T10:04:59Z'));
    await readCodexAccount(options());
    expect(discover).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-12-31T10:05:00Z'));
    await readCodexAccount(options());
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('keeps the newest eight accounts and runs codex again for an evicted one', async () => {
    for (let i = 0; i < 9; i += 1) await readCodexAccount(options({ binary: `codex-${i}` }));
    expect(discover).toHaveBeenCalledTimes(9);
    await readCodexAccount(options({ binary: 'codex-8' }));
    expect(discover).toHaveBeenCalledTimes(9);
    await readCodexAccount(options({ binary: 'codex-0' }));
    expect(discover).toHaveBeenCalledTimes(10);
  });

  it('asks codex for the rate limits with the timeout capped at five seconds and the app-server left to exit', async () => {
    process.env.OMC_CODEX_DISCOVERY_TIMEOUT_MS = '60000';
    await readCodexAccount(options());
    expect(discover).toHaveBeenCalledWith({
      binary: 'codex',
      env: { CODEX_HOME: codexHome },
      timeoutMs: 5000,
      exitGraceMs: 30000,
      rateLimits: true,
    });
  });

  it('does not read the content of auth.json', async () => {
    await readCodexAccount(options());
    const readPaths = vi.mocked(readFileSync).mock.calls.map(([path]) => String(path));
    expect(readPaths.some((path) => path.endsWith('auth.json'))).toBe(false);
  });

  it('writes the cache file under the OMC config directory', async () => {
    await readCodexAccount(options());
    expect(JSON.parse(readFileSync(cacheFile, 'utf8'))).toEqual([expect.objectContaining({ result: ANSWER })]);
  });
});
