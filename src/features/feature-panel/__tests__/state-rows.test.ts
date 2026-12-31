import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gapsOf, missingNeeds, switchesOf, type NeedContext } from '../needs.js';
import { REGISTRY } from '../registry.js';
import { applyChangesWith, defaultDeps, loadBundlePanelWith, loadPanelWith, withoutOldSessionValues, type PanelDeps } from '../panel.js';
import type { FeatureEntry, FeatureView, Gap, Need, PanelModel, Registry } from '../types.js';

// One test per row of the tables in part 5 of the plan (state and switches). Each expected value comes from running the code.

const SESSION_NOTE = 'This session still holds an earlier value; start a new session. If your shell sets it, change it there.';

let root: string;
let config: string;
let project: string;
let home: string;
let saved: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-state-rows-'));
  config = join(root, 'claude');
  project = join(root, 'project');
  home = join(root, 'home');
  for (const dir of [config, project, home]) mkdirSync(dir, { recursive: true });
  saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
});

afterEach(() => {
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved;
  rmSync(root, { recursive: true, force: true });
});

/** The deps of a panel read: the given shell values, this sandbox's project and home. CLAUDECODE is set only when the test gives it. */
function depsWith(env: Record<string, string>): PanelDeps {
  return { ...defaultDeps(), env, cwd: project, home };
}

function writeUserEnv(env: Record<string, string>): void {
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ env }));
}

function userEnv(): Record<string, string> {
  return JSON.parse(readFileSync(join(config, 'settings.json'), 'utf8')).env;
}

function writeProjectEnv(env: Record<string, string>): void {
  mkdirSync(join(project, '.claude'), { recursive: true });
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env }));
}

function featureOf(model: PanelModel, id: string): FeatureView {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`no view for ${id}`);
  return view;
}

function gapOf(view: FeatureView, text: string): Gap {
  const gap = view.gaps.find((candidate) => candidate.text === text);
  if (gap === undefined) throw new Error(`no gap "${text}" in ${view.id}`);
  return gap;
}

