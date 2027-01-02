import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { catalog } from '../../features/feature-panel/catalog.js';
import { diagnoseFeature } from '../../features/feature-panel/diagnose.js';
import { applyChangesWith } from '../../features/feature-panel/panel.js';
import { conflictsOfFeature, placesOfFeature } from '../commands/features-bundle.js';
import { featuresCommand } from '../commands/features.js';
import type { Catalog } from '../../features/feature-panel/types.js';

vi.mock('../settings-env.js', () => ({ loadedFromSettings: new Map<string, string>() }));
vi.mock('../../features/feature-panel/diagnose.js', () => ({ diagnoseFeature: vi.fn() }));
vi.mock('../../features/feature-panel/panel.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/feature-panel/panel.js')>();
  return { ...actual, applyChangesWith: vi.fn(actual.applyChangesWith) };
});

/** The expected values come from one run of these commands. The chat-notifications bundle is the only one with data. */
const CODE_TELEGRAM = 'e709497f3319';
const CODE_TWO_ROUTES = '76d349052b8a';
const CODE_WITH_NOTIFY_SEND = 'ebb1ff6dd29e';
const CODE_WITHOUT_COMPACTION = '7fde1dd95133';
const CODE_DISABLE_BOTH = 'b2ce5f3688e5';
const CODE_SHELL_TELEGRAM = '9777bf99a869';

let home: string;
let config: string;
let settings: string;
let stdout: string[];
let stderr: string[];
let logSpy: MockInstance<typeof console.log>;
let errorSpy: MockInstance<typeof console.error>;
const savedEnv: Record<string, string | undefined> = {};

const output = (): string => stdout.join('\n');
const errors = (): string => stderr.join('\n');
const exitCodeNow = (): number => Number(process.exitCode ?? 0);

async function run(...args: string[]): Promise<void> {
  await featuresCommand().parseAsync(args, { from: 'user' });
}

function writeSettings(env: Record<string, string>): void {
  writeFileSync(settings, JSON.stringify({ env }, null, 2));
}

function savedSettings(): { env?: Record<string, string> } | undefined {
  return existsSync(settings) ? JSON.parse(readFileSync(settings, 'utf8')) : undefined;
}

