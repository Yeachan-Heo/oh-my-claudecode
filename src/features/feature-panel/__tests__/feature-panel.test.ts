import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAdapterActivated, platformAdapter, platformSwitchName } from '../../../notifications/platforms/registry.js';
import { getUserConfigPath } from '../../../utils/paths.js';
import { ADAPTERS } from '../adapters/index.js';
import { FEATURE_REGISTRY, REGISTRY, buildRegistry, loadedBySettings, variableOf } from '../registry.js';
import { UMBRELLA_SWITCHES } from '../../../../scripts/lib/memory-switch.cjs';
import { guide as memoryGuide } from '../guides/memory-1.js';
import { MEMORY_READER_OF } from '../readers.js';
import { applyChangesWith, keepersOf, loadPanelWith, type PanelDeps } from '../panel.js';
import type { FeatureEntry, FeatureView, GroupFile, SettingEntry, Source, ViewState } from '../types.js';

// The reader's answer is set by each test. `null` means the reader does not know.
const reader = vi.hoisted(() => ({ answer: null as null | { on: boolean; source: Source } }));

vi.mock('../readers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../readers.js')>();
  return { ...actual, READERS: { ...actual.READERS, AUTO_MEMORY: () => reader.answer } };
});

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');

const CODE_FILE = /\.(ts|tsx|mjs|cjs|js)$/;
// The shell scripts of a skill are code: a switch named in one counts as a literal read, like a source file.
const SHELL_FILE = /\.sh$/;
// The SKILL.md files are documentation. A switch counts there only when the agent reads it, with printenv or a shell expansion,
// so their text is kept apart in skillTexts and matched by a read pattern, not by the bare name.
const SKILL_DOC = /\.md$/;

// Source files that production code is made of: tests and this feature's own files do not count.
function productionFiles(dir: string, accepted: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['__tests__', 'tests', 'feature-panel'].includes(entry.name) ? [] : productionFiles(path, accepted);
    }
    if (entry.name.includes('.test.')) return [];
    return accepted.test(entry.name) ? [path] : [];
  });
}