describe('part 5: state in a Claude Code session (CLAUDECODE=1)', () => {
  it('shell value with no file value: off, enable writes it to settings.json, the note says so', async () => {
    writeUserEnv({});
    const deps = depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' });
    const before = featureOf(loadBundlePanelWith(deps), 'telegram');
    expect(before.state).toBe('off');
    expect(before.oldInSession).toBe(true);
    expect(before.note).toBe(SESSION_NOTE);
    const [result] = await applyChangesWith(withoutOldSessionValues(deps).deps, [
      { target: { feature: 'telegram' }, to: 'on', expected: before.revision },
    ]);
    expect(result.status).toBe('changed');
    expect(userEnv()).toEqual({ OMC_TELEGRAM: '1' });
  });

  it('shell value equal to the file: disable drops it from the view, enable brings it back', async () => {
    writeUserEnv({ OMC_TELEGRAM: '1' });
    const deps = depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' });
    const on = featureOf(loadBundlePanelWith(deps), 'telegram');
    expect(on.state).toBe('on');
    expect(on.source).toBe('shell');

    const [off] = await applyChangesWith(withoutOldSessionValues(deps).deps, [
      { target: { feature: 'telegram' }, to: 'off', expected: on.revision },
    ]);
    expect(off.status).toBe('changed');
    // The file keeps a value: disable writes the off value, it does not remove the entry.
    expect(userEnv()).toEqual({ OMC_TELEGRAM: '0' });
    const afterOff = featureOf(loadBundlePanelWith(deps), 'telegram');
    expect(afterOff.state).toBe('off');
    expect(afterOff.source).toBe('settings');
    expect(afterOff.oldInSession).toBe(true);

    const [on2] = await applyChangesWith(withoutOldSessionValues(deps).deps, [
      { target: { feature: 'telegram' }, to: 'on', expected: afterOff.revision },
    ]);
    expect(on2.status).toBe('changed');
    expect(userEnv()).toEqual({ OMC_TELEGRAM: '1' });
    const back = featureOf(loadBundlePanelWith(deps), 'telegram');
    expect(back.state).toBe('on');
    expect(back.source).toBe('shell');
  });

  it('shell list value with a file list: enable adds the item to the file list, not to the shell list', async () => {
    writeUserEnv({ OMC_ENABLE_TOOLS: 'mem,sqlite' });
    const deps = depsWith({ CLAUDECODE: '1', OMC_ENABLE_TOOLS: 'mem' });
    const view = featureOf(loadBundlePanelWith(deps), 'tools-jq');
    const [result] = await applyChangesWith(withoutOldSessionValues(deps).deps, [
      { target: { feature: 'tools-jq' }, to: 'on', expected: view.revision },
    ]);
    expect(result.status).toBe('changed');
    expect(userEnv()).toEqual({ OMC_ENABLE_TOOLS: 'mem,sqlite,jq' });
  });

  it('project and shell hold 1, no user value: the project file decides, held says so', () => {
    writeUserEnv({});
    writeProjectEnv({ OMC_TELEGRAM: '1' });
    const view = featureOf(loadBundlePanelWith(depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' })), 'telegram');
    expect(view.state).toBe('on');
    expect(view.source).toBe('project');
    expect(view.held).toBe('.claude/settings.json sets it; change it there.');
  });

  it('a shell value that the project file holds too is not an earlier value, so it is not marked old', () => {
    writeUserEnv({});
    writeProjectEnv({ OMC_TELEGRAM: '1' });
    const view = featureOf(loadBundlePanelWith(depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' })), 'telegram');
    expect(view.oldInSession).toBeUndefined();
    expect(view.note ?? '').not.toContain('still holds an earlier value');
    expect(view.held).toBe('.claude/settings.json sets it; change it there.');
  });

  it('a shell value that the project file holds with another value is an earlier value, so it is marked old', () => {
    writeUserEnv({});
    writeProjectEnv({ OMC_TELEGRAM: '0' });
    const view = featureOf(loadBundlePanelWith(depsWith({ CLAUDECODE: '1', OMC_TELEGRAM: '1' })), 'telegram');
    expect(view.oldInSession).toBe(true);
    expect(view.note).toContain(SESSION_NOTE);
  });

  it('a project file does not hold a switch that only the omc commands read, nor an option of such a feature', async () => {
    writeUserEnv({});
    writeProjectEnv({ OMC_CODEX_DISCOVERY: '0', OMC_GRAPH_REPAIR_TORN_WAL: '1', OMC_TELEGRAM: '0' });
    const deps = depsWith({});
    const model = loadPanelWith(deps);
    const view = featureOf(model, 'codex-discovery');
    expect(view.held).toBeUndefined();
    const option = model.features.flatMap((feature) => feature.settings).find((setting) => setting.name === 'OMC_GRAPH_REPAIR_TORN_WAL');
    expect(option?.control).toBeDefined();
    expect(option?.control?.held).toBeUndefined();
    expect(featureOf(model, 'telegram').held).toBe('.claude/settings.json sets it; change it there.');
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'codex-discovery' }, to: 'on', expected: view.revision }]);
    expect(result.status).toBe('changed');
    expect(featureOf(loadPanelWith(deps), 'codex-discovery').state).toBe('on');
  });

  it('the same shell value outside a Claude Code session: on from the shell, nothing is written', () => {
    writeUserEnv({});
    const view = featureOf(loadBundlePanelWith(depsWith({ OMC_TELEGRAM: '1' })), 'telegram');
    expect(view.state).toBe('on');
    expect(view.source).toBe('shell');
    expect(view.oldInSession).toBeUndefined();
    expect(userEnv()).toEqual({});
  });
});

