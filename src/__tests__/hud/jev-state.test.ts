import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breakerSettings } from '../../../scripts/lib/jev-breaker.mjs';
import { JEV_POINT_NAMES } from '../../../scripts/lib/jev-points.mjs';
import { collectJevStatus, jevPointNames } from '../../cli/commands/jev-status.js';
import { parseJevConfig, parseJevCore } from '../../hooks/jev/config.js';
import { readJevLiveState } from '../../hooks/jev/live-state.js';
import { renderJev } from '../../hud/elements/jev.js';
import { readJevStateForHud } from '../../hud/omc-state.js';

// The Jev state is read without asking git for the project root: any call fails the test.
vi.mock('../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/worktree-paths.js')>();
  return {
    ...actual,
    getOmcRoot: () => {
      throw new Error('getOmcRoot must not run while the Jev state is read');
    },
  };
});

const KEY = 'tsk-test-SECRET-KEY-8f3a2c91';
const ENDPOINT = 'https://jev.example.test/v1/systemone';
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);

let dir: string;

/** The environment of a test: the log and breaker directories live in the test directory. */
function envFor(values: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { OMC_JEV_LOG_DIR: join(dir, 'log'), OMC_JEV_BREAKER_DIR: join(dir, 'breaker'), ...values };
}

const BREAKER_ENV = { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_BREAKER: '1' };

