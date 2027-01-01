import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';
import type { CliAgentType } from '../model-contract.js';
import { paneHasActiveTask } from '../pane-readiness.js';
import { BUNDLED_PANE_RULES, activePaneRules, downloadedRulesPath, resetPaneRulesCacheForTests } from '../pane-rules.js';
import { type PaneRulesRefresh, RULES_URL, refreshPaneRules } from '../pane-rules-update.js';

// Records the paths that the pane rules and their update read or stat. Each call still runs the real function.
const reads = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const statOriginal = actual.statSync as unknown as (...args: unknown[]) => unknown;
  const readOriginal = actual.readFileSync as unknown as (...args: unknown[]) => unknown;
  return {
    ...actual,
    statSync: (...args: unknown[]) => {
      reads.paths.push(String(args[0]));
      return statOriginal(...args);
    },
    readFileSync: (...args: unknown[]) => {
      reads.paths.push(String(args[0]));
      return readOriginal(...args);
    },
  };
});

const CODEX = 'codex' as CliAgentType;
const NOW = Date.UTC(2026, 11, 31, 12);
const HOUR = 60 * 60 * 1000;
const FOUR_HOURS = 4 * HOUR;
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR',
  'OMC_PANE_RULES_FILE',
  'OMC_PANE_RULES_UPDATE',
  'OMC_SECURITY',
] as const;
const savedEnv: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let home: string;
let stateRoot: string;

// A complete rules file whose codex busy lines are `busy`, at `version`.
function rulesText(version: number, busy: string): string {
  return JSON.stringify({
    schema_version: 1,
    version,
    shared: BUNDLED_PANE_RULES.shared,
    providers: { codex: { busyLines: [{ source: busy, flags: '' }] } },
  });
}

function servedBy(respond: () => Response) {
  return vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => respond());
}

function codexBusy(now: number): string[] {
  resetPaneRulesCacheForTests();
  return activePaneRules(now).providers.codex?.busyLines.map((rule) => rule.source) ?? [];
}

const BUNDLED_BUSY = BUNDLED_PANE_RULES.shared.busyLines.map((rule) => rule.source);

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pane-rules-update-')));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  stateRoot = getGlobalOmcStateRoot();
  reads.paths = [];
  clearSecurityConfigCache();
  resetPaneRulesCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
  resetPaneRulesCacheForTests();
  clearSecurityConfigCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function storePublished(text: string): void {
  mkdirSync(dirname(downloadedRulesPath()), { recursive: true });
  writeFileSync(downloadedRulesPath(), text);
}

describe('without OMC_PANE_RULES_UPDATE=1', () => {
  it.each([
    ['unset', undefined],
    ['0', '0'],
    ['yes', 'yes'],
  ])('makes no request and reads no published file when the switch is %s', async (_label, value) => {
    if (value !== undefined) process.env.OMC_PANE_RULES_UPDATE = value;
    storePublished(rulesText(2, 'PUBLISHED-BUSY'));
    const served = servedBy(() => new Response(rulesText(2, 'PUBLISHED-BUSY')));
    await expect(refreshPaneRules({ now: NOW, fetchImpl: served as typeof fetch })).resolves.toBe('skipped');
    expect(served).not.toHaveBeenCalled();
    expect(codexBusy(NOW)).toEqual(BUNDLED_BUSY);
    expect(reads.paths.filter((path) => path.startsWith(stateRoot))).toEqual([]);
  });

  it('makes no request and uses no published file when auto-update is disabled, even with the switch on', async () => {
    process.env.OMC_PANE_RULES_UPDATE = '1';
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    storePublished(rulesText(2, 'PUBLISHED-BUSY'));
    const served = servedBy(() => new Response(rulesText(2, 'PUBLISHED-BUSY')));
    await expect(refreshPaneRules({ now: NOW, fetchImpl: served as typeof fetch })).resolves.toBe('skipped');
    expect(served).not.toHaveBeenCalled();
    expect(codexBusy(NOW)).toEqual(BUNDLED_BUSY);
    expect(existsSync(downloadedRulesPath())).toBe(true);
  });
});