describe('part 5: switches of a need (switchesOf)', () => {
  it('an env need with a value: the option that turns on for that value', () => {
    expect(switchesOf({ kind: 'env', anyOf: ['OMC_REPLY_ROUTES'], values: { OMC_REPLY_ROUTES: '1' } }, REGISTRY)).toEqual([
      'option:OMC_REPLY_ROUTES',
    ]);
  });

  it('an env need of five chat features: each feature is a switch', () => {
    const eventWatch = REGISTRY.features
      .find((feature) => feature.id === 'event-watch')
      ?.needs.find((need): need is Extract<Need, { kind: 'env' }> => need.kind === 'env');
    expect(eventWatch).toBeDefined();
    expect(switchesOf(eventWatch!, REGISTRY)).toEqual(['telegram', 'discord', 'slack', 'feishu', 'webhook']);
  });

  it('an env need whose name is a value the user types: no switch, so empty', () => {
    expect(switchesOf({ kind: 'env', anyOf: ['OMC_EMAIL_AUTHSERV_ID', 'OMC_EMAIL_TRUST_FROM'] }, REGISTRY)).toEqual([]);
  });

  it('an env need of three home assistant values, two of them only values: empty', () => {
    expect(
      switchesOf(
        {
          kind: 'env',
          anyOf: ['OMC_HA_WATCH_DOMAINS', 'OMC_HA_WATCH_ENTITIES', 'OMC_HA_WATCH_ALL'],
          values: { OMC_HA_WATCH_ALL: '1' },
        },
        REGISTRY,
      ),
    ).toEqual([]);
  });
});

describe('part 5: kind of a gap (missing, unchecked, switch)', () => {
  // PATH without tmux, herdr, git or himalaya, so the program gaps are the ones of the plan.
  const noPrograms = (): PanelDeps => ({ ...defaultDeps(), env: { PATH: '/nonexistent-dir' }, cwd: project, home });

  it('a program that is not on PATH is missing', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'reply-enabled');
    expect(gapOf(view, 'tmux or herdr is not on PATH.').kind).toBe('missing');
  });

  it('a command the panel cannot see running is unchecked', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'event-watch');
    expect(gapOf(view, 'Run `omc event-watch start`; the panel cannot see whether it is running.').kind).toBe('unchecked');
  });

  it('reply listening that is off is a switch, to reply-enabled', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'dingtalk');
    const gap = gapOf(view, 'Turn on reply listening: set OMC_REPLY_ENABLED=true or notifications.reply.enabled.');
    expect(gap.kind).toBe('switch');
    expect(gap.anyOf).toEqual(['reply-enabled']);
  });

  it('an env need whose names are not switches is missing', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'email');
    expect(gapOf(view, 'Set OMC_EMAIL_AUTHSERV_ID or OMC_EMAIL_TRUST_FROM=1.').kind).toBe('missing');
  });

  it('a feature that needs a feature the user switches by hand, with no variable, is unchecked', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'provider-model-catalog');
    const gap = gapOf(view, 'Turn on provider-workers first; the panel cannot see whether it is on.');
    expect(gap.kind).toBe('unchecked');
    expect(view.state).toBe('off');
  });

  it('the outage fallback needs a session of an account pool: unchecked without the variable, and no gap with it on', () => {
    expect(featureOf(loadPanelWith(noPrograms()), 'provider-outage-fallback').gaps.map((gap) => gap.kind)).toEqual(['unchecked']);
    expect(featureOf(loadPanelWith(depsWith({ OMC_ACCOUNT_POOL: '1' })), 'provider-outage-fallback').gaps).toEqual([]);
  });

  it('the accounts of helper agents name the launcher that records roles, also in an account-pool session', () => {
    for (const deps of [noPrograms(), depsWith({ OMC_ACCOUNT_POOL: '1' })]) {
      const text = JSON.stringify(featureOf(loadPanelWith(deps), 'provider-agent-roles').gaps);
      expect(text).toContain('provider-launch.cjs --settings');
      expect(text).not.toContain('provider-accounts-launch.cjs');
    }
  });

  it('a feature with two such needs gives one unchecked gap for each', () => {
    const view = featureOf(loadPanelWith(noPrograms()), 'provider-translated-main');
    expect(gapOf(view, 'Turn on provider-workers first; the panel cannot see whether it is on.').kind).toBe('unchecked');
    expect(gapOf(view, 'Turn on provider-proxy first; the panel cannot see whether it is on.').kind).toBe('unchecked');
  });
});