function sampleFeature(id: string, env: string | undefined): FeatureEntry {
  return {
    id,
    group: 'code',
    title: id,
    summary: id,
    switch: env === undefined ? { kind: 'manual', howTo: 'set it by hand' } : { kind: 'env', env, on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  };
}

const sampleFiles = (features: FeatureEntry[]): GroupFile[] => [{ features, settings: [], internal: [] }];

describe('feature registry', () => {
  it('names only switches that production code reads as literals in src/, scripts/ or skills/', () => {
    const sources = [
      ...['src', 'scripts'].flatMap((dir) => productionFiles(join(REPO_ROOT, dir), CODE_FILE)),
      ...productionFiles(join(REPO_ROOT, 'skills'), SHELL_FILE),
    ].map((file) => readFileSync(file, 'utf8'));
    const skillTexts = productionFiles(join(REPO_ROOT, 'skills'), SKILL_DOC).map((file) => readFileSync(file, 'utf8'));
    const platformIds: string[] = [];
    for (const feature of FEATURE_REGISTRY) {
      const env = variableOf(feature.switch);
      if (env === undefined) {
        // A command or a manual switch may name no variable; an env or list switch must name one, so it is never searched as "undefined".
        if (feature.switch.kind === 'env' || feature.switch.kind === 'list') {
          throw new Error(`${feature.id}: the switch names no variable`);
        }
        continue;
      }
      // A platform's switch is OMC_<ID>, read by isAdapterActivated through platformSwitchName, not as a literal: it is checked there.
      if (platformAdapter(feature.id) !== undefined && env === platformSwitchName(feature.id)) {
        // The variable must change the answer: on with it, off without it.
        const switchedOn = isAdapterActivated(feature.id, { [env]: '1' });
        const switchedOff = isAdapterActivated(feature.id, {});
        expect(switchedOn !== switchedOff, env).toBe(true);
        expect(switchedOn, env).toBe(true);
        platformIds.push(feature.id);
        continue;
      }
      const literal = new RegExp(`\\b${env}\\b`);
      // A SKILL.md reads the switch as `printenv ENV`, `$ENV` or `${ENV`; a bare mention in the text does not count.
      const skillRead = new RegExp(`(?:printenv\\s+|\\$\\{?)${env}\\b`);
      expect(
        sources.some((text) => literal.test(text)) || skillTexts.some((text) => skillRead.test(text)),
        env,
      ).toBe(true);
    }
    // Without a platform in the loop, the comparison above checks nothing.
    expect(platformIds.length).toBeGreaterThan(0);
  }, 120_000);

  it('has unique ids, and distinct on and off values for each env switch', () => {
    expect(new Set(FEATURE_REGISTRY.map((feature) => feature.id)).size).toBe(FEATURE_REGISTRY.length);
    for (const feature of FEATURE_REGISTRY) {
      if (feature.switch.kind === 'env') expect(feature.switch.on).not.toBe(feature.switch.off);
    }
  });

  it('refuses a duplicate feature id, naming it', () => {
    expect(() => buildRegistry(sampleFiles([sampleFeature('a', 'OMC_A'), sampleFeature('a', 'OMC_B')]))).toThrow(
      'duplicate feature id: a',
    );
  });

  it('refuses a duplicate variable, naming both owners, but allows list items that share one', () => {
    expect(() => buildRegistry(sampleFiles([sampleFeature('a', 'OMC_A'), sampleFeature('b', 'OMC_A')]))).toThrow(
      'duplicate variable OMC_A: feature a and feature b both use it',
    );
    const list = (id: string, item: string): FeatureEntry => ({
      ...sampleFeature(id, undefined),
      switch: { kind: 'list', env: 'OMC_ENABLE_TOOLS', item },
    });
    expect(buildRegistry(sampleFiles([list('t-a', 'a'), list('t-b', 'b')])).features).toHaveLength(2);
  });
});

describe('autopilot descriptions match what the skill and the hooks do', () => {
  it('names the user config file in the config directory of each platform, as the skill does', () => {
    const entry = FEATURE_REGISTRY.find((feature) => feature.id === 'autopilot-settings');
    expect(JSON.stringify(entry?.switch)).toContain('$XDG_CONFIG_HOME');
    expect(JSON.stringify(entry?.switch)).toContain('%APPDATA% on Windows');
  });

  it('says that a named --workflow run ignores the pause keys', () => {
    for (const name of ['omc-jsonc:autopilot.pauseAfterExpansion', 'omc-jsonc:autopilot.pauseAfterPlanning']) {
      const option = REGISTRY.settings.find((setting) => setting.name === name);
      expect(option, name).toBeDefined();
      expect(JSON.stringify(option), name).toContain('A named --workflow run');
    }
  });
});

describe('session readers of a feature: a script that Claude runs reads its variable from settings.json too', () => {
  it('declares OMC_GH_WEB_COOKIE_FILE as read by the session, since the upload script Claude runs reads it', () => {
    const entry = FEATURE_REGISTRY.find((feature) => feature.id === 'pr-evidence-upload');
    expect(entry?.needs).toEqual([{ kind: 'env', anyOf: ['OMC_GH_WEB_COOKIE_FILE'], readBy: 'session' }]);
  });
});

describe('surface of a switch: an omc command reads settings.json and the shell, not the project files', () => {
  const surfaceFeature = (id: string, env: string, surface: FeatureEntry['surface']): FeatureEntry => ({
    ...sampleFeature(id, env),
    surface,
    whenUnset: { state: 'off' },
  });
  const registry = buildRegistry(
    sampleFiles([surfaceFeature('cli-only', 'OMC_CLI_ONLY', 'cli'), surfaceFeature('both-kinds', 'OMC_BOTH', 'both')]),
  );

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-surface-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  /** The project settings.json of the working directory: omc commands must not read it. */
  const writeProject = (env: Record<string, string>): void =>
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env }));
  const writeUser = (env: Record<string, string>): void =>
    writeFileSync(join(home, 'claude', 'settings.json'), JSON.stringify({ env }));
  const viewOf = (id: string): FeatureView => {
    const view = loadPanelWith({ registry, env: {}, cwd: home, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === id,
    );
    if (view === undefined) throw new Error(`no view for ${id}`);
    return view;
  };

  it('a cli feature does not take a value that only the project file sets', () => {
    writeProject({ OMC_CLI_ONLY: '1' });
    expect(viewOf('cli-only')).toMatchObject({ state: 'off', source: 'default' });
  });

  it('a cli feature takes its value from the user settings.json', () => {
    writeUser({ OMC_CLI_ONLY: '1' });
    expect(viewOf('cli-only')).toMatchObject({ state: 'on', source: 'settings' });
  });

  it('a both feature takes the project value and notes that omc commands do not read it', () => {
    writeProject({ OMC_BOTH: '1' });
    const view = viewOf('both-kinds');
    expect(view).toMatchObject({ state: 'on', source: 'project' });
    expect(view.note).toContain('do not read the project settings file');
  });

  it('a both feature without a project value has no such note', () => {
    writeUser({ OMC_BOTH: '1' });
    const view = viewOf('both-kinds');
    expect(view).toMatchObject({ state: 'on', source: 'settings' });
    expect(view.note).toBeUndefined();
  });

  it('notes an env need inside an any that only settings.json meets', () => {
    writeUser({ OMC_ANY_NEED: 'secret-value-any-4c1e' });
    const feature: FeatureEntry = {
      ...surfaceFeature('both-any', 'OMC_BOTH_ANY', 'both'),
      needs: [{ kind: 'any', of: [{ kind: 'env', anyOf: ['OMC_ANY_NEED'] }] }],
    };
    const view = loadPanelWith({ registry: buildRegistry(sampleFiles([feature])), env: {}, cwd: home, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === 'both-any',
    );
    expect(view?.note).toBe('Commands in a plain shell do not see OMC_ANY_NEED; set it in the shell too.');
    expect(JSON.stringify(view)).not.toContain('secret-value-any-4c1e');
  });

  /** The note of a `both` feature under the given feature, read with the user settings.json only. */
  const noteOf = (feature: FeatureEntry): string | undefined =>
    loadPanelWith({ registry: buildRegistry(sampleFiles([feature])), env: {}, cwd: home, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === feature.id,
    )?.note;

  it('names every variable that a needs of a both feature meets only in settings.json', () => {
    writeUser({ OMC_TWO_NEEDS: '1', OMC_NEED_A: 'a-value', OMC_NEED_B: 'b-value' });
    const feature: FeatureEntry = {
      ...surfaceFeature('both-two-needs', 'OMC_TWO_NEEDS', 'both'),
      needs: [
        { kind: 'env', anyOf: ['OMC_NEED_A'] },
        { kind: 'env', anyOf: ['OMC_NEED_B'] },
      ],
    };
    expect(noteOf(feature)).toBe('Commands in a plain shell do not see OMC_NEED_A and OMC_NEED_B; set them in the shell too.');
  });

  it('names every variable of one anyOf that only settings.json sets', () => {
    writeUser({ OMC_ONE_OF: '1', OMC_NEED_A: 'a-value', OMC_NEED_B: 'b-value' });
    const feature: FeatureEntry = {
      ...surfaceFeature('both-one-of', 'OMC_ONE_OF', 'both'),
      needs: [{ kind: 'env', anyOf: ['OMC_NEED_A', 'OMC_NEED_B'] }],
    };
    expect(noteOf(feature)).toBe('Commands in a plain shell do not see OMC_NEED_A and OMC_NEED_B; set them in the shell too.');
  });
});

describe('state of a switch whose reader may not know', () => {
  const readerFeature = (id: string, env: string, whenUnset: 'on' | 'off'): FeatureEntry => ({
    ...sampleFeature(id, env),
    whenUnset: { state: whenUnset },
    reader: 'AUTO_MEMORY',
  });
  const registry = buildRegistry(
    sampleFiles([readerFeature('reader-on', 'OMC_READER_ON', 'on'), readerFeature('reader-off', 'OMC_READER_OFF', 'off')]),
  );

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-reader-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    reader.answer = null;
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const deps = (): PanelDeps => ({ registry, env: {}, cwd: home, home, adapters: ADAPTERS });
  const viewOf = (id: string): FeatureView => {
    const view = loadPanelWith(deps()).features.find((candidate) => candidate.id === id);
    if (view === undefined) throw new Error(`no view for ${id}`);
    return view;
  };

  it('takes the state from whenUnset when the reader answers null, not from off', () => {
    reader.answer = null;
    expect(viewOf('reader-on')).toMatchObject({ state: 'on', source: 'default' });
    expect(viewOf('reader-off')).toMatchObject({ state: 'off', source: 'default' });
  });

  it('takes the state from the reader answer when it gives one', () => {
    reader.answer = { on: false, source: 'other-file' };
    expect(viewOf('reader-on')).toMatchObject({ state: 'off', source: 'other-file' });

    reader.answer = { on: true, source: 'other-file' };
    expect(viewOf('reader-off')).toMatchObject({ state: 'on', source: 'other-file' });
  });
});

describe('a settings.json value counts for omc only when omc loads that value', () => {
  const owner: FeatureEntry = { ...sampleFeature('owner', 'OMC_LOADED_SWITCH'), surface: 'cli' };
  const registry = buildRegistry(sampleFiles([owner]));

  it('loads a value the registry knows, and not one it does not know', () => {
    expect(loadedBySettings(registry, 'OMC_LOADED_SWITCH', '1')).toBe(true);
    expect(loadedBySettings(registry, 'OMC_LOADED_SWITCH', 'yes')).toBe(false);
  });
});

describe('a value that a session need reads by the session', () => {
  const sessionReader: FeatureEntry = {
    ...sampleFeature('session-reader', 'OMC_SESSION_SWITCH'),
    surface: 'cli',
    needs: [{ kind: 'env', anyOf: ['OMC_SESSION_VALUE'], readBy: 'session' }],
  };
  const value: SettingEntry = { kind: 'value', name: 'OMC_SESSION_VALUE', feature: 'session-reader' };
  const registry = buildRegistry([{ features: [sessionReader], settings: [value], internal: [] }]);

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-session-value-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  it('is shown as set when only the project file holds it', () => {
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_SESSION_VALUE: 'x' } }));
    const view = loadPanelWith({ registry, env: {}, cwd: home, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === 'session-reader',
    );
    expect(view?.settings).toContainEqual(expect.objectContaining({ name: 'OMC_SESSION_VALUE', isSet: true }));
  });
});

