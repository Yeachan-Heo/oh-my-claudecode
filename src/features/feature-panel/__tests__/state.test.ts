import * as childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnoseFeatureWith } from '../diagnose.js';
import { REGISTRY } from '../registry.js';
import { applyChangesWith, loadPanelWith, type PanelDeps } from '../panel.js';
import { featureChoices, missingNeeds, type NeedContext } from '../needs.js';
import type {
  ChangeResult,
  FeatureAdapter,
  FeatureEntry,
  FeatureView,
  Need,
  PanelModel,
  Registry,
  SettingEntry,
  Switch,
  ViewState,
} from '../types.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
    spawnSync: vi.fn(actual.spawnSync),
    execFile: vi.fn(actual.execFile),
    execFileSync: vi.fn(actual.execFileSync),
    exec: vi.fn(actual.exec),
    execSync: vi.fn(actual.execSync),
  };
});

function feature(id: string, sw: Switch, extra: Partial<FeatureEntry> = {}): FeatureEntry {
  return {
    id,
    group: 'code',
    title: id,
    summary: id,
    switch: sw,
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
    ...extra,
  };
}

interface CommandCall {
  to: 'on' | 'off';
  item: string | undefined;
}

/** A command adapter that records its calls. `fail` names the items whose command reports a failure. */
function commandAdapter(fail: string[] = []): { adapter: FeatureAdapter; calls: CommandCall[] } {
  const calls: CommandCall[] = [];
  const adapter: FeatureAdapter = {
    read: () => ({ state: 'off' }),
    apply: async (to, opts) => {
      calls.push({ to, item: opts.item });
      const item = opts.item ?? '';
      return fail.includes(item) ? { ok: false, message: `${item} did not start` } : { ok: true, message: `${item} done` };
    },
  };
  return { adapter, calls };
}

function adaptersWith(adapter: FeatureAdapter): PanelDeps['adapters'] {
  return {
    browser: adapter,
    'guard-set': adapter,
    policy: adapter,
    mobile: adapter,
    gui: adapter,
    telemetry: adapter,
    hud: adapter,
    wait: adapter,
  };
}

function registryOf(features: FeatureEntry[], settings: SettingEntry[] = []): Registry {
  return { features, settings, internal: [] };
}

function viewOf(model: PanelModel, id: string): FeatureView {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`no view for ${id}`);
  return view;
}