/** Writes the breaker file of the test endpoint and key, where the breaker of the hooks and of the HUD look for it. */
function writeBreakerFile(content: string): void {
  const settings = breakerSettings(envFor(BREAKER_ENV), ENDPOINT, KEY);
  if (!settings) throw new Error('the breaker is not configured');
  mkdirSync(settings.dir, { recursive: true });
  writeFileSync(join(settings.dir, 'breaker.json'), content);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jev-hud-state-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('readJevStateForHud', () => {
  it('is null while no judgment point runs: no key, or OMC_JEV=off', () => {
    expect(readJevStateForHud(envFor({ OMC_JEV: 'content-rule-judge' }), NOW)).toBeNull();
    expect(readJevStateForHud(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'off' }), NOW)).toBeNull();
  });

  it('runs a judgment point for a literal loopback endpoint with no key', () => {
    const state = readJevStateForHud(envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone' }), NOW);
    expect(state?.points.find((point) => point.name === 'content-rule-judge')?.state).toBe('active');
  });

  it('runs a judgment point for a loopback endpoint held only in the settings object the HUD passes', () => {
    const passed = { env: { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone' } };
    const state = readJevStateForHud(envFor({}), NOW, passed);
    expect(state?.points.find((point) => point.name === 'content-rule-judge')?.state).toBe('active');
  });

  it('runs no judgment point for localhost with no key: only a literal loopback address takes none', () => {
    expect(readJevStateForHud(envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: 'http://localhost:9/v1/systemone' }), NOW)).toBeNull();
  });

  it('reports the state of each point and never the key', () => {
    const state = readJevStateForHud(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active,model-routing' }), NOW);
    expect(state?.points.find((point) => point.name === 'content-rule-judge')?.state).toBe('active');
    expect(state?.points.find((point) => point.name === 'model-routing')?.state).toBe('shadow');
    expect(JSON.stringify(state)).not.toContain(KEY);
  });

  it('reads the Jev variables of the settings env block when the process environment has none', () => {
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));
    const state = readJevStateForHud(envFor({}), NOW);
    expect(state?.points.find((point) => point.name === 'content-rule-judge')?.state).toBe('active');
  });

  it('reads the settings object the HUD passes, and not the settings file', () => {
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));
    const passed = { env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'model-routing' } };
    const state = readJevStateForHud(envFor({}), NOW, passed);
    expect(state?.points.find((point) => point.name === 'content-rule-judge')?.state).toBe('off');
    expect(state?.points.find((point) => point.name === 'model-routing')?.state).toBe('shadow');
  });

  it('reads no Jev variable from the settings file when the HUD passes null', () => {
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));
    expect(readJevStateForHud(envFor({}), NOW, null)).toBeNull();
  });

  it('gives the same points with OMC_STATE_DIR and OMC_DISABLE_MULTIREPO in the settings object the HUD passes', () => {
    // getOmcRoot is mocked to throw, and readJevStateForHud returns null on any error: a directory lookup fails this test.
    const plain = { env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active,model-routing' } };
    const withRoot = { env: { ...plain.env, OMC_STATE_DIR: join(dir, 'central'), OMC_DISABLE_MULTIREPO: '1' } };
    const state = readJevStateForHud(envFor({}), NOW, withRoot);
    expect(state).not.toBeNull();
    expect(state?.points).toEqual(readJevStateForHud(envFor({}), NOW, plain)?.points);
    expect(state?.points.find((point) => point.name === 'content-rule-judge')?.state).toBe('active');
  });

  it('gives the same points with OMC_STATE_DIR and OMC_DISABLE_MULTIREPO in the settings file, and reads no directory', () => {
    // getOmcRoot is mocked to throw, and readJevStateForHud returns null on any error: a directory lookup fails this test.
    mkdirSync(join(dir, 'claude'), { recursive: true });
    const settingsPath = join(dir, 'claude', 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active,model-routing' } }));
    const plain = readJevStateForHud(envFor({}), NOW);
    writeFileSync(settingsPath, JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active,model-routing', OMC_STATE_DIR: join(dir, 'central'), OMC_DISABLE_MULTIREPO: '1' } }));
    const state = readJevStateForHud(envFor({}), NOW);
    expect(plain).not.toBeNull();
    expect(state).not.toBeNull();
    expect(state?.points).toEqual(plain?.points);
  });

  it('reports an open breaker with the time it holds until', () => {
    const until = NOW + 600_000;
    writeBreakerFile(JSON.stringify({ until, reason: 'transient', since: NOW - 60_000 }));
    const state = readJevStateForHud(envFor(BREAKER_ENV), NOW);
    expect(state?.open?.until).toBe(until);
    expect(state?.open?.scope).toBeUndefined();
  });

  it('never puts the key or the endpoint into the state or the element, with a breaker open', () => {
    writeBreakerFile(JSON.stringify({ until: NOW + 600_000, reason: 'transient', since: NOW - 60_000 }));
    const state = readJevStateForHud(envFor(BREAKER_ENV), NOW);
    const shown = renderJev(state, NOW) ?? '';
    expect(state?.open).toBeDefined();
    expect(JSON.stringify(state)).not.toContain(KEY);
    expect(JSON.stringify(state)).not.toContain(ENDPOINT);
    expect(shown).toContain('breaker open until');
    expect(shown).not.toContain(KEY);
    expect(shown).not.toContain(ENDPOINT);
  });

  it('reads a missing breaker file as a closed breaker and keeps the point states', () => {
    const state = readJevStateForHud(envFor(BREAKER_ENV), NOW);
    expect(state?.open).toBeUndefined();
    expect(state?.points.find((point) => point.name === 'content-rule-judge')?.state).toBe('active');
  });

  it('reads a corrupt breaker file as a closed breaker and keeps the point states', () => {
    writeBreakerFile('{not json');
    const env = envFor(BREAKER_ENV);
    expect(() => readJevStateForHud(env, NOW)).not.toThrow();
    const state = readJevStateForHud(env, NOW);
    expect(state?.open).toBeUndefined();
    expect(state?.points.find((point) => point.name === 'content-rule-judge')?.state).toBe('active');
  });

  it('reads a corrupt settings file without throwing', () => {
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), '{"env": ');
    expect(() => readJevStateForHud(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW)).not.toThrow();
    expect(readJevStateForHud(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW)).not.toBeNull();
  });

  it('reads the state without the log directory, so no git process runs', () => {
    // Without OMC_JEV_LOG_DIR the configuration would ask git for the project root; the HUD must not.
    const env: NodeJS.ProcessEnv = { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_BREAKER_DIR: join(dir, 'breaker') };
    expect(parseJevCore(env).apiKey).toBe(KEY);
    expect(readJevStateForHud(env, NOW)).not.toBeNull();
  });

  it('takes the external LLM ban from the project root the HUD passes, so a ban there turns the remote judgment off', () => {
    const root = join(dir, 'checkout');
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    // The user config directory is empty and the process directory holds no ban, so only the root file can turn the judgment off.
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT, XDG_CONFIG_HOME: join(dir, 'xdg') });
    expect(readJevStateForHud(env, NOW)).not.toBeNull();
    expect(readJevStateForHud(env, NOW, undefined, root)).toBeNull();
  });
});

describe('shared Jev state', () => {
  it('names the same points as omc jev status', () => {
    expect([...jevPointNames()].sort()).toEqual([...JEV_POINT_NAMES].sort());
  });

  it.each(['off', 'intent', 'all', 'all:active', 'intent:active,model-routing,delegation'])(
    'gives the HUD the same point states as omc jev status for OMC_JEV=%s',
    (omcJev) => {
      const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: omcJev });
      const status = collectJevStatus(env, NOW);
      const live = readJevLiveState(env, parseJevConfig(env), JEV_POINT_NAMES, NOW);
      expect(Object.fromEntries(live.points.map((point) => [point.name, point.state]))).toEqual(
        Object.fromEntries(status.points.map((point) => [point.name, point.state])),
      );
    },
  );
});