describe('a list item that OMC_DISABLE_TOOLS names', () => {
  const tool: FeatureEntry = {
    ...sampleFeature('disabled-tool', undefined),
    switch: { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'web' },
  };
  const registry = buildRegistry(sampleFiles([tool]));

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-disabled-tool-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  it('is off with the note, and the panel may still write it', () => {
    const view = loadPanelWith({ registry, env: { OMC_DISABLE_TOOLS: 'web' }, cwd: home, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === 'disabled-tool',
    );
    expect(view).toMatchObject({ state: 'off', canToggle: true, note: 'Turned off by OMC_DISABLE_TOOLS.' });
  });
});

describe('a command switch whose variable holds a value the registry does not know', () => {
  const command: FeatureEntry = {
    ...sampleFeature('command-feature', undefined),
    switch: { kind: 'command', adapter: 'policy', env: { env: 'OMC_COMMAND_FEATURE', on: '1', off: '0' } },
  };
  const registry = buildRegistry(sampleFiles([command]));
  const adapters = {
    ...ADAPTERS,
    policy: { read: () => ({ state: 'on' as const }), apply: async () => ({ ok: true, message: '' }) },
  };

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-command-custom-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const stateWith = (value: string): unknown =>
    loadPanelWith({ registry, env: { OMC_COMMAND_FEATURE: value }, cwd: home, home, adapters }).features.find(
      (candidate) => candidate.id === 'command-feature',
    )?.state;

  it('is custom, also when the adapter has the feature registered', () => {
    expect(stateWith('weird')).toBe('custom');
    // Control: a value the registry knows keeps the registration as the state.
    expect(stateWith('1')).toBe('on');
  });
});

describe('a manual switch whose value the code reads', () => {
  const manual = (variable: string): FeatureEntry => ({
    ...sampleFeature(`manual-${variable}`, undefined),
    switch: { kind: 'manual', env: variable, howTo: 'set it by hand' },
  });
  // Each row: the variable, a value, and the state the panel shows. Every variable of the map has a value that turns it on and one
  // that the code reads as off or does not read (custom). The last row is a variable outside the map: any value turns it on.
  const rows: Array<[string, string, ViewState]> = [
    ['OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', '600', 'on'],
    ['OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', '0', 'off'],
    ['OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', '', 'depends'],
    ['OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', ' ', 'depends'],
    ['OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', '2147484', 'custom'],
    ['OMC_ADVISOR_SESSION_MAX_USD', '1.5', 'on'],
    ['OMC_ADVISOR_SESSION_MAX_USD', '-1', 'off'],
    ['OMC_ADVISOR_SESSION_MAX_USD', 'abc', 'custom'],
    ['OMC_MAX_BACKGROUND_TASKS', '4', 'on'],
    ['OMC_MAX_BACKGROUND_TASKS', '', 'depends'],
    ['OMC_MAX_BACKGROUND_TASKS', '51', 'custom'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', '3', 'on'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', '0', 'off'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', ' 0 ', 'off'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', '1', 'on'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', '100', 'on'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', '101', 'off'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', 'x', 'off'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', '', 'off'],
    ['OMC_TEAM_TASK_FAILURE_LIMIT', ' ', 'off'],
    ['OMC_BASH_INTERCEPT', 'cat,sed', 'on'],
    ['OMC_BASH_INTERCEPT', 'unknown', 'custom'],
    ['OMC_VIDEO_PROVIDER', ' letta ', 'on'],
    ['OMC_VIDEO_PROVIDER', '', 'off'],
    ['OMC_VIDEO_PROVIDER', 'openai', 'custom'],
    ['OMC_ALIAS_WARNINGS_DISABLED', '1', 'on'],
    ['OMC_ALIAS_WARNINGS_DISABLED', '', 'off'],
    ['OMC_ALIAS_WARNINGS_DISABLED', '0', 'custom'],
    ['OMC_SPEND_CEILING_TOKENS', '500000', 'on'],
    ['OMC_SPEND_CEILING_TOKENS', '', 'off'],
    ['OMC_SPEND_CEILING_TOKENS', '0', 'custom'],
    ['OMC_SPEND_CEILING_TOKENS', 'abc', 'custom'],
    ['OMC_SAMPLE_MANUAL', 'whatever', 'on'],
  ];

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-manual-value-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  it.each(rows)('%s=%s shows %s', (variable, value, state) => {
    const feature = manual(variable);
    const registry = buildRegistry(sampleFiles([feature]));
    const view = loadPanelWith({ registry, env: { [variable]: value }, cwd: home, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === feature.id,
    );
    expect(view?.state).toBe(state);
  });
});

describe('security switches that OMC_SECURITY=strict forces on', () => {
  const ids = [
    'security-restrict-tool-paths',
    'security-python-sandbox',
    'security-disable-project-skills',
    'security-disable-auto-update',
  ];
  const registry = buildRegistry(sampleFiles(FEATURE_REGISTRY.filter((feature) => ids.includes(feature.id))));

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-strict-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const viewWith = (id: string, env: NodeJS.ProcessEnv): FeatureView | undefined =>
    loadPanelWith({ registry, env, cwd: home, home, adapters: ADAPTERS }).features.find((candidate) => candidate.id === id);

  it.each(ids)('%s shows on under strict and off without it', (id) => {
    expect(viewWith(id, { OMC_SECURITY: 'strict' })).toMatchObject({
      state: 'on',
      note: expect.stringContaining('forces it on'),
    });
    expect(viewWith(id, {})).toMatchObject({ state: 'off' });
    expect(viewWith(id, { OMC_SECURITY: 'off' })).toMatchObject({ state: 'off' });
  });

  it.each(ids)('%s says that OMC_SECURITY decides it, wherever strict is set', (id) => {
    const sentence = (place: string): string => `OMC_SECURITY=strict in ${place} forces this on; change OMC_SECURITY there.`;
    expect(viewWith(id, { OMC_SECURITY: 'strict' })).toMatchObject({ held: sentence('the shell') });
    const project = join(home, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_SECURITY: 'strict' } }));
    expect(loadPanelWith({ registry, env: {}, cwd: project, home, adapters: ADAPTERS }).features.find((candidate) => candidate.id === id)).toMatchObject({
      held: sentence('.claude/settings.json'),
    });
    writeFileSync(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_SECURITY: 'strict' } }));
    expect(viewWith(id, {})).toMatchObject({ held: sentence('settings.json') });
  });
});