describe('panel state (loadPanel)', () => {
  let root: string;
  let config: string;
  let project: string;
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-panel-state-'));
    config = join(root, 'claude');
    project = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(config, { recursive: true });
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  function depsWith(features: FeatureEntry[], env: NodeJS.ProcessEnv = {}, settings: SettingEntry[] = []): PanelDeps {
    return {
      registry: registryOf(features, settings),
      env,
      cwd: project,
      home,
      adapters: adaptersWith(commandAdapter().adapter),
    };
  }

  const userSettings = (env: Record<string, string>): void => {
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ env }));
  };

  it('reads the second source of a reader when no layer sets the variable', () => {
    mkdirSync(join(home, '.omc'), { recursive: true });
    writeFileSync(join(home, '.omc', 'discipline.json'), JSON.stringify({ enabled: true }));
    const model = loadPanelWith(
      depsWith([
        feature(
          'discipline',
          { kind: 'env', env: 'OMC_DISCIPLINE', on: '1', off: '0' },
          { reader: 'DISCIPLINE', whenUnset: { state: 'off' } },
        ),
      ]),
    );
    const view = viewOf(model, 'discipline');
    expect(view.state).toBe('on');
    expect(view.source).toBe('other-file');
  });

  it('shows AUTO_CHECK=1 as on, and lists the missing autoCheck entry', () => {
    const model = loadPanelWith(
      depsWith(
        [
          feature(
            'auto-check',
            { kind: 'env', env: 'OMC_AUTO_CHECK', on: '1', off: '0' },
            {
              reader: 'AUTO_CHECK',
              whenUnset: { state: 'depends', note: 'Runs only in repositories with an autoCheck entry.' },
              needs: [{ kind: 'config', file: 'omc-config', path: 'autoCheck.repos' }],
            },
          ),
        ],
        { OMC_AUTO_CHECK: '1' },
      ),
    );
    const view = viewOf(model, 'auto-check');
    expect(view.state).toBe('on');
    expect(view.source).toBe('shell');
    expect(view.missing).toHaveLength(1);
    expect(view.missing[0]).toContain('autoCheck.repos');
  });

  it('a command-line feature does not count a variable that only settings.json sets, and the model never holds its value', () => {
    userSettings({ OMC_CLI_NEEDS_KEY: 'secret-value-cli-7d2a' });
    const model = loadPanelWith(
      depsWith([
        feature('cli-needs', { kind: 'env', env: 'OMC_CLI_SWITCH', on: '1', off: '0' }, {
          surface: 'cli',
          needs: [{ kind: 'env', anyOf: ['OMC_CLI_NEEDS_KEY'] }],
        }),
      ]),
    );
    expect(viewOf(model, 'cli-needs').missing).toEqual(['Set OMC_CLI_NEEDS_KEY.']);
    expect(JSON.stringify(model)).not.toContain('secret-value-cli-7d2a');
  });

  it('a command-line feature counts the same variable from the shell', () => {
    const model = loadPanelWith(
      depsWith(
        [
          feature('cli-shell', { kind: 'env', env: 'OMC_CLI_SWITCH', on: '1', off: '0' }, {
            surface: 'cli',
            needs: [{ kind: 'env', anyOf: ['OMC_CLI_NEEDS_KEY'] }],
          }),
        ],
        { OMC_CLI_NEEDS_KEY: '1' },
      ),
    );
    expect(viewOf(model, 'cli-shell').missing).toEqual([]);
  });

  it('a command-line feature counts a switch of another command-line feature that settings.json turns on', () => {
    userSettings({ OMC_CLI_OTHER: '1' });
    const model = loadPanelWith(
      depsWith([
        feature('cli-other', { kind: 'env', env: 'OMC_CLI_OTHER', on: '1', off: '0' }, { surface: 'cli' }),
        feature('cli-needs-other', { kind: 'env', env: 'OMC_CLI_NEEDS_OTHER', on: '1', off: '0' }, {
          surface: 'cli',
          needs: [{ kind: 'env', anyOf: ['OMC_CLI_OTHER'] }],
        }),
      ]),
    );
    expect(viewOf(model, 'cli-needs-other').missing).toEqual([]);
  });

  it('a command-line feature counts a variable that only settings.json sets when the session reads it for a need', () => {
    userSettings({ OMC_CLI_SESSION_KEY: 'secret-value-session-3c9e' });
    const model = loadPanelWith(
      depsWith([
        feature('cli-session', { kind: 'env', env: 'OMC_CLI_SESSION_SWITCH', on: '1', off: '0' }, {
          surface: 'cli',
          needs: [{ kind: 'env', anyOf: ['OMC_CLI_SESSION_KEY'], readBy: 'session' }],
        }),
      ]),
    );
    expect(viewOf(model, 'cli-session').missing).toEqual([]);
    expect(JSON.stringify(model)).not.toContain('secret-value-session-3c9e');
  });

  it('a both feature with a value the registry does not know keeps its own diagnosis, without the plain-shell note', () => {
    userSettings({ OMC_BOTH_SWITCH: 'yes', OMC_BOTH_KEY: '1' });
    const model = loadPanelWith(
      depsWith([
        feature('both-custom', { kind: 'env', env: 'OMC_BOTH_SWITCH', on: '1', off: '0' }, {
          surface: 'both',
          needs: [{ kind: 'env', anyOf: ['OMC_BOTH_KEY'] }],
        }),
      ]),
    );
    const view = viewOf(model, 'both-custom');
    expect(view.state).toBe('custom');
    expect(view.note ?? '').not.toContain('Commands in a plain shell');
  });

  it('a command-line feature with a session need counts a variable that only the project settings.local.json sets', () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(
      join(project, '.claude', 'settings.local.json'),
      JSON.stringify({ env: { OMC_CLI_PROJECT_KEY: 'secret-value-project-5e7b' } }),
    );
    const model = loadPanelWith(
      depsWith([
        feature('cli-project-session', { kind: 'env', env: 'OMC_CLI_PROJECT_SWITCH', on: '1', off: '0' }, {
          surface: 'cli',
          needs: [{ kind: 'env', anyOf: ['OMC_CLI_PROJECT_KEY'], readBy: 'session' }],
        }),
      ]),
    );
    expect(viewOf(model, 'cli-project-session').missing).toEqual([]);
    expect(JSON.stringify(model)).not.toContain('secret-value-project-5e7b');
  });

  it('a command-line feature without a session need still does not count a variable that only the project settings.local.json sets', () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(
      join(project, '.claude', 'settings.local.json'),
      JSON.stringify({ env: { OMC_CLI_PLAIN_KEY: 'secret-value-project-8a1d' } }),
    );
    const model = loadPanelWith(
      depsWith([
        feature('cli-project-plain', { kind: 'env', env: 'OMC_CLI_PLAIN_SWITCH', on: '1', off: '0' }, {
          surface: 'cli',
          needs: [{ kind: 'env', anyOf: ['OMC_CLI_PLAIN_KEY'] }],
        }),
      ]),
    );
    expect(viewOf(model, 'cli-project-plain').missing).toEqual(['Set OMC_CLI_PLAIN_KEY.']);
    expect(JSON.stringify(model)).not.toContain('secret-value-project-8a1d');
  });

  it('a session feature counts a variable of settings.json', () => {
    userSettings({ OMC_SESSION_KEY: '1' });
    const model = loadPanelWith(
      depsWith([
        feature('session-needs', { kind: 'env', env: 'OMC_SESSION_SWITCH', on: '1', off: '0' }, {
          needs: [{ kind: 'env', anyOf: ['OMC_SESSION_KEY'] }],
        }),
      ]),
    );
    expect(viewOf(model, 'session-needs').missing).toEqual([]);
  });

  it('a both feature whose need only settings.json meets has no missing entry, and its note names the variable without its value', () => {
    userSettings({ OMC_BOTH_KEY: 'secret-value-both-4e1c' });
    const model = loadPanelWith(
      depsWith([
        feature('both-needs', { kind: 'env', env: 'OMC_BOTH_SWITCH', on: '1', off: '0' }, {
          surface: 'both',
          needs: [{ kind: 'env', anyOf: ['OMC_BOTH_KEY'] }],
        }),
      ]),
    );
    const view = viewOf(model, 'both-needs');
    expect(view.missing).toEqual([]);
    expect(view.note).toContain('Commands in a plain shell do not see OMC_BOTH_KEY; set it in the shell too.');
    expect(JSON.stringify(model)).not.toContain('secret-value-both-4e1c');
  });

  it('a both feature whose need the shell meets has no such note', () => {
    const model = loadPanelWith(
      depsWith(
        [
          feature('both-shell', { kind: 'env', env: 'OMC_BOTH_SWITCH', on: '1', off: '0' }, {
            surface: 'both',
            needs: [{ kind: 'env', anyOf: ['OMC_BOTH_KEY'] }],
          }),
        ],
        { OMC_BOTH_KEY: '1' },
      ),
    );
    const view = viewOf(model, 'both-shell');
    expect(view.missing).toEqual([]);
    expect(view.note).toBeUndefined();
  });

  it('a both feature with an any need names its settings.json variable, and names none once another alternative is set in the shell', () => {
    userSettings({ OMC_ANY_KEY: 'secret-value-any-7b2f' });
    const withEnv = (env: NodeJS.ProcessEnv) =>
      loadPanelWith(
        depsWith(
          [
            feature('both-any', { kind: 'env', env: 'OMC_ANY_SWITCH', on: '1', off: '0' }, {
              surface: 'both',
              needs: [{ kind: 'any', of: [{ kind: 'env', anyOf: ['OMC_ANY_KEY'] }, { kind: 'env', anyOf: ['OMC_ANY_OTHER'] }] }],
            }),
          ],
          env,
        ),
      );
    const model = withEnv({});
    expect(viewOf(model, 'both-any').note).toContain('Commands in a plain shell do not see OMC_ANY_KEY; set it in the shell too.');
    expect(JSON.stringify(model)).not.toContain('secret-value-any-7b2f');
    expect(viewOf(withEnv({ OMC_ANY_OTHER: '1' }), 'both-any').note).toBeUndefined();
  });

  it('a both feature does not name a variable that omc loads from settings.json', () => {
    userSettings({ OMC_BOTH_LOADED: '1' });
    const model = loadPanelWith(
      depsWith([
        feature('loaded-cli', { kind: 'env', env: 'OMC_BOTH_LOADED', on: '1', off: '0' }, { surface: 'cli' }),
        feature('both-loaded', { kind: 'env', env: 'OMC_BOTH_SWITCH', on: '1', off: '0' }, {
          surface: 'both',
          needs: [{ kind: 'env', anyOf: ['OMC_BOTH_LOADED'] }],
        }),
      ]),
    );
    const view = viewOf(model, 'both-loaded');
    expect(view.missing).toEqual([]);
    expect(view.note).toBeUndefined();
  });

  it('gives the project settings the lead over the user settings, and names the project source', () => {
    userSettings({ OMC_PROJECT_SWITCH: '0' });
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_PROJECT_SWITCH: '1' } }));
    const model = loadPanelWith(depsWith([feature('project-switch', { kind: 'env', env: 'OMC_PROJECT_SWITCH', on: '1', off: '0' })]));
    expect(viewOf(model, 'project-switch')).toMatchObject({ state: 'on', source: 'project' });
  });

  it('gives the shell the lead over every file', () => {
    userSettings({ OMC_SHELL_SWITCH: '1' });
    const model = loadPanelWith(
      depsWith([feature('shell-switch', { kind: 'env', env: 'OMC_SHELL_SWITCH', on: '1', off: '0' })], { OMC_SHELL_SWITCH: '0' }),
    );
    expect(viewOf(model, 'shell-switch')).toMatchObject({ state: 'off', source: 'shell' });
  });

  it('turns a tool group off when OMC_DISABLE_TOOLS names it, whatever OMC_ENABLE_TOOLS says', () => {
    const model = loadPanelWith(
      depsWith(
        [feature('group-teams', { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'teams' })],
        { OMC_ENABLE_TOOLS: 'teams', OMC_DISABLE_TOOLS: 'teams' },
      ),
    );
    const view = viewOf(model, 'group-teams');
    expect(view.state).toBe('off');
    expect(view.note).toBeDefined();
  });

  it('reports a list item that the variable names as on, and an item that only the default lists as on', () => {
    const features = [
      feature('channel-inbox', { kind: 'list', env: 'OMC_CHANNEL_SOURCES', item: 'inbox', unsetItems: ['inbox'] }),
      feature('channel-email', { kind: 'list', env: 'OMC_CHANNEL_SOURCES', item: 'email', unsetItems: ['inbox'] }),
    ];
    expect(viewOf(loadPanelWith(depsWith(features)), 'channel-inbox').state).toBe('on');
    expect(viewOf(loadPanelWith(depsWith(features, { OMC_CHANNEL_SOURCES: 'email' })), 'channel-inbox').state).toBe('off');
    expect(viewOf(loadPanelWith(depsWith(features, { OMC_CHANNEL_SOURCES: 'email' })), 'channel-email').state).toBe('on');
  });

  it('shows a mode of the switch as a mode, not as a custom value', () => {
    const model = loadPanelWith(
      depsWith([
        feature('loop-guard', {
          kind: 'env',
          env: 'OMC_LOOP_GUARD',
          on: 'stop',
          off: 'off',
          modes: [{ value: 'warn', label: 'warn only' }],
        }),
      ], { OMC_LOOP_GUARD: 'warn' }),
    );
    const view = viewOf(model, 'loop-guard');
    expect(view.state).toBe('on');
    expect(view.mode).toBe('warn');
    expect(view.modes).toEqual([{ value: 'warn', label: 'warn only' }]);
  });

  it('shows a value the registry does not know as custom, and never prints it', () => {
    const model = loadPanelWith(
      depsWith([feature('odd-switch', { kind: 'env', env: 'OMC_ODD', on: '1', off: '0' })], { OMC_ODD: 'INVENTED-TOKEN-41' }),
    );
    expect(viewOf(model, 'odd-switch').state).toBe('custom');
    expect(JSON.stringify(model)).not.toContain('INVENTED-TOKEN-41');
  });

  it('reports a broken settings.json as the problem, with a fixed sentence and no content', () => {
    writeFileSync(join(config, 'settings.json'), '{ "env": { "OMC_BROKEN": "INVENTED-TOKEN-77" ');
    const model = loadPanelWith(depsWith([feature('broken-switch', { kind: 'env', env: 'OMC_BROKEN', on: '1', off: '0' })]));
    expect(model.problem).toBe(`settings.json is not valid JSON: ${join(config, 'settings.json')}`);
    expect(JSON.stringify(model)).not.toContain('INVENTED-TOKEN-77');
  });

  it('reads the config key of a config switch and says so when the key is set', () => {
    writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ tools: { hudOn: true } }));
    const model = loadPanelWith(
      depsWith([feature('hud-config', { kind: 'config', file: 'omc-config', path: 'tools.hudOn', on: true, off: false })]),
    );
    expect(viewOf(model, 'hud-config')).toMatchObject({ state: 'on', source: 'config-file', canToggle: true });
  });

  it('needs a Telegram bot token and a chat id for a check, not the token alone', () => {
    const telegram = feature(
      'telegram-feature',
      { kind: 'manual', howTo: 'set it by hand' },
      { needs: [{ kind: 'check', name: 'telegram-token' }] },
    );
    const missingWith = (env: NodeJS.ProcessEnv): string[] =>
      viewOf(loadPanelWith(depsWith([telegram], env)), 'telegram-feature').missing;
    expect(missingWith({ OMC_TELEGRAM_BOT_TOKEN: '123:token' })).toEqual([
      'Add a Telegram bot token and chat id to the notification settings.',
    ]);
    expect(missingWith({ OMC_TELEGRAM_BOT_TOKEN: '123:token', OMC_TELEGRAM_CHAT_ID: '-1' })).toEqual([]);
    expect(missingWith({ OMC_TELEGRAM_CHAT_ID: '-1' })).toEqual([
      'Add a Telegram bot token and chat id to the notification settings.',
    ]);
  });

  it('shows a manual switch with its instruction and cannot toggle it', () => {
    const model = loadPanelWith(
      depsWith([feature('by-hand', { kind: 'manual', env: 'OMC_BY_HAND', howTo: 'Set OMC_BY_HAND in your shell profile.' })]),
    );
    expect(viewOf(model, 'by-hand')).toMatchObject({ canToggle: false, howTo: 'Set OMC_BY_HAND in your shell profile.' });
  });

  it('starts no process', () => {
    const savedHelper = process.env.OMC_SECRETS_HELPER;
    delete process.env.OMC_SECRETS_HELPER;
    try {
      vi.clearAllMocks();
      loadPanelWith(
        depsWith([
          feature('needs-program', { kind: 'manual', env: 'OMC_NEEDS_PROGRAM', howTo: 'by hand' }, {
            needs: [{ kind: 'program', anyOf: ['no-such-program-omc-test'] }, { kind: 'node', major: 1 }],
          }),
          feature('needs-check', { kind: 'env', env: 'OMC_NEEDS_CHECK', on: '1', off: '0' }, {
            needs: [{ kind: 'check', name: 'telegram-token' }, { kind: 'command', run: 'omc example daemon start' }],
          }),
        ], { OMC_NEEDS_CHECK: '1' }),
      );
      for (const spy of [
        childProcess.spawn,
        childProcess.spawnSync,
        childProcess.execFile,
        childProcess.execFileSync,
        childProcess.exec,
        childProcess.execSync,
      ]) {
        expect(vi.mocked(spy)).not.toHaveBeenCalled();
      }
    } finally {
      if (savedHelper === undefined) delete process.env.OMC_SECRETS_HELPER;
      else process.env.OMC_SECRETS_HELPER = savedHelper;
    }
  });
});