describe('part 5: a feature need on a feature the panel cannot see (gapsOf)', () => {
  // provider-workers is switched by hand with no variable, so the panel reads no state for it. The other features of this
  // registry are the cases the rule must keep apart: a switch the panel reads, and a manual switch that has a variable.
  const byHand = REGISTRY.features.find((feature) => feature.id === 'provider-workers')!;
  const registry: Registry = {
    ...REGISTRY,
    features: [
      byHand,
      { ...byHand, id: 'env-off', switch: { kind: 'env', env: 'OMC_TEST_ENV_OFF', on: '1', off: '0' } },
      { ...byHand, id: 'by-hand-env', switch: { kind: 'manual', env: 'OMC_TEST_BY_HAND', howTo: 'Set OMC_TEST_BY_HAND in your shell.' } },
    ],
  };
  const context = (overrides: Partial<NeedContext> = {}): NeedContext => ({
    envValue: () => undefined,
    processEnv: { PATH: '/nonexistent-dir' },
    featureOn: () => false,
    config: () => ({ ok: true, present: false }),
    ...overrides,
  });

  it('a feature the user switches by hand, with no variable, is unchecked and blocks nothing', () => {
    const need: Need = { kind: 'feature', anyOf: ['provider-workers'] };
    expect(gapsOf(need, context(), registry)).toEqual([
      { kind: 'unchecked', text: 'Turn on provider-workers first; the panel cannot see whether it is on.' },
    ]);
  });

  it('one checkable feature among the names keeps the need a switch, as before', () => {
    const need: Need = { kind: 'feature', anyOf: ['provider-workers', 'env-off'] };
    expect(gapsOf(need, context(), registry)).toEqual([
      { kind: 'switch', text: 'Turn on provider-workers or env-off first.', anyOf: ['provider-workers', 'env-off'] },
    ]);
  });

  it('a manual feature with a variable is checkable, so a need on it is a switch', () => {
    const need: Need = { kind: 'feature', anyOf: ['by-hand-env'] };
    expect(gapsOf(need, context(), registry)).toEqual([{ kind: 'switch', text: 'Turn on by-hand-env first.', anyOf: ['by-hand-env'] }]);
  });

  it('a need on a feature that is on gives no gap', () => {
    const need: Need = { kind: 'feature', anyOf: ['provider-workers'] };
    expect(gapsOf(need, context({ featureOn: (id) => id === 'provider-workers' }), registry)).toEqual([]);
  });

  it('missingNeeds gives the sentence of the unchecked gap', () => {
    const need: Need = { kind: 'feature', anyOf: ['provider-workers'] };
    expect(missingNeeds([need], context(), registry)).toEqual([
      'Turn on provider-workers first; the panel cannot see whether it is on.',
    ]);
  });

  // `requires` of a feature with the given needs, read through the panel with a registry that holds that feature and `others`.
  function requiresOf(needs: Need[], shell: Record<string, string>, others: string[] = []): string[][] {
    const base = REGISTRY.features.find((feature) => feature.id === 'provider-workers')!;
    const dependent: FeatureEntry = { ...base, id: 'mixed-dependent', needs };
    const view = loadPanelWith({ ...depsWith(shell), registry: { ...REGISTRY, features: [dependent, ...REGISTRY.features.filter((feature) => others.includes(feature.id))] } }).features.find(
      (feature) => feature.id === 'mixed-dependent',
    );
    return view!.requires;
  }

  it('requires: a need of features alone is one list of its features', () => {
    expect(requiresOf([{ kind: 'any', of: [{ kind: 'feature', anyOf: ['plain-helper'] }, { kind: 'feature', anyOf: ['other-helper'] }] }], {})).toEqual([
      ['plain-helper', 'other-helper'],
    ]);
  });

  it('requires: a variable that another feature switches names that feature, and a variable of no feature names none', () => {
    const need: Need = { kind: 'env', anyOf: ['OMC_AUTO_CHECKPOINT'] };
    expect(requiresOf([need], { OMC_AUTO_CHECKPOINT: '1' }, ['auto-checkpoint'])).toEqual([['auto-checkpoint']]);
    expect(requiresOf([{ kind: 'env', anyOf: ['OMC_TEST_KEY'] }], { OMC_TEST_KEY: '1' }, ['auto-checkpoint'])).toEqual([]);
  });

  it('requires: a mixed need keeps its features while the other member is unmet, so turning them off stops the feature', () => {
    const need: Need = { kind: 'any', of: [{ kind: 'feature', anyOf: ['plain-helper'] }, { kind: 'env', anyOf: ['OMC_TEST_KEY'] }] };
    expect(requiresOf([need], {})).toEqual([['plain-helper']]);
  });

  it('requires: a mixed need gives nothing while its other member holds, so turning the features off keeps it working', () => {
    const need: Need = { kind: 'any', of: [{ kind: 'feature', anyOf: ['plain-helper'] }, { kind: 'env', anyOf: ['OMC_TEST_KEY'] }] };
    expect(requiresOf([need], { OMC_TEST_KEY: '1' })).toEqual([]);
  });
});