describe('a project settings file that cannot be read', () => {
  const registry = buildRegistry(sampleFiles([sampleFeature('panel-switch', 'OMC_PANEL_SWITCH')]));

  let home: string;
  let project: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-broken-project-panel-'));
    project = join(home, 'project');
    mkdirSync(join(home, 'claude'), { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  it('is not a problem of the panel: the switch shows a note, and a change still applies', async () => {
    writeFileSync(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_PANEL_SWITCH: '1' } }));
    // A trailing comma makes the project file invalid JSON.
    writeFileSync(join(project, '.claude', 'settings.local.json'), '{ "env": { "OMC_OTHER": "1", } }');
    const deps: PanelDeps = { registry, env: {}, cwd: project, home, adapters: ADAPTERS };
    const model = loadPanelWith(deps);
    expect(model.problem).toBeUndefined();
    const view = model.features.find((candidate) => candidate.id === 'panel-switch');
    expect(view).toMatchObject({
      state: 'on',
      source: 'settings',
      note: expect.stringContaining('Project settings cannot be read, so the values there are not seen.'),
    });
    const [result] = await applyChangesWith(deps, [
      { target: { feature: 'panel-switch' }, to: 'off', expected: view?.revision ?? '' },
    ]);
    expect(result).toMatchObject({ status: 'changed' });
    expect(JSON.parse(readFileSync(join(home, 'claude', 'settings.json'), 'utf8'))).toMatchObject({
      env: { OMC_PANEL_SWITCH: '0' },
    });
  });
});