describe('values the panel does not read as the registry expects', () => {
  let root: string;
  let config: string;
  let project: string;
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-panel-unexpected-'));
    config = join(root, 'claude');
    project = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(config, { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(home, { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const depsOf = (features: FeatureEntry[], env: NodeJS.ProcessEnv = {}, settings: SettingEntry[] = []): PanelDeps => ({
    registry: registryOf(features, settings),
    env,
    cwd: project,
    home,
    adapters: adaptersWith(commandAdapter().adapter),
  });

  const writeSettings = (env: Record<string, unknown>): void => {
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ env }));
  };

  it('marks a stored value the registry does not know as stored custom, though a shell value sets the state', () => {
    writeSettings({ OMC_STORED_SWITCH: 'INVENTED' });
    const sw = feature('stored-switch', { kind: 'env', env: 'OMC_STORED_SWITCH', on: '1', off: '0' });
    const model = loadPanelWith(depsOf([sw], { OMC_STORED_SWITCH: '1' }));
    expect(viewOf(model, 'stored-switch')).toMatchObject({ state: 'on', source: 'shell', storedCustom: true });
  });

  it('marks a stored value the registry does not know as stored custom for an option too', () => {
    writeSettings({ OMC_STORED_OPTION: 'INVENTED' });
    const host = feature('stored-host', { kind: 'env', env: 'OMC_STORED_HOST', on: '1', off: '0' });
    const option: SettingEntry = {
      kind: 'option',
      name: 'OMC_STORED_OPTION',
      feature: 'stored-host',
      title: 'Stored option',
      summary: 'An option whose stored value is not known.',
      switch: { kind: 'env', env: 'OMC_STORED_OPTION', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [],
    };
    const model = loadPanelWith(depsOf([host], { OMC_STORED_OPTION: '1' }, [option]));
    const setting = viewOf(model, 'stored-host').settings.find((candidate) => candidate.name === 'OMC_STORED_OPTION');
    expect(setting?.control).toMatchObject({ state: 'on', storedCustom: true });
  });

  it('shows a list variable that is not text as custom, and not switchable from here', () => {
    writeSettings({ OMC_ENABLE_TOOLS: ['teams'] });
    const model = loadPanelWith(depsOf([feature('list-bad', { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'teams' })]));
    expect(viewOf(model, 'list-bad')).toMatchObject({
      state: 'custom',
      canToggle: false,
      note: 'The variable is not a text value; fix it by hand.',
    });
  });

  it('names the project settings files as the place to fix a list variable that is not text there', () => {
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_ENABLE_TOOLS: ['teams'] } }));
    const model = loadPanelWith(depsOf([feature('list-project-bad', { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'teams' })]));
    expect(viewOf(model, 'list-project-bad')).toMatchObject({
      state: 'custom',
      canToggle: false,
      howTo: 'Fix it by hand in .claude/settings.local.json or .claude/settings.json.',
    });
  });

  it('names both project files when both cannot be read, and no file when neither is broken', () => {
    const any = feature('any-switch', { kind: 'env', env: 'OMC_ANY_SWITCH', on: '1', off: '0' });
    expect(loadPanelWith(depsOf([any])).projectProblemFile).toBeUndefined();
    writeFileSync(join(project, '.claude', 'settings.json'), '{"env": {');
    writeFileSync(join(project, '.claude', 'settings.local.json'), '{"env": [');
    expect(loadPanelWith(depsOf([any])).projectProblemFile).toBe('.claude/settings.local.json and .claude/settings.json');
  });

  it('gives the message of each project file that cannot be read, in the order of projectProblemFile', () => {
    const any = feature('any-switch', { kind: 'env', env: 'OMC_ANY_SWITCH', on: '1', off: '0' });
    writeFileSync(join(project, '.claude', 'settings.json'), '{"env": {');
    writeFileSync(join(project, '.claude', 'settings.local.json'), '{"env": [');
    const note = viewOf(loadPanelWith(depsOf([any])), 'any-switch').note;
    expect(note).toContain(
      `settings.json is not valid JSON: ${join(project, '.claude', 'settings.local.json')} and ` +
        `settings.json is not valid JSON: ${join(project, '.claude', 'settings.json')}`,
    );
  });

  it('tells the user that each settings file must hold a JSON object, when the user settings is an array', async () => {
    writeFileSync(join(config, 'settings.json'), '[]');
    const diag = feature('diag-json', { kind: 'env', env: 'OMC_DIAG_JSON', on: '1', off: '0' });
    const findings = await diagnoseFeatureWith(
      { ...depsOf([diag]), pluginRoot: project, platform: process.platform, spawnProgram: childProcess.spawn },
      'diag-json',
      { loadedFromSettings: new Map<string, string>() },
    );
    expect(findings).toContainEqual(
      expect.objectContaining({
        status: 'problem',
        nextStep:
          'Check that the user settings.json and the project .claude/settings.json and .claude/settings.local.json each hold a JSON object.',
      }),
    );
  });
});

