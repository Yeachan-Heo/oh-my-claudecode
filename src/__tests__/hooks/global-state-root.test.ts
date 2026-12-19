import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getGlobalOmcStatePath, getGlobalOmcStateRoot } from '../../utils/paths.js';
import { getGlobalOmcStatePath as getHookStatePath, getGlobalOmcStateRoot as getHookStateRoot } from '../../../scripts/lib/global-state-root.mjs';

const ENV_NAMES = ['HOME', 'USERPROFILE', 'OMC_HOME', 'XDG_STATE_HOME'] as const;

function stubEnvFor(values: Partial<Record<(typeof ENV_NAMES)[number], string>>): void {
  for (const name of ENV_NAMES) {
    vi.stubEnv(name, values[name]);
  }
}

describe('global OMC state root parity (hook .mjs vs src/utils/paths.ts)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const home = mkdtempSync(join(tmpdir(), 'omc-state-root-home-'));
  const omcHome = mkdtempSync(join(tmpdir(), 'omc-state-root-omc-'));
  const xdgState = mkdtempSync(join(tmpdir(), 'omc-state-root-xdg-'));

  const scenarios: Array<[string, Partial<Record<(typeof ENV_NAMES)[number], string>>]> = [
    ['HOME only', { HOME: home }],
    ['OMC_HOME', { HOME: home, OMC_HOME: omcHome }],
    ['XDG_STATE_HOME', { HOME: home, XDG_STATE_HOME: xdgState }],
  ];

  for (const [label, env] of scenarios) {
    it(`matches the TS resolver when ${label} is set`, () => {
      stubEnvFor(env);

      expect(getHookStateRoot()).toBe(getGlobalOmcStateRoot());
      expect(getHookStatePath('star-reminder.json')).toBe(getGlobalOmcStatePath('star-reminder.json'));
    });
  }

  // Both resolvers read process.platform on each call, so the darwin and win32 branches can be run on any host.
  describe.each(['darwin', 'win32'] as const)('on %s', (platform) => {
    let original: PropertyDescriptor | undefined;

    beforeEach(() => {
      original = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform });
    });

    afterEach(() => {
      if (original) Object.defineProperty(process, 'platform', original);
    });

    it('keeps the state under the legacy home directory', () => {
      stubEnvFor({ HOME: home, XDG_STATE_HOME: xdgState });
      expect(getHookStateRoot()).toBe(join(home, '.omc', 'state'));
      expect(getHookStateRoot()).toBe(getGlobalOmcStateRoot());
    });

    it('takes the home directory the way the TS resolver does, USERPROFILE first on win32', () => {
      stubEnvFor({ HOME: home, USERPROFILE: omcHome });
      expect(getHookStateRoot()).toBe(getGlobalOmcStateRoot());
      expect(getHookStatePath('star-reminder.json')).toBe(getGlobalOmcStatePath('star-reminder.json'));
    });

    it('matches the TS resolver for OMC_HOME with surrounding whitespace', () => {
      stubEnvFor({ HOME: home, OMC_HOME: `  ${omcHome}  ` });
      expect(getHookStateRoot()).toBe(getGlobalOmcStateRoot());
      expect(getHookStateRoot()).toBe(join(omcHome, 'state'));
    });
  });

  it.skipIf(process.platform !== 'linux')('resolves to the documented Linux roots', () => {
    stubEnvFor({ HOME: home });
    expect(getHookStateRoot()).toBe(join(home, '.local', 'state', 'omc'));

    stubEnvFor({ HOME: home, OMC_HOME: omcHome });
    expect(getHookStateRoot()).toBe(join(omcHome, 'state'));
    expect(getHookStatePath('star-reminder.json')).toBe(join(omcHome, 'state', 'star-reminder.json'));

    stubEnvFor({ HOME: home, XDG_STATE_HOME: xdgState });
    expect(getHookStateRoot()).toBe(join(xdgState, 'omc'));
  });
});