describe('with OMC_PANE_RULES_UPDATE=1', () => {
  beforeEach(() => {
    process.env.OMC_PANE_RULES_UPDATE = '1';
  });

  it('fetches the published file without credentials, keeps a higher version and uses it', async () => {
    const served = servedBy(() => new Response(rulesText(2, 'PUBLISHED-BUSY')));
    await expect(refreshPaneRules({ now: NOW, fetchImpl: served as typeof fetch })).resolves.toBe('updated');
    expect(served).toHaveBeenCalledTimes(1);
    const [url, init] = served.mock.calls[0]!;
    expect(url).toBe(RULES_URL);
    expect(init?.headers).toBeUndefined();
    expect(readFileSync(downloadedRulesPath(), 'utf8')).toBe(rulesText(2, 'PUBLISHED-BUSY'));
    expect(codexBusy(NOW + 10_000)).toEqual(['PUBLISHED-BUSY']);
    expect(reads.paths).toContain(downloadedRulesPath());
  });

  it('is read by the pane readiness check once stored', async () => {
    await refreshPaneRules({ now: NOW, fetchImpl: servedBy(() => new Response(rulesText(2, 'PUBLISHED-BUSY'))) as typeof fetch });
    resetPaneRulesCacheForTests();
    expect(paneHasActiveTask('PUBLISHED-BUSY', CODEX)).toBe(true);
  });

  it('uses the rest of a published file that names a provider this release does not know, and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const text = JSON.stringify({
        schema_version: 1,
        version: 2,
        shared: BUNDLED_PANE_RULES.shared,
        providers: {
          mystery: { busyLines: [{ source: 'MYSTERY-BUSY', flags: '' }] },
          codex: { busyLines: [{ source: 'PUBLISHED-BUSY', flags: '' }] },
        },
      });
      const fetchImpl = servedBy(() => new Response(text)) as typeof fetch;
      await expect(refreshPaneRules({ now: NOW, fetchImpl })).resolves.toBe('updated');
      expect(codexBusy(NOW)).toEqual(['PUBLISHED-BUSY']);
      expect(activePaneRules(NOW + 10_000).providers.codex?.busyLines.map((rule) => rule.source)).toEqual(['PUBLISHED-BUSY']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('skip providers.mystery'));
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the last good file after a 500, a 404, a bad file and versions that are not higher', async () => {
    const good = rulesText(2, 'PUBLISHED-BUSY');
    await expect(
      refreshPaneRules({ now: NOW, fetchImpl: servedBy(() => new Response(good)) as typeof fetch }),
    ).resolves.toBe('updated');
    const rejected: [() => Response, PaneRulesRefresh][] = [
      [() => new Response('server error', { status: 500 }), 'failed'],
      [() => new Response('missing', { status: 404 }), 'failed'],
      [() => new Response('{"schema_version":', { status: 200 }), 'failed'],
      [() => new Response(rulesText(1, 'OLDER-BUSY')), 'unchanged'],
      [() => new Response(rulesText(2, 'SAME-VERSION-BUSY')), 'unchanged'],
    ];
    let now = NOW;
    for (const [respond, expected] of rejected) {
      now += FOUR_HOURS;
      await expect(refreshPaneRules({ now, fetchImpl: servedBy(respond) as typeof fetch })).resolves.toBe(expected);
      expect(readFileSync(downloadedRulesPath(), 'utf8')).toBe(good);
      expect(codexBusy(now)).toEqual(['PUBLISHED-BUSY']);
    }
  });

  it('makes no second request within 4 hours, and makes one after them', async () => {
    const served = servedBy(() => new Response(rulesText(2, 'PUBLISHED-BUSY')));
    const fetchImpl = served as typeof fetch;
    await expect(refreshPaneRules({ now: NOW, fetchImpl })).resolves.toBe('updated');
    await expect(refreshPaneRules({ now: NOW + HOUR, fetchImpl })).resolves.toBe('skipped');
    expect(served).toHaveBeenCalledTimes(1);
    await expect(refreshPaneRules({ now: NOW + FOUR_HOURS, fetchImpl })).resolves.toBe('unchanged');
    expect(served).toHaveBeenCalledTimes(2);
  });

  it('makes a failed attempt wait for the next interval too', async () => {
    const served = servedBy(() => new Response('server error', { status: 500 }));
    const fetchImpl = served as typeof fetch;
    await expect(refreshPaneRules({ now: NOW, fetchImpl })).resolves.toBe('failed');
    await expect(refreshPaneRules({ now: NOW + HOUR, fetchImpl })).resolves.toBe('skipped');
    expect(served).toHaveBeenCalledTimes(1);
  });

  it('stops reading a body once it passes 64 KiB, and stores nothing', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1_000) controller.close();
        else controller.enqueue(new Uint8Array(1024).fill(0x20));
      },
    });
    const fetchImpl = servedBy(() => new Response(body, { status: 200 })) as typeof fetch;
    await expect(refreshPaneRules({ now: NOW, fetchImpl })).resolves.toBe('failed');
    expect(pulled).toBeLessThan(100);
    expect(existsSync(downloadedRulesPath())).toBe(false);
  });

  it('ends a request that never answers as failed after 3 seconds', async () => {
    vi.useFakeTimers();
    const hung = vi.fn(() => new Promise<Response>(() => {}));
    const pending = refreshPaneRules({ now: NOW, fetchImpl: hung as typeof fetch });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('failed');
  });

  it('does not use a stored file whose version is not above the bundled one', async () => {
    storePublished(rulesText(1, 'OLDER-BUSY'));
    expect(codexBusy(NOW)).toEqual(BUNDLED_BUSY);
  });

  it('does not use a stored file that does not check, and keeps the built-in rules', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      storePublished('{"schema_version":');
      expect(codexBusy(NOW)).toEqual(BUNDLED_BUSY);
    } finally {
      warn.mockRestore();
    }
  });
});