beforeEach(() => {
  for (const name of ['CLAUDECODE', 'CLAUDE_CONFIG_DIR']) savedEnv[name] = process.env[name];
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('OMC_')) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
  }
  delete process.env.CLAUDECODE;
  home = mkdtempSync(join(tmpdir(), 'omc-bundle-home-'));
  config = join(home, 'claude-config');
  mkdirSync(config);
  settings = join(config, 'settings.json');
  process.env.CLAUDE_CONFIG_DIR = config;
  vi.spyOn(process, 'cwd').mockReturnValue(home);
  stdout = [];
  stderr = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.join(' '));
  });
  errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr.push(args.join(' '));
  });
  vi.mocked(diagnoseFeature).mockResolvedValue([]);
  vi.mocked(applyChangesWith).mockClear();
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe('omc features bundle list', () => {
  it('prints the bundles to start with first, then each group with its count', async () => {
    await run('bundle', 'list');
    expect(exitCodeNow()).toBe(0);
    // The starter rows come first, in the order of their `starter` numbers; each row begins with the bundle id.
    const starters = catalog.bundles
      .filter((bundle) => bundle.starter !== undefined)
      .sort((a, b) => (a.starter ?? 0) - (b.starter ?? 0));
    const lines = output().split('\n');
    expect(lines[0]).toBe('Good to start with');
    const rows = lines.filter((line) => /^  \S/.test(line));
    expect(rows.slice(0, starters.length).map((line) => line.trim().split(/\s+/)[0])).toEqual(starters.map((bundle) => bundle.id));
    // Each group heading names its bundles: the count of the messages group comes from the catalog.
    const messages = catalog.bundles.filter((bundle) => bundle.group === 'messages').length;
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^Messages and notifications  \\d+ of ${messages} on$`)));
    expect(existsSync(settings)).toBe(false);
  });

  it('--json gives each bundle once, with its state and counter and no revision or value', async () => {
    await run('bundle', 'list', '--json');
    const parsed = JSON.parse(output()) as { bundles: Array<{ id: string; state: string; counter: unknown }> };
    const ids = parsed.bundles.map((bundle) => bundle.id);
    expect(ids).toEqual(catalog.bundles.map((bundle) => bundle.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(parsed.bundles.find((bundle) => bundle.id === 'chat-notifications')).toMatchObject({
      state: 'off',
      counter: { kind: 'add-ons', on: 0, total: 9 },
    });
    expect(output()).not.toContain('revision');
  });

  it('--json and --group given before the bundle name work as they do after it', async () => {
    await run('--json', 'bundle', 'list', '--group', 'messages');
    const before = JSON.parse(output()) as { bundles: Array<{ id: string }> };
    expect(before.bundles.length).toBeGreaterThan(0);
    expect(before.bundles.every((bundle) => catalog.bundles.find((item) => item.id === bundle.id)?.group === 'messages')).toBe(true);
    stdout = [];
    await run('--json', 'bundle', 'show', 'chat-notifications');
    expect(JSON.parse(output())).toMatchObject({ bundle: { id: 'chat-notifications' } });
  });

  it('--group with an unknown group exits 2 and names the groups', async () => {
    await run('bundle', 'list', '--group', 'no-such-group');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain('unknown group; the groups are:');
  });
});

describe('omc features bundle show', () => {
  it('prints the guide, Used with, the members and their without texts', async () => {
    await run('bundle', 'show', 'chat-notifications');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain('Used with: /configure-notifications');
    expect(output()).toContain('Pick at least one: Where the messages go');
    expect(output()).toContain('Without it: No message when Claude Code shortens a long conversation.');
    expect(output()).toContain('Turn on: omc features bundle enable chat-notifications');
  });

  it('--json has the fields of the plan: bundle, guide, skills, members, choices, uses and conflicts', async () => {
    await run('bundle', 'show', 'chat-notifications', '--json');
    const parsed = JSON.parse(output()) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['bundle', 'choices', 'conflicts', 'guide', 'members', 'skills', 'uses']);
    expect(parsed.skills).toEqual(['configure-notifications']);
    expect(parsed.uses).toEqual([]);
    expect(parsed.conflicts).toEqual([]);
    expect(parsed.choices).toEqual([{ id: 'chat-platform', title: 'Where the messages go', pick: 'any' }]);
    const members = parsed.members as Array<{ feature: string; role: string; without?: string }>;
    expect(members.find((member) => member.feature === 'telegram')).toMatchObject({ role: 'route' });
    expect(members.find((member) => member.feature === 'notify-compaction')?.without).toBe(
      'No message when Claude Code shortens a long conversation.',
    );
  });

  it('an unknown bundle exits 2', async () => {
    await run('bundle', 'show', 'no-such-bundle');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain('unknown bundle: no-such-bundle');
  });
});

describe('omc features bundle enable', () => {
  it('with no route picked, prints the choice and exits 2 without saving', async () => {
    await run('bundle', 'enable', 'chat-notifications');
    expect(exitCodeNow()).toBe(2);
    expect(output()).toContain('Pick at least one: Where the messages go');
    expect(errors()).toContain('choose a route first with --pick');
    expect(savedSettings()).toBeUndefined();
  });

  it('--pick prints the preview with the plan code and the command that saves it, and saves nothing', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain('Chat notifications: 4 changes. Nothing is saved yet.');
    expect(output()).toContain('Sends data: Telegram notifications, Session notifications, Notice of a shortened conversation');
    expect(output()).toContain(`Plan: ${CODE_TELEGRAM}`);
    expect(output()).toContain(
      `To save: omc features bundle enable chat-notifications --pick telegram --plan ${CODE_TELEGRAM} --yes`,
    );
    expect(savedSettings()).toBeUndefined();
  });

  it('--plan with the same code and no --yes saves nothing and exits 0', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--plan', CODE_TELEGRAM);
    expect(exitCodeNow()).toBe(0);
    expect(savedSettings()).toBeUndefined();
  });

  it('--plan with another code and --yes exits 2 and saves nothing', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--plan', '000000000000', '--yes');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain(`The plan is now ${CODE_TELEGRAM}, not 000000000000`);
    expect(savedSettings()).toBeUndefined();
  });

  it('a paid route without --allow: the To save line has no --allow, and that line run as it is exits 2 and saves nothing', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'sms');
    expect(output()).toContain('To agree, add: --allow costs-money');
    const saveLine = output().split('\n').find((line) => line.startsWith('To save: ')) ?? '';
    expect(saveLine).toMatch(/^To save: omc features bundle enable chat-notifications --pick sms --plan \w+ --yes$/);
    stdout = [];
    stderr = [];
    process.exitCode = undefined;
    await run(...saveLine.slice('To save: omc features '.length).split(' '));
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain('Nothing was saved. To agree, add: --allow costs-money');
    expect(savedSettings()).toBeUndefined();
  });

  it('a paid route with --allow costs-money: the To save line carries that flag, and the line saves', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'sms', '--allow', 'costs-money');
    const saveLine = output().split('\n').find((line) => line.startsWith('To save: ')) ?? '';
    expect(saveLine).toContain(' --allow costs-money --plan ');
    stdout = [];
    process.exitCode = undefined;
    await run(...saveLine.slice('To save: omc features '.length).split(' '));
    expect(exitCodeNow()).toBe(0);
    expect(savedSettings()).toBeDefined();
  });

  it('--pick telegram --yes writes the four variables of the plan', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain('Saved 4 of 4 changes.');
    expect(savedSettings()?.env).toEqual({
      OMC_NOTIFY: '1',
      OMC_TELEGRAM: '1',
      OMC_NOTIFY_COMPACTION: '1',
      OMC_EVENT_LEDGER: '1',
    });
  });

  it('a save with a change that applies after a restart says so, in the sentence that omc features enable prints', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain('A change applies to the next Claude Code session.');
  });

  it('--json with --yes prints the saved result, the code and the undo commands', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes', '--json');
    expect(exitCodeNow()).toBe(0);
    const parsed = JSON.parse(output()) as { saved: boolean; code: string; undo: string[] };
    expect(parsed).toMatchObject({ saved: true, code: CODE_TELEGRAM });
    expect(parsed.undo).toContain('omc features reset telegram');
  });

  it('the undo of a switch that settings.json did not set is a reset; running every undo line leaves the file with no variables', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes', '--json');
    const { undo } = JSON.parse(output()) as { undo: string[] };
    expect(undo).toContain('omc features reset notify-compaction');
    expect(undo).not.toContain('omc features disable notify-compaction');
    for (const command of undo) {
      stdout = [];
      process.exitCode = undefined;
      await run(...command.slice('omc features '.length).split(' '));
      expect(exitCodeNow()).toBe(0);
    }
    expect(savedSettings()?.env).toEqual({});
  });

  it('the undo of a setting that settings.json did not set is an unset, and running it leaves no variable behind', async () => {
    await run('bundle', 'enable', 'mail-to-session', '--allow', 'costs-money', '--allow', 'removes-protection', '--yes', '--json');
    const { undo } = JSON.parse(output()) as { undo: string[] };
    expect(undo).toContain('omc features unset channel OMC_CHANNEL_MESSAGE_TOOL');
    expect(undo.some((command) => command.startsWith('omc features set '))).toBe(false);
    for (const command of undo) {
      stdout = [];
      process.exitCode = undefined;
      await run(...command.slice('omc features '.length).split(' '));
      expect(exitCodeNow()).toBe(0);
    }
    expect(savedSettings()?.env).toEqual({});
  });

  it('a switch that the config file turns off: its undo is a reset, and running it leaves no OMC_NOTIFY in settings', async () => {
    writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: false } }));
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes', '--json');
    expect(exitCodeNow()).toBe(0);
    expect(savedSettings()?.env?.OMC_NOTIFY).toBe('1');
    const { undo } = JSON.parse(output()) as { undo: string[] };
    expect(undo).toContain('omc features reset notify');
    expect(undo).not.toContain('omc features disable notify');
    for (const command of undo) {
      stdout = [];
      process.exitCode = undefined;
      await run(...command.slice('omc features '.length).split(' '));
      expect(exitCodeNow()).toBe(0);
    }
    expect(savedSettings()?.env?.OMC_NOTIFY).toBeUndefined();
  });

  it('a switch that the config file turns on: disabling it and running its undo leaves no OMC_NOTIFY in settings', async () => {
    writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: true } }));
    await run('bundle', 'disable', 'chat-notifications', '--yes', '--json');
    expect(exitCodeNow()).toBe(0);
    expect(savedSettings()?.env?.OMC_NOTIFY).toBe('0');
    const { undo } = JSON.parse(output()) as { undo: string[] };
    expect(undo).toContain('omc features reset notify');
    for (const command of undo) {
      stdout = [];
      process.exitCode = undefined;
      await run(...command.slice('omc features '.length).split(' '));
      expect(exitCodeNow()).toBe(0);
    }
    expect(savedSettings()?.env?.OMC_NOTIFY).toBeUndefined();
  });

  it('a switch that settings.json set before the save: its undo puts back the value the user set', async () => {
    writeSettings({ OMC_NOTIFY: '0' });
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes', '--json');
    expect(savedSettings()?.env?.OMC_NOTIFY).toBe('1');
    const { undo } = JSON.parse(output()) as { undo: string[] };
    expect(undo).toContain('omc features disable notify');
    expect(undo).not.toContain('omc features reset notify');
    for (const command of undo) {
      stdout = [];
      process.exitCode = undefined;
      await run(...command.slice('omc features '.length).split(' '));
      expect(exitCodeNow()).toBe(0);
    }
    expect(savedSettings()?.env?.OMC_NOTIFY).toBe('0');
  });

  it('a change that fails still prints its undo, since the variable of a command may already be written', async () => {
    vi.mocked(applyChangesWith).mockResolvedValueOnce([
      { target: { feature: 'telegram' }, status: 'failed', message: 'The write failed.' },
    ]);
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes');
    expect(exitCodeNow()).toBe(1);
    expect(output()).toContain('To undo:\n  omc features reset telegram');
  });

  it('two routes of an any choice are both planned', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--pick', 'discord');
    expect(output()).toContain('Chat notifications: 5 changes.');
    expect(output()).toContain(`Plan: ${CODE_TWO_ROUTES}`);
  });

  it('--pick of a feature that is no route exits 2', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'nope');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain('nope is not a route of this bundle.');
  });

  it('--with turns on a part that starts off', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--with', 'notify-send');
    expect(output()).toContain(`Plan: ${CODE_WITH_NOTIFY_SEND}`);
    expect(output()).toMatch(/notify-send\s+add-on\s+off -> on/);
  });

  it('--without leaves an add-on out and says so', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--without', 'notify-compaction');
    expect(output()).toContain(`Plan: ${CODE_WITHOUT_COMPACTION}`);
    expect(output()).toContain('notify-compaction  you left it out');
  });

  it('--with of a route exits 2', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--with', 'telegram');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain('telegram is not a part or add-on of this bundle.');
  });

  it('--allow with an unknown kind exits 2', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--allow', 'nope');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain('--allow takes costs-money or removes-protection, not nope');
  });

  it('a change that fails exits 1 and prints its result', async () => {
    vi.mocked(applyChangesWith).mockResolvedValueOnce([
      { target: { feature: 'telegram' }, status: 'failed', message: 'The write failed.' },
    ]);
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes');
    expect(exitCodeNow()).toBe(1);
    expect(errors()).toContain('Telegram notifications: failed. The write failed.');
  });
});

describe('omc features bundle disable', () => {
  it('a preview of a bundle that is on says what it turns off, and saves nothing', async () => {
    writeSettings({ OMC_TELEGRAM: '1', OMC_NOTIFY: '1' });
    await run('bundle', 'disable', 'chat-notifications');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain(`Plan: ${CODE_DISABLE_BOTH}`);
    expect(savedSettings()?.env).toEqual({ OMC_TELEGRAM: '1', OMC_NOTIFY: '1' });
  });

  it('--yes resets the route, writes notify off and reports the undo commands', async () => {
    writeSettings({ OMC_TELEGRAM: '1', OMC_NOTIFY: '1' });
    await run('bundle', 'disable', 'chat-notifications', '--yes');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain('Saved 2 of 2 changes.');
    expect(output()).toContain('omc features enable telegram');
    expect(savedSettings()?.env).toEqual({ OMC_NOTIFY: '0' });
  });

  it('--also of a feature that is not in the bundle exits 2', async () => {
    writeSettings({ OMC_TELEGRAM: '1' });
    await run('bundle', 'disable', 'chat-notifications', '--also', 'nope');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain('nope is not a feature of this bundle.');
  });

  it('a feature the plan keeps for removing protection: the lines name the command with --allow and each feature alone, and both work', async () => {
    writeSettings({ OMC_AUTO_CHECKPOINT: '1', OMC_PRESERVE_DIRTY: '1' });
    await run('bundle', 'disable', 'git-safety');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain('Nothing to turn off here.');
    expect(output()).toContain(
      'omc features bundle disable git-safety --also preserve-dirty --also auto-checkpoint --allow removes-protection',
    );
    expect(output()).toContain('omc features disable preserve-dirty');
    expect(output()).toContain('omc features disable auto-checkpoint');
    expect(savedSettings()?.env).toEqual({ OMC_AUTO_CHECKPOINT: '1', OMC_PRESERVE_DIRTY: '1' });

    stdout = [];
    await run('bundle', 'disable', 'git-safety', '--also', 'preserve-dirty', '--also', 'auto-checkpoint', '--allow', 'removes-protection');
    const saveLine = output().split('\n').find((line) => line.startsWith('To save: ')) ?? '';
    expect(saveLine).toContain(' --allow removes-protection --plan ');
    stdout = [];
    process.exitCode = undefined;
    await run(...saveLine.slice('To save: omc features '.length).split(' '));
    expect(exitCodeNow()).toBe(0);
    expect(savedSettings()?.env).toEqual({});

    writeSettings({ OMC_PRESERVE_DIRTY: '1' });
    stdout = [];
    await run('disable', 'preserve-dirty');
    expect(exitCodeNow()).toBe(0);
    expect(savedSettings()?.env).toEqual({ OMC_PRESERVE_DIRTY: '0' });
  });

  it('the printed command names the --also the user gave first, then the features still kept, and runs as printed', async () => {
    writeSettings({ OMC_AUTO_CHECKPOINT: '1', OMC_PRESERVE_DIRTY: '1' });
    await run('bundle', 'disable', 'git-safety', '--also', 'preserve-dirty');
    const printed =
      output()
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.startsWith('omc features bundle disable git-safety')) ?? '';
    expect(printed).toBe('omc features bundle disable git-safety --also preserve-dirty --also auto-checkpoint --allow removes-protection');
    expect(savedSettings()?.env).toEqual({ OMC_AUTO_CHECKPOINT: '1', OMC_PRESERVE_DIRTY: '1' });
    stdout = [];
    process.exitCode = undefined;
    await run(...`${printed} --yes`.slice('omc features '.length).split(' '));
    expect(exitCodeNow()).toBe(0);
    expect(savedSettings()?.env).toEqual({});
  });

  it('a disable plan without a protection to name prints no --allow line', async () => {
    writeSettings({ OMC_TELEGRAM: '1', OMC_NOTIFY: '1' });
    await run('bundle', 'disable', 'chat-notifications');
    expect(output()).not.toContain('removes-protection');
  });
});

describe('the places and the conflicts of a feature', () => {
  const catalog = {
    bundles: [
      {
        id: 'b-one',
        group: 'safety',
        title: 'Bundle one',
        summary: 'A bundle for the test.',
        core: [{ feature: 'core-f' }],
        choices: [
          { id: 'one', title: 'Pick one', pick: 'one', of: [{ feature: 'route-f' }] },
          { id: 'all', title: 'All parts', pick: 'all', of: [{ feature: 'part-f' }] },
        ],
        addons: [{ feature: 'addon-f', without: 'Nothing else.' }],
        uses: [{ anyOf: ['uses-f', 'other-f'] }],
        skills: [],
      },
    ],
    standalone: [],
    conflicts: [{ a: 'core-f', b: 'pair-f', text: 'They fight over the file.' }, { a: 'pair-g', b: 'core-f', text: 'Second pair.' }],
    guides: { bundles: {}, features: {}, options: {} },
  } as unknown as Catalog;

  it('lists each place of the feature: core, route, part, add-on and a uses list', () => {
    expect(placesOfFeature(catalog, 'core-f')).toEqual([{ id: 'b-one', title: 'Bundle one', role: 'core' }]);
    expect(placesOfFeature(catalog, 'route-f')).toEqual([{ id: 'b-one', title: 'Bundle one', role: 'route', choice: 'Pick one' }]);
    expect(placesOfFeature(catalog, 'part-f')).toEqual([{ id: 'b-one', title: 'Bundle one', role: 'part', choice: 'All parts' }]);
    expect(placesOfFeature(catalog, 'addon-f')).toEqual([{ id: 'b-one', title: 'Bundle one', role: 'addon' }]);
    expect(placesOfFeature(catalog, 'other-f')).toEqual([{ id: 'b-one', title: 'Bundle one', role: 'uses' }]);
  });

  it('gives nothing for a feature in no bundle', () => {
    expect(placesOfFeature(catalog, 'no-such-f')).toEqual([]);
    expect(conflictsOfFeature(catalog, 'no-such-f')).toEqual([]);
  });

  it('gives each pair that names the feature, on either side, with the other feature', () => {
    expect(conflictsOfFeature(catalog, 'core-f')).toEqual([
      { other: 'pair-f', text: 'They fight over the file.' },
      { other: 'pair-g', text: 'Second pair.' },
    ]);
    expect(conflictsOfFeature(catalog, 'pair-f')).toEqual([{ other: 'core-f', text: 'They fight over the file.' }]);
  });
});

describe('a Claude Code session keeps the file, not the shell value', () => {
  it('a shell value that the file lacks is dropped: enable writes the variable and notes the old value', async () => {
    process.env.CLAUDECODE = '1';
    process.env.OMC_TELEGRAM = '1';
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain('This session still holds an earlier value; start a new session.');
    expect(savedSettings()?.env?.OMC_TELEGRAM).toBe('1');
  });

  it('disable removes the variable from the file, and the next enable in the same session writes it again', async () => {
    writeSettings({ OMC_TELEGRAM: '1' });
    process.env.CLAUDECODE = '1';
    process.env.OMC_TELEGRAM = '1';
    await run('bundle', 'disable', 'chat-notifications', '--yes');
    expect(savedSettings()?.env?.OMC_TELEGRAM).toBeUndefined();
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes');
    expect(savedSettings()?.env?.OMC_TELEGRAM).toBe('1');
  });

  it('a single feature keeps its own list: tools-jq is added to the file list and the file list is what is saved', async () => {
    writeSettings({ OMC_ENABLE_TOOLS: 'mem,sqlite' });
    process.env.CLAUDECODE = '1';
    process.env.OMC_ENABLE_TOOLS = 'mem';
    await run('enable', 'tools-jq');
    expect(savedSettings()?.env?.OMC_ENABLE_TOOLS).toBe('mem,sqlite,jq');
  });

  it('a note of the bundle shows in the preview even when nothing is to turn off, and in show', async () => {
    process.env.CLAUDECODE = '1';
    process.env.OMC_TELEGRAM = '1';
    // Without OMC_NOTIFY, notify is depends and turning the bundle off writes it; settings.json at 0 makes it off, so nothing is to turn off.
    writeSettings({ OMC_NOTIFY: '0' });
    await run('bundle', 'disable', 'chat-notifications');
    expect(output()).toContain('Nothing to turn off here.');
    expect(output()).toContain('Note: This session still holds an earlier value; start a new session.');
    stdout = [];
    await run('bundle', 'show', 'chat-notifications');
    expect(output()).toContain('Note: This session still holds an earlier value; start a new session.');
  });

  it('outside a session the shell value stays: the route is already on and nothing is written', async () => {
    process.env.OMC_TELEGRAM = '1';
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram');
    expect(output()).toContain(`Plan: ${CODE_SHELL_TELEGRAM}`);
    expect(savedSettings()).toBeUndefined();
  });
});