describe('panel changes (applyChanges)', () => {
  let root: string;
  let config: string;
  let project: string;
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-panel-apply-'));
    config = join(root, 'claude');
    project = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(config, { recursive: true });
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const settingsPath = (): string => join(config, 'settings.json');
  const readSettings = (): Record<string, unknown> => JSON.parse(readFileSync(settingsPath(), 'utf8')) as Record<string, unknown>;

  function depsWith(features: FeatureEntry[], adapter: FeatureAdapter, env: NodeJS.ProcessEnv = {}): PanelDeps {
    return { registry: registryOf(features), env, cwd: project, home, adapters: adaptersWith(adapter) };
  }

  const ENV_SWITCH: Switch = { kind: 'env', env: 'OMC_APPLY_SWITCH', on: '1', off: '0' };

  it('writes one change, reports it changed, and the next load shows it', async () => {
    const deps = depsWith([feature('apply-switch', ENV_SWITCH)], commandAdapter().adapter);
    const view = viewOf(loadPanelWith(deps), 'apply-switch');
    const results = await applyChangesWith(deps, [{ target: { feature: 'apply-switch' }, to: 'on', expected: view.revision }]);
    expect(results.map((result) => result.status)).toEqual(['changed']);
    expect(readSettings()).toEqual({ env: { OMC_APPLY_SWITCH: '1' } });
    expect(viewOf(loadPanelWith(deps), 'apply-switch').state).toBe('on');
  });

  it('refuses a change made on a revision that the file has since moved past', async () => {
    const deps = depsWith([feature('apply-switch', ENV_SWITCH)], commandAdapter().adapter);
    const view = viewOf(loadPanelWith(deps), 'apply-switch');
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_APPLY_SWITCH: '0' } }));
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'apply-switch' }, to: 'on', expected: view.revision }]);
    expect(result.status).toBe('refused');
    expect(readSettings()).toEqual({ env: { OMC_APPLY_SWITCH: '0' } });
  });

  it('refuses a value the registry does not know unless force is set', async () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_APPLY_SWITCH: 'INVENTED-TOKEN-52' } }));
    const deps = depsWith([feature('apply-switch', ENV_SWITCH)], commandAdapter().adapter);
    const view = viewOf(loadPanelWith(deps), 'apply-switch');
    const [refused] = await applyChangesWith(deps, [{ target: { feature: 'apply-switch' }, to: 'on', expected: view.revision }]);
    expect(refused.status).toBe('refused');
    expect(refused.message).not.toContain('INVENTED-TOKEN-52');
    const [forced] = await applyChangesWith(deps, [
      { target: { feature: 'apply-switch' }, to: 'on', expected: view.revision, force: true },
    ]);
    expect(forced.status).toBe('changed');
    expect(readSettings()).toEqual({ env: { OMC_APPLY_SWITCH: '1' } });
  });

  it('keeps the items of a list that the change does not name', async () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_ENABLE_TOOLS: 'foo' } }));
    const deps = depsWith([feature('group-teams', { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'teams' })], commandAdapter().adapter);
    const view = viewOf(loadPanelWith(deps), 'group-teams');
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'group-teams' }, to: 'on', expected: view.revision }]);
    expect(result.status).toBe('changed');
    expect(readSettings()).toEqual({ env: { OMC_ENABLE_TOOLS: 'foo,teams' } });
  });

  it('refuses to replace a list variable that is not text, and names the way to fix it by hand', async () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_ENABLE_TOOLS: ['teams'] } }));
    const deps = depsWith([feature('list-bad', { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'teams' })], commandAdapter().adapter);
    const view = viewOf(loadPanelWith(deps), 'list-bad');
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'list-bad' }, to: 'on', expected: view.revision }]);
    expect(result.status).toBe('refused');
    expect(result.message).toContain('switched by hand: Fix it by hand in settings.json.');
    expect(readSettings()).toEqual({ env: { OMC_ENABLE_TOOLS: ['teams'] } });
  });

  it('refuses a list that is not text in settings.json with or without force, when a shell value sets the state', async () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_ENABLE_TOOLS: ['teams'] } }));
    const deps = depsWith([feature('list-shell', { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'teams' })], commandAdapter().adapter, {
      OMC_ENABLE_TOOLS: 'ssh',
    });
    const view = viewOf(loadPanelWith(deps), 'list-shell');
    expect(view).toMatchObject({ state: 'off', storedCustom: true });
    const [plain] = await applyChangesWith(deps, [{ target: { feature: 'list-shell' }, to: 'on', expected: view.revision }]);
    const [forced] = await applyChangesWith(deps, [
      { target: { feature: 'list-shell' }, to: 'on', expected: view.revision, force: true },
    ]);
    for (const result of [plain, forced]) {
      expect(result.status).toBe('refused');
      expect(result.message).toContain('Fix it by hand in settings.json.');
      expect(result.message).not.toContain('--force');
    }
    expect(readSettings()).toEqual({ env: { OMC_ENABLE_TOOLS: ['teams'] } });
  });

  it('refuses to replace a command variable whose stored value is unknown, though the shell value is known', async () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_CMD_STORED: 'INVENTED-TOKEN-385' } }));
    const { adapter, calls } = commandAdapter();
    const deps = depsWith(
      [feature('cmd-stored', { kind: 'command', adapter: 'telemetry', env: { env: 'OMC_CMD_STORED', on: '1', off: '0' } })],
      adapter,
      { OMC_CMD_STORED: '0' },
    );
    const view = viewOf(loadPanelWith(deps), 'cmd-stored');
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'cmd-stored' }, to: 'on', expected: view.revision }]);
    expect(result.status).toBe('refused');
    expect(result.message).toContain('--force');
    expect(JSON.stringify(result)).not.toContain('INVENTED-TOKEN-385');
    expect(calls).toHaveLength(0);
  });

  it('runs no command when settings.json cannot be read', async () => {
    writeFileSync(settingsPath(), '{ "env": { "OMC_APPLY_SWITCH": "INVENTED-TOKEN-61" ');
    const { adapter, calls } = commandAdapter();
    const deps = depsWith(
      [
        feature('apply-switch', ENV_SWITCH),
        feature('apply-command', { kind: 'command', adapter: 'telemetry', item: 'alpha' }),
      ],
      adapter,
    );
    const results = await applyChangesWith(deps, [
      { target: { feature: 'apply-switch' }, to: 'on', expected: viewOf(loadPanelWith(deps), 'apply-switch').revision },
      { target: { feature: 'apply-command' }, to: 'on', expected: viewOf(loadPanelWith(deps), 'apply-command').revision },
    ]);
    expect(results.map((result) => result.status)).toEqual(['failed', 'skipped']);
    expect(JSON.stringify(results)).not.toContain('INVENTED-TOKEN-61');
    expect(calls).toHaveLength(0);
  });

  it('keeps the result of the first command when the second one fails', async () => {
    const { adapter } = commandAdapter(['beta']);
    const features = [
      feature('command-alpha', { kind: 'command', adapter: 'telemetry', item: 'alpha' }),
      feature('command-beta', { kind: 'command', adapter: 'telemetry', item: 'beta' }),
    ];
    const deps = depsWith(features, adapter);
    const model = loadPanelWith(deps);
    const seen: ChangeResult[] = [];
    const results = await applyChangesWith(
      deps,
      [
        { target: { feature: 'command-alpha' }, to: 'on', expected: viewOf(model, 'command-alpha').revision },
        { target: { feature: 'command-beta' }, to: 'on', expected: viewOf(model, 'command-beta').revision },
      ],
      (result) => seen.push(result),
    );
    expect(results.map((result) => result.status)).toEqual(['changed', 'failed']);
    expect(seen.map((result) => result.status)).toEqual(['changed', 'failed']);
  });

  it('writes the variable of a command before the command runs', async () => {
    const { adapter, calls } = commandAdapter();
    const deps = depsWith(
      [
        feature('command-with-variable', {
          kind: 'command',
          adapter: 'telemetry',
          item: 'gamma',
          env: { env: 'OMC_COMMAND_VARIABLE', on: '1', off: '0' },
        }),
      ],
      adapter,
    );
    const view = viewOf(loadPanelWith(deps), 'command-with-variable');
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'command-with-variable' }, to: 'on', expected: view.revision }]);
    expect(result.status).toBe('changed');
    expect(readSettings()).toEqual({ env: { OMC_COMMAND_VARIABLE: '1' } });
    expect(calls).toEqual([{ to: 'on', item: 'gamma' }]);
  });

  it('refuses a config switch whose key changed after the panel read it', async () => {
    const configFile = join(config, '.omc-config.json');
    writeFileSync(configFile, JSON.stringify({ panel: { switchOn: false } }));
    const deps = depsWith(
      [feature('config-switch', { kind: 'config', file: 'omc-config', path: 'panel.switchOn', on: true, off: false })],
      commandAdapter().adapter,
    );
    const view = viewOf(loadPanelWith(deps), 'config-switch');
    writeFileSync(configFile, JSON.stringify({ panel: { switchOn: true } }));
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'config-switch' }, to: 'off', expected: view.revision }]);
    expect(result.status).toBe('refused');
    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual({ panel: { switchOn: true } });
  });

  it('refuses a manual switch and names its instruction', async () => {
    const deps = depsWith(
      [feature('by-hand', { kind: 'manual', env: 'OMC_BY_HAND', howTo: 'Set OMC_BY_HAND in your shell profile.' })],
      commandAdapter().adapter,
    );
    const view = viewOf(loadPanelWith(deps), 'by-hand');
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'by-hand' }, to: 'on', expected: view.revision }]);
    expect(result.status).toBe('refused');
    expect(result.message).toContain('Set OMC_BY_HAND in your shell profile.');
  });

  it('refuses an unknown feature without writing anything', async () => {
    const deps = depsWith([feature('apply-switch', ENV_SWITCH)], commandAdapter().adapter);
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'no-such-feature' }, to: 'on', expected: 'x' }]);
    expect(result.status).toBe('refused');
    expect(result.message).toContain('no-such-feature');
  });
});