describe('a project directory that is the home directory', () => {
  const registry = buildRegistry(sampleFiles([sampleFeature('home-switch', 'OMC_HOME_SWITCH')]));

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-home-project-panel-'));
    mkdirSync(join(home, '.claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  it('reads the user settings file as the user file, not as a project file', () => {
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_HOME_SWITCH: '1' } }));
    const view = loadPanelWith({ registry, env: {}, cwd: home, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === 'home-switch',
    );
    expect(view).toMatchObject({ state: 'on', source: 'settings' });
  });
});

describe('a config key that the project .claude/omc.jsonc sets', () => {
  const configSwitch: FeatureEntry = {
    ...sampleFeature('project-config', undefined),
    switch: { kind: 'config', file: 'omc-jsonc', path: 'autopilot.skipValidation', on: true, off: false },
  };
  const registry = buildRegistry(sampleFiles([configSwitch]));

  let home: string;
  let project: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-project-config-panel-'));
    project = join(home, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    // The user config is read from under this root, never from the developer's own config.
    saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, APPDATA: process.env.APPDATA };
    process.env.XDG_CONFIG_HOME = join(home, 'xdg');
    process.env.APPDATA = join(home, 'appdata');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  it('shows the value and the source of the project file, with a note that the switch does not change it', () => {
    writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ autopilot: { skipValidation: true } }));
    const view = loadPanelWith({ registry, env: {}, cwd: project, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === 'project-config',
    );
    expect(view).toMatchObject({
      state: 'on',
      source: 'project',
      note: 'This switch saves only the user config; this project uses the value in .claude/omc.jsonc, so change it there.',
    });
  });

  it('is held by the project file, so a bundle leaves the user file alone for it', () => {
    writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ autopilot: { skipValidation: true } }));
    const view = loadPanelWith({ registry, env: {}, cwd: project, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === 'project-config',
    );
    expect(view?.held).toBe('.claude/omc.jsonc sets it; change it there.');
  });
});

