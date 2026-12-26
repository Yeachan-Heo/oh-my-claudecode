import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ADAPTERS } from '../../features/feature-panel/adapters/index.js';
import { diagnoseFeature } from '../../features/feature-panel/diagnose.js';
import { applyChangesWith } from '../../features/feature-panel/panel.js';
import { REGISTRY } from '../../features/feature-panel/registry.js';
import { featuresCommand } from '../commands/features.js';
import { loadedFromSettings } from '../settings-env.js';

vi.mock('../settings-env.js', () => ({ loadedFromSettings: new Map<string, string>() }));
vi.mock('../../features/feature-panel/diagnose.js', () => ({ diagnoseFeature: vi.fn() }));
vi.mock('../../features/feature-panel/panel.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/feature-panel/panel.js')>();
  return { ...actual, applyChangesWith: vi.fn(actual.applyChangesWith) };
});

const TOKEN = 'INVENTED-TOKEN-41';
/** The note that omc shows when a shell value wins over settings.json. */
const SHELL_NOTE_TEXT = 'omc commands use the shell value';

interface EnvSample {
  id: string;
  env: string;
  on: string;
  off: string;
}

/** Env switches of the registry that the CLI can write: no reader, and shown in a session or both. */
function envSamples(count: number): EnvSample[] {
  const samples: EnvSample[] = [];
  for (const feature of REGISTRY.features) {
    const sw = feature.switch;
    if (sw.kind !== 'env' || feature.reader !== undefined || feature.surface === 'cli') continue;
    samples.push({ id: feature.id, env: sw.env, on: sw.on, off: sw.off });
    if (samples.length === count) return samples;
  }
  throw new Error(`the registry needs ${count} env switches without a reader`);
}

/** A setting of a feature that is an env switch: the name the command writes, and its value for on. */
function envOption(): { feature: string; name: string; on: string } {
  for (const setting of REGISTRY.settings) {
    if (setting.kind === 'option' && setting.switch.kind === 'env') {
      return { feature: setting.feature, name: setting.name, on: setting.switch.on };
    }
  }
  throw new Error('the registry has no option that is an env switch');
}

/** A setting that the user types: the command must refuse to write it. */
function valueSetting(): { feature: string; name: string } {
  const setting = REGISTRY.settings.find((candidate) => candidate.kind === 'value');
  if (setting === undefined) throw new Error('the registry has no value setting');
  return { feature: setting.feature, name: setting.name };
}

function featureEntry(id: string) {
  const entry = REGISTRY.features.find((candidate) => candidate.id === id);
  if (entry === undefined) throw new Error(`the registry has no feature ${id}`);
  return entry;
}

/** True when text has a control character other than the line break. */
function hasControlCharacters(text: string): boolean {
  return /\p{Cc}/u.test(text.replace(/\n/g, ''));
}

async function run(...args: string[]): Promise<void> {
  await featuresCommand().parseAsync(args, { from: 'user' });
}

const exitCodeNow = (): number => process.exitCode ?? 0;