describe('second sources, and the variable of a command', () => {
  let root: string;
  let config: string;
  let project: string;
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-panel-sources-'));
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
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const userSettings = (env: Record<string, string>): void => writeFileSync(join(config, 'settings.json'), JSON.stringify({ env }));
  const settingsText = (): string => readFileSync(join(config, 'settings.json'), 'utf8');
  const depsOf = (features: FeatureEntry[], adapter: FeatureAdapter): PanelDeps => ({
    registry: registryOf(features),
    env: {},
    cwd: project,
    home,
    adapters: adaptersWith(adapter),
  });
  const viewIn = (deps: PanelDeps, id: string): FeatureView => viewOf(loadPanelWith(deps), id);
  const reading = (state: ViewState): FeatureAdapter => ({ read: () => ({ state }), apply: async () => ({ ok: true, message: '' }) });

  const listItem: Switch = { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'homeassistant' };
  const envItem: Switch = { kind: 'env', env: 'OMC_HOMEASSISTANT', on: '1', off: '0' };
  // The tool group and the channel read different second sources: see readers.ts.
  const group = (id: string): FeatureEntry =>
    feature(id, listItem, { reader: 'HOMEASSISTANT_TOOLS', whenUnset: { state: 'depends', note: 'Also on through OMC_HOMEASSISTANT=1.' } });
  const channel = (id: string): FeatureEntry =>
    feature(id, envItem, { reader: 'HOMEASSISTANT', whenUnset: { state: 'depends', note: 'Also on through a list that names homeassistant.' } });

  it('a list switch that is off reads the second source in settings.json, so OMC_HOMEASSISTANT=1 turns it on', () => {
    userSettings({ OMC_HOMEASSISTANT: '1' });
    const deps = depsOf([group('ha-group'), channel('ha-notify')], reading('off'));
    expect(viewIn(deps, 'ha-group')).toMatchObject({ state: 'on' });
  });

  it('a list that names another tool keeps the second source of Home Assistant, and the note says so', () => {
    userSettings({ OMC_ENABLE_TOOLS: 'other', OMC_HOMEASSISTANT: '1' });
    const deps = depsOf([group('ha-group'), channel('ha-notify')], reading('off'));
    const view = viewIn(deps, 'ha-group');
    expect(view.state).toBe('on');
    expect(view.note).toContain('Also on through another variable');
  });

  it('OMC_HOMEASSISTANT=0 does not turn Home Assistant off while the list names it: nothing is written and the feature stays on', async () => {
    userSettings({ OMC_HOMEASSISTANT: '0', OMC_ENABLE_TOOLS: 'homeassistant' });
    const deps = depsOf([group('ha-group'), channel('ha-notify')], reading('off'));
    const before = settingsText();
    const view = viewIn(deps, 'ha-notify');
    expect(view.state).toBe('on');
    expect(view.note).toContain('OMC_ENABLE_TOOLS');

    const [result] = await applyChangesWith(deps, [{ target: { feature: 'ha-notify' }, to: 'off', expected: view.revision }]);
    expect(result.status).toBe('unchanged');
    expect(settingsText()).toBe(before);
    expect(viewIn(deps, 'ha-notify').state).toBe('on');
  });

  it('a tool group that only OMC_HOMEASSISTANT=1 switches on: its own list has nothing to remove, and the note names that variable alone', async () => {
    userSettings({ OMC_HOMEASSISTANT: '1' });
    const deps = depsOf([group('ha-group'), channel('ha-notify')], reading('off'));
    const view = viewIn(deps, 'ha-group');
    expect(view).toMatchObject({ state: 'on', source: 'settings' });
    expect(view.note).toContain('OMC_HOMEASSISTANT=1');
    expect(view.note).not.toContain('OMC_CHANNEL_SOURCES');

    const before = settingsText();
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'ha-group' }, to: 'off', expected: view.revision }]);
    expect(result.status).toBe('unchanged');
    expect(settingsText()).toBe(before);
    expect(viewIn(deps, 'ha-group').state).toBe('on');
  });

  it('disabling a switch that is on writes it off, and the feature stays on through another variable', async () => {
    userSettings({ OMC_HOMEASSISTANT: '1', OMC_ENABLE_TOOLS: 'homeassistant' });
    const deps = depsOf([group('ha-group'), channel('ha-notify')], reading('off'));
    const view = viewIn(deps, 'ha-notify');
    expect(view.state).toBe('on');

    const [result] = await applyChangesWith(deps, [{ target: { feature: 'ha-notify' }, to: 'off', expected: view.revision }]);
    expect(result.status).toBe('changed');
    expect(JSON.parse(settingsText())).toEqual({ env: { OMC_HOMEASSISTANT: '0', OMC_ENABLE_TOOLS: 'homeassistant' } });
    const after = viewIn(deps, 'ha-notify');
    expect(after.state).toBe('on');
    expect(after.note).toContain('OMC_ENABLE_TOOLS');
  });

  it('on the real registry, the tool group follows OMC_HOMEASSISTANT=1 alone, and a channel list does not switch it on', () => {
    const toolGroup = (env: NodeJS.ProcessEnv) =>
      viewOf(
        loadPanelWith({ registry: REGISTRY, env, cwd: project, home, adapters: adaptersWith(commandAdapter().adapter) }),
        'tools-homeassistant',
      );
    expect(toolGroup({ OMC_HOMEASSISTANT: '1' })).toMatchObject({ state: 'on' });
    expect(toolGroup({ OMC_CHANNEL_SOURCES: 'homeassistant' })).toMatchObject({ state: 'off' });
  });

  it('a list in OMC_CHANNEL_SOURCES does not switch the tool group on, and it does switch the channel on', () => {
    userSettings({ OMC_ENABLE_TOOLS: 'ssh', OMC_CHANNEL_SOURCES: 'homeassistant' });
    const model = loadPanelWith(depsOf([group('ha-group'), channel('ha-notify')], reading('off')));
    expect(viewOf(model, 'ha-group')).toMatchObject({ state: 'off' });
    expect(viewOf(model, 'ha-notify')).toMatchObject({ state: 'on' });
  });

  it('OMC_HOMEASSISTANT=0 does not stop the channel while OMC_CHANNEL_SOURCES names it, and the tool group stays off', () => {
    userSettings({ OMC_HOMEASSISTANT: '0', OMC_CHANNEL_SOURCES: 'homeassistant' });
    const model = loadPanelWith(depsOf([group('ha-group'), channel('ha-notify')], reading('off')));
    expect(viewOf(model, 'ha-notify')).toMatchObject({ state: 'on' });
    expect(viewOf(model, 'ha-group')).toMatchObject({ state: 'off' });
  });

  it('a command whose variable is on, but whose registration is off, is off and says the feature is not running', () => {
    userSettings({ OMC_CMD_SWITCH: '1' });
    const cmd = feature('cmd-off', { kind: 'command', adapter: 'mobile', item: 'x', env: { env: 'OMC_CMD_SWITCH', on: '1', off: '0' } });
    const view = viewIn(depsOf([cmd], reading('off')), 'cmd-off');
    expect(view.state).toBe('off');
    expect(view.note).toContain('not running');
  });

  it('a command whose variable is off, but whose registration stays, is on and says the registration stays', () => {
    userSettings({ OMC_CMD_SWITCH: '0' });
    const cmd = feature('cmd-on', { kind: 'command', adapter: 'mobile', item: 'x', env: { env: 'OMC_CMD_SWITCH', on: '1', off: '0' } });
    const view = viewIn(depsOf([cmd], reading('on')), 'cmd-on');
    expect(view.state).toBe('on');
    expect(view.note).toContain('still registered');
  });

  it('says that a command switch has no reset, and that an env switch has one', () => {
    const cmd = feature('cmd-reset', { kind: 'command', adapter: 'mobile', item: 'z' });
    const env = feature('env-reset', { kind: 'env', env: 'OMC_ENV_RESET', on: '1', off: '0' });
    const model = loadPanelWith(depsOf([cmd, env], reading('off')));
    expect(viewOf(model, 'cmd-reset').canReset).toBe(false);
    expect(viewOf(model, 'env-reset').canReset).toBe(true);
  });

  it('lists the alternatives of each feature need, and no other need', () => {
    const needy = feature('needy', { kind: 'env', env: 'OMC_NEEDY', on: '1', off: '0' }, {
      needs: [
        { kind: 'feature', anyOf: ['alpha', 'beta'] },
        { kind: 'env', anyOf: ['OMC_NEEDY_KEY'] },
      ],
    });
    const model = loadPanelWith(depsOf([needy], reading('off')));
    expect(viewOf(model, 'needy').requires).toEqual([['alpha', 'beta']]);
  });

  it('a command that fails after its variable was written says that the variable is already saved', async () => {
    const failing: FeatureAdapter = { read: () => ({ state: 'off' }), apply: async () => ({ ok: false, message: 'The server did not start.' }) };
    const cmd = feature('cmd-failing', { kind: 'command', adapter: 'mobile', item: 'y', env: { env: 'OMC_CMD_WRITTEN', on: '1', off: '0' } });
    const deps = depsOf([cmd], failing);
    const view = viewIn(deps, 'cmd-failing');
    const [result] = await applyChangesWith(deps, [{ target: { feature: 'cmd-failing' }, to: 'on', expected: view.revision }]);
    expect(result.status).toBe('failed');
    expect(result.message).toContain('The server did not start.');
    expect(result.message).toContain('OMC_CMD_WRITTEN was already written to settings.json.');
    expect(JSON.parse(settingsText())).toEqual({ env: { OMC_CMD_WRITTEN: '1' } });
  });

  it('skips a command that a stop reaches before it starts, and names the variable it already wrote', async () => {
    let stop = false;
    const calls: string[] = [];
    const adapter: FeatureAdapter = {
      read: () => ({ state: 'off' }),
      apply: async (_to, opts) => {
        calls.push(opts.item ?? '');
        // A signal that arrives while the command runs; it is seen once the command has returned.
        setImmediate(() => {
          stop = true;
        });
        return { ok: true, message: `${opts.item} done` };
      },
    };
    const deps = depsOf(
      [
        feature('command-first', {
          kind: 'command',
          adapter: 'telemetry',
          item: 'first',
          env: { env: 'OMC_STOP_FIRST', on: '1', off: '0' },
        }),
        feature('command-second', {
          kind: 'command',
          adapter: 'telemetry',
          item: 'second',
          env: { env: 'OMC_STOP_SECOND', on: '1', off: '0' },
        }),
      ],
      adapter,
    );
    const results = await applyChangesWith(
      deps,
      [
        { target: { feature: 'command-first' }, to: 'on', expected: viewIn(deps, 'command-first').revision },
        { target: { feature: 'command-second' }, to: 'on', expected: viewIn(deps, 'command-second').revision },
      ],
      undefined,
      () => stop,
    );
    expect(results.map((result) => result.status)).toEqual(['changed', 'skipped']);
    expect(results[1].message).toContain('OMC_STOP_SECOND was already written to settings.json.');
    expect(calls).toEqual(['first']);
    expect(JSON.parse(settingsText())).toEqual({ env: { OMC_STOP_FIRST: '1', OMC_STOP_SECOND: '1' } });
  });
});