describe('a security flag that the project .claude/omc.jsonc sets', () => {
  const securitySwitch: FeatureEntry = {
    ...sampleFeature('project-security', undefined),
    switch: { kind: 'config', file: 'omc-jsonc', path: 'security.disableRemoteMcp', on: true, off: false },
  };
  const registry = buildRegistry(sampleFiles([securitySwitch]));

  let home: string;
  let project: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-project-security-panel-'));
    project = join(home, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    // The user config is read from under this root, never from the developer's own config.
    saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, APPDATA: process.env.APPDATA };
    process.env.XDG_CONFIG_HOME = join(home, 'xdg');
    process.env.APPDATA = join(home, 'appdata');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const writeUserConfig = (disableRemoteMcp: boolean): void => {
    mkdirSync(dirname(getUserConfigPath()), { recursive: true });
    writeFileSync(getUserConfigPath(), JSON.stringify({ security: { disableRemoteMcp } }));
  };

  const viewOf = (): FeatureView | undefined =>
    loadPanelWith({ registry, env: {}, cwd: project, home, adapters: ADAPTERS }).features.find(
      (candidate) => candidate.id === 'project-security',
    );

  it('takes a project false as not set: the user file decides, and no note is shown', () => {
    writeUserConfig(true);
    writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableRemoteMcp: false } }));
    expect(viewOf()).toMatchObject({ state: 'on', source: 'other-file' });
    expect(viewOf()?.note).toBeUndefined();
    expect(viewOf()?.held).toBeUndefined();
  });

  it('counts a project true: its value shows with the project source and the note, and the switch is held', () => {
    writeUserConfig(false);
    writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableRemoteMcp: true } }));
    expect(viewOf()).toMatchObject({
      state: 'on',
      source: 'project',
      note: 'This switch saves only the user config; this project uses the value in .claude/omc.jsonc, so change it there.',
      held: '.claude/omc.jsonc sets it; change it there.',
    });
  });

  it('adds the unreadable-project note when the project file cannot be read, and shows the user value', () => {
    writeUserConfig(true);
    // The missing closing brace makes the project file invalid JSONC.
    writeFileSync(join(project, '.claude', 'omc.jsonc'), '{ "security": { "disableRemoteMcp": true }');
    expect(viewOf()).toMatchObject({
      state: 'on',
      source: 'other-file',
      note: '.claude/omc.jsonc cannot be read, so OMC skips it and the user or default value is shown; fix that file.',
    });
  });
});

describe('a tool group named in capitals', () => {
  const tool: FeatureEntry = {
    ...sampleFeature('ssh-tool', undefined),
    switch: { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'ssh' },
  };
  const registry = buildRegistry(sampleFiles([tool]));

  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-tool-case-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const viewWith = (env: NodeJS.ProcessEnv): FeatureView | undefined =>
    loadPanelWith({ registry, env, cwd: home, home, adapters: ADAPTERS }).features.find((candidate) => candidate.id === 'ssh-tool');

  it('is off when OMC_DISABLE_TOOLS names it in capitals, as the tool registry reads it', () => {
    expect(viewWith({ OMC_DISABLE_TOOLS: 'SSH' })).toMatchObject({ state: 'off', note: 'Turned off by OMC_DISABLE_TOOLS.' });
  });

  it('is on when OMC_ENABLE_TOOLS names it in capitals', () => {
    expect(viewWith({ OMC_ENABLE_TOOLS: 'SSH' })).toMatchObject({ state: 'on' });
  });
});

describe('keepers and refusals that name the layer', () => {
  const registry = buildRegistry(sampleFiles([sampleFeature('multi', 'OMC_MULTI'), sampleFeature('stored', 'OMC_STORED')]));

  let home: string;
  let project: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-layers-panel-'));
    project = join(home, 'project');
    mkdirSync(join(home, 'claude'), { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  it('names every layer that holds the state, in the order the layers win', () => {
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_MULTI: '1' } }));
    writeFileSync(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_MULTI: '1' } }));
    const deps: PanelDeps = { registry, env: { OMC_MULTI: '1' }, cwd: project, home, adapters: ADAPTERS };
    expect(keepersOf(deps, { feature: 'multi' }, 'off')).toEqual([
      { name: 'OMC_MULTI=1', source: 'shell' },
      { name: 'OMC_MULTI=1 (.claude/settings.json)', source: 'project' },
      { name: 'OMC_MULTI=1', source: 'settings', command: 'omc features disable multi' },
    ]);
  });

  it('names the project file of each project row, so settings.local.json and settings.json of the project are two rows', () => {
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_MULTI: '1' } }));
    writeFileSync(join(project, '.claude', 'settings.local.json'), JSON.stringify({ env: { OMC_MULTI: '1' } }));
    const deps: PanelDeps = { registry, env: {}, cwd: project, home, adapters: ADAPTERS };
    expect(keepersOf(deps, { feature: 'multi' }, 'off')).toEqual([
      { name: 'OMC_MULTI=1 (.claude/settings.local.json)', source: 'project' },
      { name: 'OMC_MULTI=1 (.claude/settings.json)', source: 'project' },
    ]);
  });

  it('replaces a value in settings.json when only the shell value is custom', async () => {
    writeFileSync(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_STORED: '1' } }));
    const deps: PanelDeps = { registry, env: { OMC_STORED: 'false' }, cwd: project, home, adapters: ADAPTERS };
    const view = loadPanelWith(deps).features.find((candidate) => candidate.id === 'stored');
    expect(view).toMatchObject({ state: 'custom', source: 'shell' });
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'stored' }, to: 'off', expected: view?.revision ?? '' }]);
    expect(result).toMatchObject({ status: 'changed' });
    expect(JSON.parse(readFileSync(join(home, 'claude', 'settings.json'), 'utf8'))).toMatchObject({ env: { OMC_STORED: '0' } });
  });

  it('refuses a change over a custom value in settings.json until force is given', async () => {
    writeFileSync(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_STORED: 'maybe' } }));
    const deps: PanelDeps = { registry, env: {}, cwd: project, home, adapters: ADAPTERS };
    const view = loadPanelWith(deps).features.find((candidate) => candidate.id === 'stored');
    expect(view).toMatchObject({ state: 'custom', source: 'settings' });
    const expected = view?.revision ?? '';
    const [refused] = await applyChangesWith(deps, [{ target: { feature: 'stored' }, to: 'off', expected }]);
    expect(refused).toMatchObject({ status: 'refused' });
    const [forced] = await applyChangesWith(deps, [{ target: { feature: 'stored' }, to: 'off', expected, force: true }]);
    expect(forced).toMatchObject({ status: 'changed' });
  });
});