describe('notifications.enabled need: the file state is read through the context, not from the home directory', () => {
  const need: Need = { kind: 'config', file: 'omc-config', path: 'notifications.enabled' };
  // A context whose config reads come from `values`; a key that is not in it is absent. `primaryOk` false makes every read fail.
  const withConfig = (values: Record<string, unknown>, primaryOk = true, profile?: string): NeedContext => ({
    envValue: (name) => (name === 'OMC_NOTIFY_PROFILE' ? profile : undefined),
    processEnv: { PATH: '/nonexistent-dir' },
    featureOn: () => false,
    config: (_file, path) => {
      if (!primaryOk) return { ok: false, problem: 'unreadable' } as never;
      return path in values ? ({ ok: true, present: true, value: values[path] } as never) : ({ ok: true, present: false } as never);
    },
  });

  it('an enabled profile that is not named meets nothing: the section is the key to set, and the profile is named as a way', () => {
    writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: false } }));
    const given = withConfig({ notifications: { enabled: false }, notificationProfiles: { desk: { enabled: true } } });
    expect(missingNeeds([need], given, REGISTRY)).toEqual([
      'Set notifications.enabled to true in the config file, or name an enabled profile in OMC_NOTIFY_PROFILE: desk.',
    ]);
  });

  it('a named profile that is enabled meets the need, whatever the section says', () => {
    const given = withConfig({ notifications: { enabled: false }, notificationProfiles: { desk: { enabled: true } } }, true, 'desk');
    expect(missingNeeds([need], given, REGISTRY)).toEqual([]);
  });

  it('a named profile that is not enabled gives its own key, even with the section on', () => {
    const given = withConfig({ notifications: { enabled: true }, notificationProfiles: { work: { enabled: false } } }, true, 'work');
    expect(missingNeeds([need], given, REGISTRY)).toEqual(['Set notificationProfiles.work.enabled to true in the config file.']);
  });

  it('a name that the file does not hold falls through to the section', () => {
    expect(missingNeeds([need], withConfig({ notifications: { enabled: true } }, true, 'ghost'), REGISTRY)).toEqual([]);
    expect(missingNeeds([need], withConfig({ notifications: { enabled: false } }, true, 'ghost'), REGISTRY)).toEqual([
      'Set notifications.enabled to true in the config file.',
    ]);
  });

  it('a section on in the given context meets the need, although the file in the home directory says off', () => {
    writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: false } }));
    expect(missingNeeds([need], withConfig({ notifications: { enabled: true } }), REGISTRY)).toEqual([]);
  });

  it('everything off in the given context names the section key only, although the home directory file is on', () => {
    writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: true } }));
    const given = withConfig({ notifications: { enabled: false }, notificationProfiles: { desk: { enabled: false }, phone: { enabled: false } } });
    expect(missingNeeds([need], given, REGISTRY)).toEqual(['Set notifications.enabled to true in the config file.']);
  });

  it('no section and no profiles in the given context: the environment alone meets the need, as before', () => {
    expect(missingNeeds([need], withConfig({}), REGISTRY)).toEqual([]);
  });

  it('no section and no profiles, with blockRequired: the key is missing, as before', () => {
    const blocking: Need = { kind: 'config', file: 'omc-config', path: 'notifications.enabled', blockRequired: true };
    expect(missingNeeds([blocking], withConfig({}), REGISTRY)).toEqual(['Set notifications.enabled in the config file.']);
  });

  it('no section, an enabled profile that is not named, with blockRequired: the key is missing, and the profile is named as a way', () => {
    const blocking: Need = { kind: 'config', file: 'omc-config', path: 'notifications.enabled', blockRequired: true };
    expect(missingNeeds([blocking], withConfig({ notificationProfiles: { desk: { enabled: true } } }), REGISTRY)).toEqual([
      'Set notifications.enabled in the config file, or name an enabled profile in OMC_NOTIFY_PROFILE: desk.',
    ]);
  });

  it('no section, an enabled profile that is not named, without blockRequired: the environment alone meets the need', () => {
    expect(missingNeeds([need], withConfig({ notificationProfiles: { desk: { enabled: true } } }), REGISTRY)).toEqual([]);
  });

  it('an unreadable file gives the cannot-be-read sentence, not a state', () => {
    expect(missingNeeds([need], withConfig({ notifications: { enabled: true } }, false), REGISTRY)).toEqual([
      'The config key notifications.enabled cannot be read.',
    ]);
  });

  it('a section off with a legacy stopHookCallbacks entry on: the legacy block does not meet the need, so the section is the one to set', () => {
    const given = withConfig({ notifications: { enabled: false }, stopHookCallbacks: { telegram: { enabled: true } } });
    expect(missingNeeds([need], given, REGISTRY)).toEqual(['Set notifications.enabled to true in the config file.']);
  });

  it('a file that is not valid JSON, with a comment, gives the not-valid-JSON sentence, not the values the context reads', () => {
    writeFileSync(join(config, '.omc-config.json'), '{\n  // kept by hand\n  "notifications": { "enabled": true }\n}\n');
    expect(missingNeeds([need], withConfig({ notifications: { enabled: true } }), REGISTRY)).toEqual([
      'The config file .omc-config.json is not valid JSON, so OMC does not read it: remove comments and trailing commas.',
    ]);
  });
});

describe('a tool group that the old OMC_DISABLE_TOOLS of the session names', () => {
  it('gets the note to start a new session, since the session still holds the earlier value', () => {
    writeUserEnv({ OMC_ENABLE_TOOLS: 'homeassistant' });
    const view = featureOf(loadBundlePanelWith(depsWith({ CLAUDECODE: '1', OMC_DISABLE_TOOLS: 'homeassistant' })), 'tools-homeassistant');
    expect(view.oldInSession).toBe(true);
    expect(view.note).toContain(SESSION_NOTE);
  });

  it('gets no note for a tool group that the old OMC_DISABLE_TOOLS does not name', () => {
    writeUserEnv({ OMC_ENABLE_TOOLS: 'mem,hindsight' });
    const model = loadBundlePanelWith(depsWith({ CLAUDECODE: '1', OMC_DISABLE_TOOLS: 'hindsight' }));
    expect(featureOf(model, 'tools-mem').oldInSession).toBeUndefined();
    expect(featureOf(model, 'tools-mem').note).toBeUndefined();
    expect(featureOf(model, 'tools-hindsight')).toMatchObject({ oldInSession: true });
  });
});