describe('missingNeeds', () => {
  const context = (overrides: Partial<NeedContext> = {}): NeedContext => ({
    envValue: () => undefined,
    processEnv: { PATH: '' },
    featureOn: () => false,
    config: () => ({ ok: true, present: false }),
    ...overrides,
  });

  it('says that a program is not on PATH, without starting it', () => {
    expect(missingNeeds([{ kind: 'program', anyOf: ['no-such-program-omc-test'] }], context())).toEqual([
      'no-such-program-omc-test is not on PATH.',
    ]);
  });

  it('says when an env variable is not set and gives no sentence when it is', () => {
    const needs = [{ kind: 'env' as const, anyOf: ['OMC_NEED_A', 'OMC_NEED_B'] }];
    expect(missingNeeds(needs, context())).toEqual(['Set OMC_NEED_A or OMC_NEED_B.']);
    expect(missingNeeds(needs, context({ envValue: (name) => (name === 'OMC_NEED_B' ? '1' : undefined) }))).toEqual([]);
  });

  it('needs the value in values when one is given, and any value without it', () => {
    const needs = [{ kind: 'env' as const, anyOf: ['X'], values: { X: '1' } }];
    expect(missingNeeds(needs, context({ envValue: () => '0' }))).toEqual(['Set X=1.']);
    expect(missingNeeds(needs, context({ envValue: () => '1' }))).toEqual([]);
    expect(missingNeeds([{ kind: 'env' as const, anyOf: ['X'] }], context({ envValue: () => '0' }))).toEqual([]);
  });

  it('names a feature that must be on, and a list item that is not in its list', () => {
    expect(missingNeeds([{ kind: 'feature', anyOf: ['alpha'] }], context())).toEqual(['Turn on alpha first.']);
    expect(
      missingNeeds([{ kind: 'listed', env: 'OMC_CHANNEL_SOURCES', item: 'email' }], context({ envValue: () => 'inbox' })),
    ).toEqual(['Add email to OMC_CHANNEL_SOURCES.']);
  });

  it('asks for a config key only when the key holds something', () => {
    const need = [{ kind: 'config' as const, file: 'omc-config' as const, path: 'autoCheck.repos' }];
    expect(missingNeeds(need, context())).toEqual(['Set autoCheck.repos in the config file.']);
    expect(missingNeeds(need, context({ config: () => ({ ok: true, present: true, value: {} }) }))).toHaveLength(1);
    expect(missingNeeds(need, context({ config: () => ({ ok: true, present: true, value: { a: 1 } }) }))).toEqual([]);
  });

  it('always reports a command, because the panel cannot see whether it runs', () => {
    expect(missingNeeds([{ kind: 'command', run: 'omc example daemon start' }], context())).toEqual([
      'Run `omc example daemon start`; the panel cannot see whether it is running.',
    ]);
  });

  it('checks only OMC_RUN_BUDGET_TOKENS for budget-enforce in active mode, and the USD limit in the other modes', () => {
    const budget = REGISTRY.features.find((feature) => feature.id === 'budget-enforce')?.needs ?? [];
    const env = (values: Record<string, string>) => context({ envValue: (name) => values[name] });
    expect(missingNeeds(budget, env({ OMC_BUDGET_ENFORCE: 'active', OMC_RUN_BUDGET_USD: '5' }))).toEqual([
      'Set OMC_RUN_BUDGET_TOKENS.',
    ]);
    expect(missingNeeds(budget, env({ OMC_BUDGET_ENFORCE: 'active', OMC_RUN_BUDGET_TOKENS: '1000' }))).toEqual([]);
    expect(missingNeeds(budget, env({ OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '5' }))).toEqual([]);
    expect(missingNeeds(budget, env({ OMC_BUDGET_ENFORCE: 'hard' }))).toEqual([
      expect.stringContaining('Or: Set OMC_RUN_BUDGET_USD or OMC_RUN_BUDGET_TOKENS.'),
    ]);
    expect(missingNeeds(budget, env({}))).toEqual([expect.stringContaining('Or: Set OMC_RUN_BUDGET_USD or OMC_RUN_BUDGET_TOKENS.')]);
  });

  it('a need with values holds only for the value it names: OMC_OBSERVATIONS=0 does not meet read-gate-history', () => {
    const history = REGISTRY.features.find((feature) => feature.id === 'read-gate-history')?.needs ?? [];
    const env = (values: Record<string, string>) => context({ envValue: (name) => values[name] });
    expect(missingNeeds(history, env({ OMC_OBSERVATIONS: '0' }))).toEqual(['Set OMC_OBSERVATIONS=1.']);
    expect(missingNeeds(history, env({ OMC_OBSERVATIONS: '1' }))).toEqual([]);
  });

  it('does not check a need whose condition does not hold', () => {
    const needs = [{ kind: 'env' as const, anyOf: ['OMC_NEED_X'], when: { env: 'OMC_NEED_MODE', value: 'on' } }];
    expect(missingNeeds(needs, context({ envValue: (name) => (name === 'OMC_NEED_MODE' ? 'off' : undefined) }))).toEqual([]);
    expect(missingNeeds(needs, context({ envValue: (name) => (name === 'OMC_NEED_MODE' ? 'on' : undefined) }))).toEqual([
      'Set OMC_NEED_X.',
    ]);
  });

  it('leaves out an any member whose condition does not hold, and reports the members that do hold', () => {
    const needs = [
      {
        kind: 'any' as const,
        of: [
          { kind: 'env' as const, anyOf: ['OMC_ANY_A'], when: { env: 'OMC_ANY_MODE', value: 'on' } },
          { kind: 'env' as const, anyOf: ['OMC_ANY_B'] },
        ],
      },
    ];
    expect(missingNeeds(needs, context({ envValue: (name) => (name === 'OMC_ANY_MODE' ? 'off' : undefined) }))).toEqual([
      'Set OMC_ANY_B.',
    ]);
    expect(missingNeeds(needs, context({ envValue: (name) => (name === 'OMC_ANY_B' ? '1' : undefined) }))).toEqual([]);
  });

  it('reports nothing for an any whose members all have conditions that do not hold', () => {
    const needs = [
      {
        kind: 'any' as const,
        of: [
          { kind: 'env' as const, anyOf: ['OMC_ANY_A'], when: { env: 'OMC_ANY_MODE', value: 'on' } },
          { kind: 'env' as const, anyOf: ['OMC_ANY_C'], when: { env: 'OMC_ANY_MODE', value: 'on' } },
        ],
      },
    ];
    expect(missingNeeds(needs, context({ envValue: (name) => (name === 'OMC_ANY_MODE' ? 'off' : undefined) }))).toEqual([]);
  });

  it('reports a platform and a Node version that do not match', () => {
    const other = process.platform === 'win32' ? 'linux' : 'win32';
    expect(missingNeeds([{ kind: 'platform', os: [other] }], context())).toEqual([`Works only on ${other}.`]);
    expect(missingNeeds([{ kind: 'node', major: 9999 }], context())).toEqual(['Needs Node.js 9999 or newer.']);
  });

  it('counts a named global on an older Node, and only an existing one', () => {
    expect(missingNeeds([{ kind: 'node', major: 9999, global: 'Array' }], context())).toEqual([]);
    expect(missingNeeds([{ kind: 'node', major: 9999, global: 'no-such-global-omc-test' }], context())).toEqual([
      'Needs Node.js 9999 or newer.',
    ]);
  });

  it('asks for the block of a notifications.enabled need that says blockRequired, since the environment alone is not enough for it', () => {
    const need = [{ kind: 'config' as const, file: 'omc-config' as const, path: 'notifications.enabled', blockRequired: true }];
    expect(missingNeeds(need, context())).toEqual(['Set notifications.enabled in the config file.']);
  });

  it('gives no notifications.enabled sentence without a notifications block, and one with a block that lacks it', () => {
    const need = [{ kind: 'config' as const, file: 'omc-config' as const, path: 'notifications.enabled' }];
    const noBlock = context({ config: () => ({ ok: true, present: false }) });
    expect(missingNeeds(need, noBlock)).toEqual([]);
    const blockWithoutEnabled = context({
      config: (_file, path) =>
        path === 'notifications' ? { ok: true, present: true, value: { telegram: { enabled: true } } } : { ok: true, present: false },
    });
    expect(missingNeeds(need, blockWithoutEnabled)).toEqual(['Set notifications.enabled in the config file.']);
  });

  it('counts reply listening on through OMC_REPLY_ENABLED or the reply section, and off otherwise', () => {
    const need = [{ kind: 'check' as const, name: 'reply-listening' as const }];
    const text = 'Turn on reply listening: set OMC_REPLY_ENABLED=true or notifications.reply.enabled.';
    expect(missingNeeds(need, context({ envValue: (name) => (name === 'OMC_REPLY_ENABLED' ? 'true' : undefined) }))).toEqual([]);
    expect(missingNeeds(need, context({ envValue: (name) => (name === 'OMC_REPLY_ENABLED' ? 'false' : undefined) }))).toEqual([text]);
    const fileOn = context({
      config: (_file, path) =>
        path === 'notifications.reply.enabled' ? { ok: true, present: true, value: true } : { ok: true, present: false },
    });
    expect(missingNeeds(need, fileOn)).toEqual([]);
    expect(missingNeeds(need, context())).toEqual([text]);
  });

  it('says a program version is not checked here', () => {
    const sentences = missingNeeds(
      [{ kind: 'program', anyOf: ['node'], minVersion: '20' }],
      context({ processEnv: { PATH: process.env.PATH ?? '' } }),
    );
    expect(sentences).toEqual(['Version 20 or newer is not checked here; omc doctor checks it.']);
  });

  it('meets an any need through one member, and joins the sentences of the others with Or', () => {
    const needs = [
      {
        kind: 'any' as const,
        of: [
          { kind: 'env' as const, anyOf: ['OMC_ANY_A'] },
          { kind: 'feature' as const, anyOf: ['alpha'] },
        ],
      },
    ];
    expect(missingNeeds(needs, context())).toEqual(['Set OMC_ANY_A. Or: Turn on alpha first.']);
    expect(missingNeeds(needs, context({ envValue: (name) => (name === 'OMC_ANY_A' ? '1' : undefined) }))).toEqual([]);
    expect(missingNeeds(needs, context({ featureOn: (id) => id === 'alpha' }))).toEqual([]);
  });

  it('lists the features of an any need as one choice only when every member is a feature need', () => {
    const features: Need = {
      kind: 'any',
      of: [
        { kind: 'feature', anyOf: ['alpha'] },
        { kind: 'feature', anyOf: ['beta'] },
      ],
    };
    expect(featureChoices(features)).toEqual([['alpha', 'beta']]);
    const mixed: Need = { kind: 'any', of: [{ kind: 'feature', anyOf: ['alpha'] }, { kind: 'env', anyOf: ['X'] }] };
    expect(featureChoices(mixed)).toEqual([]);
  });
});