describe('the switch that keeps a team after a restart: Off is saved as 0, and 0 shuts the team down even with OMC_RECOVER=1', () => {
  const NAME = 'OMC_KEEP_TEAMS_AFTER_RESTART';
  let home: string;
  let project: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-keep-teams-panel-')));
    project = join(home, 'project');
    mkdirSync(join(home, 'claude'), { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const controlWith = (deps: PanelDeps) =>
    loadPanelWith(deps)
      .features.flatMap((feature) => feature.settings)
      .find((setting) => setting.name === NAME)?.control;

  it('is depends when unset, and its note names OMC_RECOVER=1', () => {
    const control = controlWith({ registry: REGISTRY, env: { OMC_RECOVER: '1' }, cwd: project, home, adapters: ADAPTERS });
    expect(control).toMatchObject({ state: 'depends', whenUnset: { state: 'depends', note: expect.stringContaining('OMC_RECOVER=1') } });
  });

  it('saves 0 on Off, and the panel then shows off even with OMC_RECOVER=1 in the shell', async () => {
    const deps: PanelDeps = { registry: REGISTRY, env: { OMC_RECOVER: '1' }, cwd: project, home, adapters: ADAPTERS };
    const expected = controlWith(deps)?.revision ?? '';
    const [result] = await applyChangesWith(deps, [{ target: { option: NAME }, to: 'off', expected }]);
    expect(result).toMatchObject({ status: 'changed' });
    expect(JSON.parse(readFileSync(join(home, 'claude', 'settings.json'), 'utf8'))).toMatchObject({ env: { [NAME]: '0' } });
    expect(controlWith(deps)).toMatchObject({ state: 'off' });
  });
});

describe('keepers that a second source gives', () => {
  const registry = buildRegistry(sampleFiles([...FEATURE_REGISTRY]));
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-second-keepers-panel-'));
    mkdirSync(join(home, 'claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const depsWith = (env: NodeJS.ProcessEnv): PanelDeps => ({ registry, env, cwd: home, home, adapters: ADAPTERS });

  it('names no list without the item when OMC_HOMEASSISTANT=1 already turns the feature on', () => {
    expect(keepersOf(depsWith({ OMC_HOMEASSISTANT: '1', OMC_ENABLE_TOOLS: 'code' }), { feature: 'tools-homeassistant' }, 'on')).toEqual([]);
  });

  it('names only the item of the list, not a value that the reader does not read as on', () => {
    const keepers = keepersOf(
      depsWith({ OMC_HOMEASSISTANT: ' 1', OMC_ENABLE_TOOLS: 'homeassistant' }),
      { feature: 'tools-homeassistant' },
      'off',
    );
    expect(keepers.map((keeper) => keeper.name)).toEqual(['homeassistant in OMC_ENABLE_TOOLS']);
  });
});

describe('memory texts for another app and for recall', () => {
  const manualHowTo = (id: string): string => {
    const switchOf = FEATURE_REGISTRY.find((feature) => feature.id === id)?.switch;
    if (switchOf?.kind !== 'manual') throw new Error(`${id} is not a manual switch`);
    return switchOf.howTo;
  };

  it('does not ask for OMC_MEMORY=1, which the server sets itself when OMC_ONLY_TOOLS names the memory group', () => {
    expect(manualHowTo('only-tools')).not.toContain('OMC_MEMORY=1');
    expect(manualHowTo('memory-project')).not.toContain('OMC_MEMORY=1');
  });

  it('keeps the guide examples of the same two features free of OMC_MEMORY=1', () => {
    expect(memoryGuide.features['only-tools']?.example).not.toContain('OMC_MEMORY=1');
    expect(memoryGuide.features['memory-project']?.example).not.toContain('OMC_MEMORY=1');
  });

  it('says that with OMC_MEMORY=1 the matches are approved wiki pages, claims and notes', () => {
    expect(memoryGuide.features['memory-recall']?.does).toContain(
      'With OMC_MEMORY=1 the matches are approved wiki pages, claims and notes.',
    );
  });

  it('shows a memory switch that is explicitly 0 as off, even with OMC_MEMORY=1', () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-memory-explicit-panel-')));
    try {
      const view = loadPanelWith({
        registry: REGISTRY,
        env: { OMC_MEMORY: '1', OMC_MEMORY_INDEX: '0' },
        cwd: home,
        home,
        adapters: ADAPTERS,
      }).features.find((candidate) => candidate.id === 'memory-index');
      expect(view).toMatchObject({ state: 'off' });
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  });

  it('names in the off text of decision memory each feature that OMC_MEMORY turns on', () => {
    const offText = (FEATURE_REGISTRY.find((feature) => feature.id === 'memory')?.effects ?? [])
      .filter((effect) => effect.when === 'off')
      .map((effect) => effect.text)
      .join(' ');
    for (const named of ['search index', 'note reminders', 'one search for notes and history', 'wiki history', 'omc: off-record command']) {
      expect(offText).toContain(named);
    }
  });

  it('words the embedding server note for the search index, which OMC_MEMORY=1 also turns on', () => {
    const sends = (FEATURE_REGISTRY.find((feature) => feature.id === 'memory-recall')?.effects ?? [])
      .filter((effect) => effect.kind === 'sends-data' && effect.when === 'on')
      .map((effect) => effect.text)
      .join(' ');
    expect(sends).toContain('With the search index on, the embedding server gets the indexed notes too.');
    expect(sends).not.toContain('OMC_MEMORY_INDEX=1');
  });
});

describe('memory switches that OMC_MEMORY turns on', () => {
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-memory-umbrella-panel-')));
    mkdirSync(join(home, 'claude'), { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  it('has a reader for each name that memory-switch.cjs lists as turned on by OMC_MEMORY', () => {
    expect(Object.keys(MEMORY_READER_OF).sort()).toEqual([...UMBRELLA_SWITCHES].sort());
  });

  it.each(Object.entries(MEMORY_READER_OF))('the %s reader turns a feature on with OMC_MEMORY=1 and off without it', (_name, reader) => {
    const feature: FeatureEntry = { ...sampleFeature('umbrella-sample', 'OMC_UMBRELLA_SAMPLE'), reader };
    const registry = buildRegistry(sampleFiles([feature]));
    const viewWith = (env: NodeJS.ProcessEnv): FeatureView | undefined =>
      loadPanelWith({ registry, env, cwd: home, home, adapters: ADAPTERS }).features.find((candidate) => candidate.id === 'umbrella-sample');
    expect(viewWith({ OMC_MEMORY: '1' })).toMatchObject({ state: 'on', source: 'shell' });
    expect(viewWith({ OMC_MEMORY: '1' })?.note).toContain('OMC_MEMORY=1');
    expect(viewWith({})).toMatchObject({ state: 'off' });
  });

  const memoryFeatures: Array<[string, string, string]> = [
    ['memory-index', 'OMC_MEMORY_INDEX', '0'],
    ['memory-recall', 'OMC_MEMORY_RECALL', 'off'],
    ['recall-search', 'OMC_RECALL_SEARCH', '0'],
    ['wiki-history', 'OMC_WIKI_HISTORY', '0'],
    ['off-record', 'OMC_OFF_RECORD', '0'],
  ];

  const viewOf = (id: string, env: NodeJS.ProcessEnv): FeatureView | undefined =>
    loadPanelWith({ registry: REGISTRY, env, cwd: home, home, adapters: ADAPTERS }).features.find((candidate) => candidate.id === id);

  it.each(memoryFeatures)('%s is on with OMC_MEMORY=1 set in the shell, and its source is the shell', (id) => {
    expect(viewOf(id, { OMC_MEMORY: '1' })).toMatchObject({ state: 'on', source: 'shell' });
  });

  it.each(memoryFeatures)('%s says that OMC_MEMORY=1 turned it on', (id) => {
    expect(viewOf(id, { OMC_MEMORY: '1' })?.note).toContain('OMC_MEMORY=1');
  });

  it.each(memoryFeatures)('%s is off without OMC_MEMORY', (id) => {
    expect(viewOf(id, {})).toMatchObject({ state: 'off' });
  });

  it.each(memoryFeatures)('%s is off when its own variable holds its off value, even with OMC_MEMORY=1', (id, variable, off) => {
    expect(viewOf(id, { OMC_MEMORY: '1', [variable]: off })).toMatchObject({ state: 'off' });
  });

  it.each(memoryFeatures)('%s counts a blank own variable as unset: OMC_MEMORY=1 still turns it on', (id, variable) => {
    expect(viewOf(id, { OMC_MEMORY: '1', [variable]: '  ' })).toMatchObject({ state: 'on', source: 'shell' });
  });

  it.each(memoryFeatures)('%s with a blank own variable and no OMC_MEMORY is off, not custom', (id, variable) => {
    expect(viewOf(id, { [variable]: '' })).toMatchObject({ state: 'off' });
  });
});