describe('omc features', () => {
  let home: string;
  let config: string;
  let settings: string;
  let saved: string | undefined;
  let savedOmc: Record<string, string>;
  let stdout: string[];
  let stderr: string[];
  let logSpy: MockInstance<typeof console.log>;
  let first: EnvSample;
  let second: EnvSample;

  beforeEach(() => {
    // The panel reads the shell and the project: the developer's variables and project files must not change what these tests see.
    savedOmc = {};
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('OMC_')) {
        savedOmc[name] = process.env[name] ?? '';
        delete process.env[name];
      }
    }
    home = mkdtempSync(join(tmpdir(), 'omc-features-cli-'));
    config = join(home, 'claude');
    mkdirSync(config, { recursive: true });
    settings = join(config, 'settings.json');
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    vi.spyOn(process, 'cwd').mockReturnValue(home);

    stdout = [];
    stderr = [];
    logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      stdout.push(args.join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderr.push(args.join(' '));
    });
    vi.mocked(diagnoseFeature).mockClear();
    vi.mocked(diagnoseFeature).mockResolvedValue([]);
    vi.mocked(applyChangesWith).mockClear();
    (loadedFromSettings as Map<string, string>).clear();
    [first, second] = envSamples(2);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    (loadedFromSettings as Map<string, string>).clear();
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('OMC_')) delete process.env[name];
    }
    Object.assign(process.env, savedOmc);
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const output = (): string => [...stdout, ...stderr].join('\n');

  /**
   * The preview of a change (effects and what is missing) is printed before applyChangesWith saves it: the log call of the
   * preview comes before the first call of applyChangesWith, by invocation order.
   */
  function expectPreviewBeforeSave(): void {
    const preview = logSpy.mock.calls.findIndex((args) => String(args[0]).startsWith('Before it is saved:'));
    expect(preview, 'a preview is printed').toBeGreaterThanOrEqual(0);
    const text = String(logSpy.mock.calls[preview][0]);
    expect(text).toContain('Effects');
    expect(text).toContain('Missing');
    const saved = vi.mocked(applyChangesWith).mock.invocationCallOrder[0];
    expect(saved, 'the change is saved').toBeDefined();
    expect(logSpy.mock.invocationCallOrder[preview]).toBeLessThan(saved);
  }

  describe('listing and showing', () => {
    it('with no argument prints the text of list, exits 0 and writes no control characters', async () => {
      await run();
      const bare = stdout.join('\n');
      expect(exitCodeNow()).toBe(0);
      expect(stderr).toEqual([]);
      expect(hasControlCharacters(bare)).toBe(false);

      stdout = [];
      await run('list');
      expect(stdout.join('\n')).toBe(bare);
    });

    it('lists every registry feature with its state, and list --json has only id, title, state and missing', async () => {
      await run('list', '--json');
      expect(exitCodeNow()).toBe(0);
      const parsed = JSON.parse(stdout.join('\n')) as { features: Array<Record<string, unknown>> };
      expect(parsed.features.map((feature) => feature.id)).toEqual(REGISTRY.features.map((feature) => feature.id));
      for (const feature of parsed.features) {
        expect(Object.keys(feature).sort()).toEqual(['id', 'missing', 'state', 'title']);
        expect(['on', 'off', 'not set', 'other']).toContain(feature.state);
      }
      expect(stdout.join('\n')).not.toContain('"settings"');
    });

    it('filters by group and by state, and refuses an unknown group without echoing its name', async () => {
      await run('list', '--group', 'messages', '--json');
      const messages = (JSON.parse(stdout.join('\n')) as { features: Array<{ id: string }> }).features.map((feature) => feature.id);
      expect(messages).toEqual(REGISTRY.features.filter((feature) => feature.group === 'messages').map((feature) => feature.id));

      await run('enable', first.id);
      stdout = [];
      await run('list', '--on', '--json');
      const on = (JSON.parse(stdout.join('\n')) as { features: Array<{ id: string }> }).features.map((feature) => feature.id);
      expect(on).toContain(first.id);
      expect(on).not.toContain('discord');

      stdout = [];
      stderr = [];
      process.exitCode = undefined;
      await run('list', '--group', 'no-such-group-TOKEN-41');
      expect(exitCodeNow()).toBe(2);
      expect(output()).toContain('unknown group');
      expect(output()).not.toContain('no-such-group-TOKEN-41');
    });

    it('show jev prints the effects and the instruction, and show --json has them too', async () => {
      const jev = featureEntry('jev');
      if (jev.switch.kind !== 'manual') throw new Error('jev is expected to be a manual switch');
      await run('show', 'jev');
      expect(exitCodeNow()).toBe(0);
      const text = stdout.join('\n');
      expect(text).toContain(jev.switch.howTo);
      for (const effect of jev.effects) expect(text).toContain(effect.text);
      expect(hasControlCharacters(text)).toBe(false);

      stdout = [];
      await run('show', 'jev', '--json');
      expect(stdout.join('\n')).toContain(jev.switch.howTo);
    });

    it('show --json leaves out every revision', async () => {
      await run('show', 'telegram', '--json');
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).not.toContain('revision');
    });

    it('show of an unknown feature exits 2 and names the list command', async () => {
      await run('show', 'no-such-feature');
      expect(exitCodeNow()).toBe(2);
      expect(stderr.join('\n')).toContain('unknown feature: no-such-feature; list them with: omc features list');
    });
  });

  describe('preview before saving', () => {
    it('enable prints the effects and what is missing before it saves', async () => {
      await run('enable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expectPreviewBeforeSave();
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '1' } });
      expect(stdout.join('\n')).toContain('telegram: on.');
      expect(hasControlCharacters(output())).toBe(false);
    });

    it('disable prints the effects and what is missing before it saves', async () => {
      await run('enable', 'telegram');
      stdout = [];
      logSpy.mockClear();
      vi.mocked(applyChangesWith).mockClear();

      await run('disable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expectPreviewBeforeSave();
      expect(stdout.join('\n')).toContain('telegram: off.');
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '0' } });
    });

    it('reset prints the effects and what is missing before it saves', async () => {
      await run('enable', 'telegram');
      stdout = [];
      logSpy.mockClear();
      vi.mocked(applyChangesWith).mockClear();

      await run('reset', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expectPreviewBeforeSave();
      expect(stdout.join('\n')).toContain('telegram: reset to its default.');
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: {} });
    });

    it('set prints the effects and what is missing before it saves', async () => {
      const option = envOption();
      await run('set', option.feature, option.name, 'on');
      expect(exitCodeNow()).toBe(0);
      expectPreviewBeforeSave();
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [option.name]: option.on } });
    });

    it('unset prints the effects and what is missing before it saves', async () => {
      const option = envOption();
      await run('set', option.feature, option.name, 'on');
      stdout = [];
      logSpy.mockClear();
      vi.mocked(applyChangesWith).mockClear();

      await run('unset', option.feature, option.name);
      expect(exitCodeNow()).toBe(0);
      expectPreviewBeforeSave();
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: {} });
    });

    it('a refused change still prints the preview first and exits 2', async () => {
      writeFileSync(settings, JSON.stringify({ env: { [first.env]: TOKEN } }));
      await run('enable', first.id);
      expect(exitCodeNow()).toBe(2);
      expectPreviewBeforeSave();
      expect(output()).not.toContain(TOKEN);
    });
  });

  describe('effects of a mode', () => {
    it('enable without --mode shows the effects of each mode, each with the mode it belongs to', async () => {
      const entry = featureEntry('budget-enforce');
      const modeEffect = entry.effects.find((effect) => effect.mode !== undefined && effect.when === 'on');
      if (modeEffect === undefined) throw new Error('budget-enforce is expected to have an effect of a mode');
      await run('enable', 'budget-enforce');
      expect(exitCodeNow()).toBe(0);
      const text = stdout.join('\n');
      expect(text).toContain(modeEffect.text);
      expect(text).toContain(`mode ${modeEffect.mode}`);
    });
  });

  describe('a saved change that another source still decides', () => {
    it('reports a saved disable that the shell still decides, names the shell and the variable, and exits 0', async () => {
      process.env.OMC_TELEGRAM = '1';
      await run('disable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '0' } });
      const text = stdout.join('\n');
      expect(text).toContain('saved to settings.json, but the shell still decides it: on (OMC_TELEGRAM)');
      expect(text).toContain('omc commands use the shell value');
    });

    it('reports an enable of a tool group that OMC_DISABLE_TOOLS names in the shell, and exits 0', async () => {
      process.env.OMC_DISABLE_TOOLS = 'telegram';
      await run('enable', 'tools-telegram');
      expect(exitCodeNow()).toBe(0);
      const text = stdout.join('\n');
      expect(text).toContain('saved to settings.json, but the shell still decides it: off');
      expect(text).toContain('Turned off by OMC_DISABLE_TOOLS.');
    });

    it('says nothing when the saved value is the one that decides', async () => {
      await run('enable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).not.toContain('still decides it');
    });
  });

  describe('Home Assistant: the tool group and the channel, both on', () => {
    const TOOL_GROUP = 'tools-homeassistant';
    const CHANNEL = 'homeassistant';

    /** The state of a feature as `list --json` shows it now. */
    async function stateOfNow(id: string): Promise<string | undefined> {
      stdout = [];
      await run('list', '--json');
      const features = (JSON.parse(stdout.join('\n')) as { features: Array<{ id: string; state: string }> }).features;
      return features.find((feature) => feature.id === id)?.state;
    }
    /** The env object of settings.json now. */
    const envNow = (): Record<string, unknown> =>
      (JSON.parse(readFileSync(settings, 'utf8')) as { env?: Record<string, unknown> }).env ?? {};
    const listedItems = (): string[] =>
      String(envNow().OMC_ENABLE_TOOLS ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '');
    /** Turns both on: the group names the item in OMC_ENABLE_TOOLS, the channel sets OMC_HOMEASSISTANT=1. */
    async function enableBoth(): Promise<void> {
      await run('enable', TOOL_GROUP);
      await run('enable', CHANNEL);
      expect(exitCodeNow()).toBe(0);
      stdout = [];
    }

    it('disabling the group first and then the channel turns both off, and both values are off in the file', async () => {
      await enableBoth();
      await run('disable', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('its own switch is off now, but the feature is still on');
      expect(await stateOfNow(TOOL_GROUP)).toBe('on');

      stdout = [];
      await run('disable', CHANNEL);
      expect(exitCodeNow()).toBe(0);
      expect(await stateOfNow(TOOL_GROUP)).toBe('off');
      expect(await stateOfNow(CHANNEL)).toBe('off');
      expect(envNow().OMC_HOMEASSISTANT).toBe('0');
      expect(listedItems()).not.toContain('homeassistant');
    });

    it('disabling the channel first and then the group turns both off, and both values are off in the file', async () => {
      await enableBoth();
      await run('disable', CHANNEL);
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('still on');
      expect(output()).toContain('OMC_ENABLE_TOOLS');
      expect(await stateOfNow(CHANNEL)).toBe('on');

      stdout = [];
      await run('disable', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      expect(await stateOfNow(TOOL_GROUP)).toBe('off');
      expect(await stateOfNow(CHANNEL)).toBe('off');
      expect(envNow().OMC_HOMEASSISTANT).toBe('0');
      expect(listedItems()).not.toContain('homeassistant');
    });

    it('resetting the channel first and then the group removes both values', async () => {
      await enableBoth();
      await run('reset', CHANNEL);
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('its own switch is reset now, but the feature is still on');
      expect(await stateOfNow(CHANNEL)).toBe('on');

      stdout = [];
      await run('reset', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      expect(await stateOfNow(TOOL_GROUP)).toBe('off');
      expect(await stateOfNow(CHANNEL)).toBe('off');
      expect(envNow().OMC_HOMEASSISTANT).toBeUndefined();
      expect(listedItems()).not.toContain('homeassistant');
    });

    it('resetting the group first and then the channel removes both values', async () => {
      await enableBoth();
      await run('reset', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('its own switch is reset now, but the feature is still on');
      expect(await stateOfNow(TOOL_GROUP)).toBe('on');

      stdout = [];
      await run('reset', CHANNEL);
      expect(exitCodeNow()).toBe(0);
      expect(await stateOfNow(TOOL_GROUP)).toBe('off');
      expect(await stateOfNow(CHANNEL)).toBe('off');
      expect(envNow().OMC_HOMEASSISTANT).toBeUndefined();
      expect(listedItems()).not.toContain('homeassistant');
    });

    it('disabling the group while only OMC_HOMEASSISTANT=1 keeps it on writes nothing and does not say it was saved', async () => {
      await run('enable', CHANNEL);
      stdout = [];
      await run('disable', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      const text = output();
      expect(text).toContain('already off, so nothing was saved, and the feature is still on');
      expect(text).toContain('OMC_HOMEASSISTANT=1');
      expect(text).not.toContain('saved to settings.json');
      expect(envNow().OMC_ENABLE_TOOLS).toBeUndefined();
      expect(await stateOfNow(TOOL_GROUP)).toBe('on');
    });
  });

  describe('changes', () => {
    it('disable prints its effects, saves the switch as off and exits 0', async () => {
      await run('enable', 'telegram');
      stdout = [];
      await run('disable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).toContain('telegram: off.');
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '0' } });
    });

    it('enable on a fresh install writes the switch, and the same change again is reported as already on', async () => {
      await run('enable', first.id);
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).toContain(`${first.id}: on.`);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [first.env]: first.on } });

      const bytes = readFileSync(settings, 'utf8');
      stdout = [];
      await run('enable', first.id);
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).toContain(`${first.id}: already on`);
      expect(readFileSync(settings, 'utf8')).toBe(bytes);
    });

    it('keeps the other keys of settings.json and copies the file once before the first change', async () => {
      const before = JSON.stringify({ theme: 'dark', env: { OTHER: 'x' }, hooks: { Stop: [] } }, null, 2);
      writeFileSync(settings, before);

      await run('enable', first.id);
      await run('enable', second.id);
      await run('disable', second.id);
      expect(exitCodeNow()).toBe(0);

      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({
        theme: 'dark',
        env: { OTHER: 'x', [first.env]: first.on, [second.env]: second.off },
        hooks: { Stop: [] },
      });
      expect(readFileSync(`${settings}.bak`, 'utf8')).toBe(before);
    });

    it('reset removes the switch from settings.json', async () => {
      await run('enable', 'telegram');
      stdout = [];
      await run('reset', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).toContain('telegram: reset to its default.');
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: {} });
    });

    it('set writes an option, unset removes it, and the other keys stay', async () => {
      const option = envOption();
      writeFileSync(settings, JSON.stringify({ theme: 'dark', env: { OTHER: 'x' } }));

      await run('set', option.feature, option.name, 'on');
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ theme: 'dark', env: { OTHER: 'x', [option.name]: option.on } });

      await run('unset', option.feature, option.name);
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ theme: 'dark', env: { OTHER: 'x' } });
    });

    it('set refuses a setting that the user types, and writes nothing', async () => {
      const value = valueSetting();
      await run('set', value.feature, value.name, 'on');
      expect(exitCodeNow()).toBe(2);
      expect(stderr.join('\n')).toContain('is a value you type');
      expect(existsSync(settings)).toBe(false);
    });

    it('set refuses a value that is not on, off or a mode, and a token given as that value appears nowhere', async () => {
      const option = envOption();
      await run('set', option.feature, option.name, TOKEN);
      expect(exitCodeNow()).toBe(2);
      expect(output()).not.toContain(TOKEN);
      expect(existsSync(settings)).toBe(false);

      stdout = [];
      stderr = [];
      await run('list', '--json');
      await run('show', option.feature, '--json');
      expect(output()).not.toContain(TOKEN);
    });

    it('a settings value the registry does not know is refused, unless --force replaces it, and never printed', async () => {
      writeFileSync(settings, JSON.stringify({ env: { [first.env]: TOKEN } }));

      await run('enable', first.id);
      expect(exitCodeNow()).toBe(2);
      expect(output()).toContain('set to another value');
      expect(output()).not.toContain(TOKEN);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [first.env]: TOKEN } });

      stdout = [];
      stderr = [];
      await run('list');
      expect(stdout.join('\n')).toMatch(new RegExp(`${first.id}\\s+other\\s`));
      await run('list', '--json');
      await run('show', first.id, '--json');
      await run('doctor', first.id, '--json');
      expect(output()).not.toContain(TOKEN);

      process.exitCode = undefined;
      await run('enable', first.id, '--force');
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [first.env]: first.on } });
    });

    it('writes through a symlinked settings.json and keeps the link', { skip: process.platform === 'win32' }, async () => {
      const dotfiles = join(home, 'dotfiles');
      mkdirSync(dotfiles, { recursive: true });
      const target = join(dotfiles, 'settings.json');
      writeFileSync(target, '{\n  "theme": "dark"\n}\n');
      symlinkSync(target, settings);

      await run('enable', first.id);
      expect(exitCodeNow()).toBe(0);
      expect(lstatSync(settings).isSymbolicLink()).toBe(true);
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ theme: 'dark', env: { [first.env]: first.on } });
    });

    it('an unknown feature exits 2 and writes nothing', async () => {
      await run('enable', 'no-such-feature');
      expect(exitCodeNow()).toBe(2);
      expect(stderr.join('\n')).toContain('unknown feature: no-such-feature; list them with: omc features list');
      expect(existsSync(settings)).toBe(false);
    });

    it('a settings.json that cannot be read exits non-zero, keeps the file, and never prints its text', async () => {
      const broken = `{ "env": { "${first.env}": "${TOKEN}" `;
      writeFileSync(settings, broken);

      await run('enable', first.id);
      expect(exitCodeNow()).toBe(1);
      expect(readFileSync(settings, 'utf8')).toBe(broken);
      expect(existsSync(`${settings}.bak`)).toBe(false);

      process.exitCode = undefined;
      await run('list');
      expect(exitCodeNow()).toBe(1);
      expect(output()).toContain(`settings.json is not valid JSON: ${settings}`);
      expect(output()).not.toContain(TOKEN);
    });

    it('a manual switch is refused with a non-zero exit and writes nothing', async () => {
      await run('enable', 'jev');
      expect(exitCodeNow()).toBe(2);
      expect(stderr.join('\n')).toContain('jev is switched by hand');
      expect(existsSync(settings)).toBe(false);
    });

    it('a partial failure exits 1: the switch is written, the command of the feature is not', async () => {
      vi.spyOn(ADAPTERS.mobile, 'apply').mockResolvedValue({ ok: false, message: 'The mobile server did not start.' });

      await run('enable', 'mobile');
      expect(exitCodeNow()).toBe(1);
      expect(stderr.join('\n')).toContain('The mobile server did not start.');
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_MOBILE: '1' } });
    });
  });

  describe('where a value comes from', () => {
    /** The loader of settings-env.ts sets a switch of settings.json in process.env and records it: this mirrors that. */
    function loadFromSettings(name: string, value: string): void {
      (loadedFromSettings as Map<string, string>).set(name, value);
      process.env[name] = value;
    }

    it('a switch that only settings.json sets has source settings, and turning it off gives no shell warning', async () => {
      writeFileSync(settings, JSON.stringify({ env: { [first.env]: first.on } }));
      loadFromSettings(first.env, first.on);

      await run('show', first.id, '--json');
      const before = JSON.parse(stdout.join('\n')) as { source: string; state: string; note?: string };
      expect(before).toMatchObject({ source: 'settings', state: 'on' });
      expect(before.note).toBeUndefined();

      stdout = [];
      stderr = [];
      await run('disable', first.id);
      expect(exitCodeNow()).toBe(0);
      expect(output()).not.toContain(SHELL_NOTE_TEXT);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [first.env]: first.off } });

      stdout = [];
      await run('show', first.id, '--json');
      const after = JSON.parse(stdout.join('\n')) as { source: string; state: string; note?: string };
      expect(after).toMatchObject({ source: 'settings', state: 'off' });
      expect(after.note).toBeUndefined();
    });

    it('the same switch set in the shell has source shell, and the shell value wins with its note', async () => {
      writeFileSync(settings, JSON.stringify({ env: { [first.env]: first.on } }));
      process.env[first.env] = first.off;

      await run('show', first.id, '--json');
      const view = JSON.parse(stdout.join('\n')) as { source: string; state: string; note?: string };
      expect(view).toMatchObject({ source: 'shell', state: 'off' });
      expect(view.note).toContain(SHELL_NOTE_TEXT);
    });
  });

  describe('doctor', () => {
    it('checks the feature it is given with the variables loaded from settings.json', async () => {
      await run('doctor', 'telegram');
      expect(diagnoseFeature).toHaveBeenCalledWith('telegram', { loadedFromSettings });
      expect(exitCodeNow()).toBe(0);
    });

    it('prints each finding and exits 1 when a finding is a problem', async () => {
      vi.mocked(diagnoseFeature).mockResolvedValue([
        { status: 'problem', message: 'The bot token is not set.', nextStep: 'Set it in your shell.' },
      ]);
      await run('doctor', 'telegram');
      expect(exitCodeNow()).toBe(1);
      expect(stdout.join('\n')).toContain('[problem] The bot token is not set.');
      expect(stdout.join('\n')).toContain('next: Set it in your shell.');
    });

    it('without an id checks the features that are on', async () => {
      await run('enable', 'telegram');
      vi.mocked(diagnoseFeature).mockClear();
      await run('doctor');
      const checked = vi.mocked(diagnoseFeature).mock.calls.map((call) => call[0]);
      expect(checked).toContain('telegram');
      expect(checked).not.toContain('discord');
    });

    it('an unknown feature exits 2 and checks nothing', async () => {
      await run('doctor', 'no-such-feature');
      expect(exitCodeNow()).toBe(2);
      expect(diagnoseFeature).not.toHaveBeenCalled();
    });
  });
});
