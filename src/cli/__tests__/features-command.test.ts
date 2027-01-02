import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ADAPTERS } from '../../features/feature-panel/adapters/index.js';
import { diagnoseFeature } from '../../features/feature-panel/diagnose.js';
import { applyChangesWith } from '../../features/feature-panel/panel.js';
import { catalog } from '../../features/feature-panel/catalog.js';
import { conflictsOfFeature, placesOfFeature } from '../commands/features-bundle.js';
import { loadableVariables, REGISTRY } from '../../features/feature-panel/registry.js';
import { featuresCommand } from '../commands/features.js';
import { loadedFromSettings } from '../settings-env.js';
import type { ChangeResult, ScreenDeps } from '../../features/feature-panel/types.js';
import { canShowScreen, runFeaturesScreen } from '../features-screen/terminal.js';

vi.mock('../settings-env.js', () => ({ loadedFromSettings: new Map<string, string>() }));
vi.mock('../features-screen/terminal.js', () => ({ canShowScreen: vi.fn(() => false), runFeaturesScreen: vi.fn(async () => 0) }));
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

/** An env switch with two modes that are not its on or off value, so that a mode is told apart from the state. */
function modeSample(): { feature: string; env: string; first: string; second: string } {
  for (const feature of REGISTRY.features) {
    const sw = feature.switch;
    if (sw.kind !== 'env' || feature.reader !== undefined || feature.surface === 'cli') continue;
    const plain = [sw.on, sw.off, ...(sw.onAlso ?? []), ...(sw.offAlso ?? [])];
    const modes = (sw.modes ?? []).map((mode) => mode.value).filter((value) => !plain.includes(value));
    if (modes.length >= 2) return { feature: feature.id, env: sw.env, first: modes[0], second: modes[1] };
  }
  throw new Error('the registry has no env switch with two modes');
}

/** An env switch whose mode is its on value, so that the mode of an on state is that value. */
function modeOnSample(): { feature: string; env: string; on: string } {
  for (const feature of REGISTRY.features) {
    const sw = feature.switch;
    if (sw.kind !== 'env' || feature.reader !== undefined || feature.surface === 'cli') continue;
    if ((sw.modes ?? []).some((mode) => mode.value === sw.on)) return { feature: feature.id, env: sw.env, on: sw.on };
  }
  throw new Error('the registry has no env switch whose on value is one of its modes');
}

/** A sub-switch of a feature that is an env switch with at least two modes: its feature, its name and its modes. */
function modeSettingSample(): { feature: string; name: string; modes: string[] } {
  for (const setting of REGISTRY.settings) {
    if (setting.kind !== 'option' || setting.switch.kind !== 'env') continue;
    const modes = (setting.switch.modes ?? []).map((mode) => mode.value);
    if (modes.length >= 2) return { feature: setting.feature, name: setting.name, modes };
  }
  throw new Error('the registry has no option with two modes');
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

const exitCodeNow = (): number => Number(process.exitCode ?? 0);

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
    delete process.env.CLAUDECODE;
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
    vi.mocked(canShowScreen).mockClear();
    vi.mocked(canShowScreen).mockReturnValue(false);
    vi.mocked(runFeaturesScreen).mockClear();
    vi.mocked(runFeaturesScreen).mockResolvedValue(0);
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
  /** The env object of settings.json now. */
  const settingsEnv = (): Record<string, unknown> =>
    (JSON.parse(readFileSync(settings, 'utf8')) as { env?: Record<string, unknown> }).env ?? {};
  /** The items of a comma list in settings.json now. */
  const itemsIn = (name: string): string[] =>
    String(settingsEnv()[name] ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  /** The state of a feature as `list --json` shows it now. */
  async function stateNow(id: string): Promise<string | undefined> {
    stdout = [];
    await run('list', '--json');
    const features = (JSON.parse(stdout.join('\n')) as { features: Array<{ id: string; state: string }> }).features;
    return features.find((feature) => feature.id === id)?.state;
  }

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

    it('lists every registry feature with its state, and list --json has only id, title, state, effective and missing', async () => {
      await run('list', '--json');
      expect(exitCodeNow()).toBe(0);
      const parsed = JSON.parse(stdout.join('\n')) as { features: Array<Record<string, unknown>> };
      expect(parsed.features.map((feature) => feature.id)).toEqual(REGISTRY.features.map((feature) => feature.id));
      for (const feature of parsed.features) {
        expect(Object.keys(feature).sort()).toEqual(['effective', 'id', 'missing', 'state', 'title']);
        expect(['on', 'off', 'not set', 'other']).toContain(feature.state);
        expect(['on', 'off', 'depends', 'custom']).toContain(feature.effective);
      }
      expect(stdout.join('\n')).not.toContain('"settings"');
    });

    it('list --json given before the subcommand name prints the same JSON as list --json', async () => {
      await run('--json', 'list');
      expect(exitCodeNow()).toBe(0);
      const parsed = JSON.parse(stdout.join('\n')) as { features: Array<{ id: string }> };
      expect(parsed.features.map((feature) => feature.id)).toEqual(REGISTRY.features.map((feature) => feature.id));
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

    it('show of a sub-switch with modes gives its source, its modes, and the modes in its change line', async () => {
      const sample = modeSettingSample();
      process.env[sample.name] = sample.modes[0];
      await run('show', sample.feature);
      expect(exitCodeNow()).toBe(0);
      const text = stdout.join('\n');
      expect(text).toContain(`  ${sample.name}: on, from the shell`);
      expect(text).toContain(`Mode: ${sample.modes[0]}`);
      expect(text).toContain(`Modes: ${sample.modes[0]} (`);
      expect(text).toContain(`Change: omc features set ${sample.feature} ${sample.name} on|off|${sample.modes.join('|')}`);
    });

    it('show of a list in settings.json with a value that is not text gives the way by hand, and no Turn on or off line', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_ENABLE_TOOLS: ['homeassistant', 3] } }));
      process.env.OMC_ENABLE_TOOLS = 'homeassistant';
      await run('show', 'tools-homeassistant');
      expect(exitCodeNow()).toBe(0);
      const text = stdout.join('\n');
      expect(text).toContain('How to set it: Fix it by hand in settings.json.');
      expect(text).not.toContain('Turn on or off:');
      expect(text).not.toContain('Change: omc features');
      expect(text).not.toContain('Reset: omc features');
    });

    it('show of a plain list in settings.json gives the Turn on or off line and no way by hand', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_ENABLE_TOOLS: 'homeassistant' } }));
      await run('show', 'tools-homeassistant');
      expect(exitCodeNow()).toBe(0);
      const text = stdout.join('\n');
      expect(text).toContain('Turn on or off: omc features enable|disable tools-homeassistant');
      expect(text).not.toContain('How to set it:');
    });

    it('show of a feature in a bundle prints its guide, its place in the bundle, and the JSON fields for them', async () => {
      const guide = catalog.guides.features.telegram;
      expect(guide).toBeDefined();
      await run('show', 'telegram');
      expect(exitCodeNow()).toBe(0);
      const text = stdout.join('\n');
      expect(text).toContain(`Does: ${guide.does}`);
      expect(text).toContain(`When: ${guide.when}`);
      expect(text).toContain(`After: ${guide.after}`);
      expect(text).toContain('Bundles:\n  Chat notifications (chat-notifications): a route of Where the messages go');
      expect(text).not.toContain('Conflicts:');

      stdout = [];
      await run('show', 'telegram', '--json');
      const parsed = JSON.parse(stdout.join('\n')) as Record<string, unknown>;
      expect(parsed).toMatchObject({ id: 'telegram', state: 'not set', guide, conflicts: [] });
      // Telegram is also a place of two other bundles (uses), so only its route in chat-notifications is named here.
      expect(parsed.bundle).toContainEqual({ id: 'chat-notifications', title: 'Chat notifications', role: 'route', choice: 'Where the messages go' });
    });

    it('show --json gives each setting the description of the guides, when it has one', async () => {
      const described = REGISTRY.settings.find((setting) => catalog.guides.options[setting.name] !== undefined);
      expect(described).toBeDefined();
      if (described === undefined) return;
      await run('show', described.feature, '--json');
      const parsed = JSON.parse(stdout.join('\n')) as { settings: Array<{ name: string; description?: string }> };
      const entry = parsed.settings.find((setting) => setting.name === described.name);
      expect(entry?.description).toBe(catalog.guides.options[described.name]);
    });

    it('show of a feature in no bundle and with no conflict prints no Bundles or Conflicts block, and empty lists in the JSON', async () => {
      const plain = REGISTRY.features.find(
        (feature) => placesOfFeature(catalog, feature.id).length === 0 && conflictsOfFeature(catalog, feature.id).length === 0,
      );
      expect(plain).toBeDefined();
      if (plain === undefined) return;
      await run('show', plain.id);
      const text = stdout.join('\n');
      expect(text).not.toContain('Bundles:');
      expect(text).not.toContain('Conflicts:');

      stdout = [];
      await run('show', plain.id, '--json');
      expect(JSON.parse(stdout.join('\n'))).toMatchObject({ guide: catalog.guides.features[plain.id] ?? null, bundle: [], conflicts: [] });
    });

    it('show --json leaves out every revision', async () => {
      await run('show', 'telegram', '--json');
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).not.toContain('revision');
    });

    it.each<string[]>([
      ['--json', 'show', 'telegram'],
      ['show', 'telegram', '--json'],
    ])('%j prints the JSON of show, whether the flag comes before or after the subcommand', async (...args: string[]) => {
      await run(...args);
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(stdout.join('\n'))).toMatchObject({ id: 'telegram' });
    });

    it('show of an unknown feature exits 2 and names the list command', async () => {
      await run('show', 'no-such-feature');
      expect(exitCodeNow()).toBe(2);
      expect(stderr.join('\n')).toContain('unknown feature; list them with: omc features list');
    });
  });

  describe('preview before saving', () => {
    it('enable prints the effects and what is missing before it saves', async () => {
      await run('enable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expectPreviewBeforeSave();
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '1' } });
      expect(stdout.join('\n')).toContain('saved to settings.json: OMC_TELEGRAM=1.');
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
      expect(stdout.join('\n')).toContain('saved to settings.json: OMC_TELEGRAM=0.');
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
      expect(stdout.join('\n')).toContain('saved to settings.json: OMC_TELEGRAM removed.');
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

  it('a repeated enable without --mode keeps the mode of a feature that is on', async () => {
    await run('enable', 'loop-guard', '--mode', 'stop');
    await run('enable', 'loop-guard');
    expect(settingsEnv().OMC_LOOP_GUARD).toBe('stop');
    await run('disable', 'loop-guard');
    expect(settingsEnv().OMC_LOOP_GUARD).toBe('off');
    expect(stdout.join('\n')).toContain('Before it is saved: loop-guard to off.');
    await run('enable', 'loop-guard');
    expect(settingsEnv().OMC_LOOP_GUARD).toBe('warn');
  });

  it('a repeated enable takes the mode from settings.json, not an older one from the shell', async () => {
    writeFileSync(settings, JSON.stringify({ env: { OMC_LOOP_GUARD: 'warn' } }));
    process.env.OMC_LOOP_GUARD = 'stop';
    await run('enable', 'loop-guard');
    expect(settingsEnv().OMC_LOOP_GUARD).toBe('warn');
  });

  it('set of a setting to on keeps the mode that settings.json holds', async () => {
    const sample = modeSettingSample();
    const last = sample.modes[sample.modes.length - 1];
    await run('set', sample.feature, sample.name, last);
    const saved = settingsEnv()[sample.name];
    await run('set', sample.feature, sample.name, 'on');
    expect(settingsEnv()[sample.name]).toBe(saved);
  });

  it('set of a setting to on falls back to its on value when settings.json holds its off value, which is also a mode', async () => {
    await run('set', 'jev', 'OMC_JEV_PLAN_MODE', 'off');
    expect(exitCodeNow()).toBe(0);
    expect(settingsEnv().OMC_JEV_PLAN_MODE).toBe('off');
    await run('set', 'jev', 'OMC_JEV_PLAN_MODE', 'on');
    expect(exitCodeNow()).toBe(0);
    expect(settingsEnv().OMC_JEV_PLAN_MODE).toBe('shadow');
  });

  it('a repeated enable of a feature with an adapter, whose switch has no modes, is not refused', async () => {
    await run('enable', 'guard-set');
    expect(exitCodeNow()).toBe(0);
    await run('enable', 'guard-set');
    expect(exitCodeNow()).toBe(0);
  });

  it('list says what the default gives for a feature that is not set', async () => {
    await run('list', '--json');
    const parsed = JSON.parse(stdout.join('\n')) as { features: Array<{ id: string; state: string; effective: string }> };
    const of = (id: string) => parsed.features.find((feature) => feature.id === id);
    expect(of('context7')).toMatchObject({ state: 'not set', effective: 'on' });
    expect(of('memory-backup')).toMatchObject({ state: 'not set', effective: 'off' });
    stdout.length = 0;
    await run('list');
    expect(stdout.join('\n')).toMatch(/^context7 +not set \(on\) /m);
    expect(stdout.join('\n')).toMatch(/^memory-backup +not set \(off\) /m);
  });

  describe('effects of a mode', () => {
    it('enable without --mode shows the effects of the mode it saves, and not the effects of another mode', async () => {
      const entry = featureEntry('budget-enforce');
      if (entry.switch.kind !== 'env') throw new Error('budget-enforce is expected to be an env switch');
      const onMode = entry.switch.on;
      const ownEffect = entry.effects.find((effect) => effect.mode === onMode && effect.when === 'on');
      if (ownEffect === undefined) throw new Error(`budget-enforce is expected to have an effect of mode ${onMode}`);
      const otherEffects = entry.effects.filter((effect) => effect.mode !== undefined && effect.mode !== onMode);
      expect(otherEffects.length).toBeGreaterThan(0);
      await run('enable', 'budget-enforce');
      expect(exitCodeNow()).toBe(0);
      expect(settingsEnv().OMC_BUDGET_ENFORCE).toBe(onMode);
      const text = stdout.join('\n');
      expect(text).toContain(ownEffect.text);
      expect(text).toContain(`mode ${onMode}`);
      for (const effect of otherEffects) expect(text).not.toContain(effect.text);
    });

    it('enable check-queue saves queue, shows the effects of queue, and not the effects of mode 1', async () => {
      const entry = featureEntry('check-queue');
      const queueEffects = entry.effects.filter((effect) => effect.when === 'on' && effect.mode === undefined);
      const mode1Effects = entry.effects.filter((effect) => effect.mode === '1');
      expect(queueEffects.length).toBeGreaterThan(0);
      expect(mode1Effects.length).toBeGreaterThan(0);
      await run('enable', 'check-queue');
      expect(exitCodeNow()).toBe(0);
      expectPreviewBeforeSave();
      expect(settingsEnv().OMC_CHECK_QUEUE).toBe('queue');
      const text = stdout.join('\n');
      for (const effect of queueEffects) expect(text).toContain(effect.text);
      for (const effect of mode1Effects) expect(text).not.toContain(effect.text);
    });
  });

  describe('a change that another source still keeps', () => {
    it('reports a saved disable that the shell still keeps on, names the shell and the variable, and exits 0', async () => {
      process.env.OMC_TELEGRAM = '1';
      await run('disable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '0' } });
      const text = stdout.join('\n');
      expect(text).toContain('saved to settings.json: OMC_TELEGRAM=0.');
      expect(text).toContain('OMC_TELEGRAM=1 (the shell): change it there.');
    });

    it('reports an enable of a tool group that OMC_DISABLE_TOOLS names in the shell, and exits 0', async () => {
      process.env.OMC_DISABLE_TOOLS = 'telegram';
      await run('enable', 'tools-telegram');
      expect(exitCodeNow()).toBe(0);
      const text = stdout.join('\n');
      expect(text).toContain('saved to settings.json: telegram added to OMC_ENABLE_TOOLS.');
      expect(text).toContain('telegram in OMC_DISABLE_TOOLS (the shell): change it there.');
    });

    it('names the variable when nothing else keeps a state the save did not change', async () => {
      // The save is reported as done without a write, so the state stays on from the code default and no other source keeps it.
      vi.mocked(applyChangesWith).mockResolvedValueOnce([{ target: { feature: 'plan-reminder' }, status: 'changed', message: '' }]);
      await run('disable', 'plan-reminder');
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('plan-reminder: the state is on, from the code default (OMC_PLAN_REMINDER).');
    });

    it('says nothing when the saved value is the one that decides', async () => {
      await run('enable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).not.toContain('because of');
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

    it('names each file that holds OMC_HOMEASSISTANT=1, not only the one that wins', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_HOMEASSISTANT: '1' } }));
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_HOMEASSISTANT: '1' } }));
      await run('disable', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('OMC_HOMEASSISTANT=1 (settings.json): run omc features disable homeassistant.');
      expect(output()).toContain('OMC_HOMEASSISTANT=1 (.claude/settings.json): change it there.');
      expect(await stateOfNow(TOOL_GROUP)).toBe('on');
    });

    it('disabling the group first and then the channel turns both off, and both values are off in the file', async () => {
      await enableBoth();
      await run('disable', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('OMC_HOMEASSISTANT=1 (settings.json): run omc features disable homeassistant.');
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
      expect(output()).toContain('is still on because of:');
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
      expect(output()).toContain('is still on because of:');
      expect(await stateOfNow(CHANNEL)).toBe('on');

      stdout = [];
      await run('reset', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      // Nothing sets either variable now, so each state is the code default: `not set`, as for every reset feature.
      expect(await stateOfNow(TOOL_GROUP)).toBe('not set');
      expect(await stateOfNow(CHANNEL)).toBe('not set');
      expect(envNow().OMC_HOMEASSISTANT).toBeUndefined();
      expect(listedItems()).not.toContain('homeassistant');
    });

    it('resetting the group first and then the channel removes both values', async () => {
      await enableBoth();
      await run('reset', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('is still on because of:');
      expect(await stateOfNow(TOOL_GROUP)).toBe('on');

      stdout = [];
      await run('reset', CHANNEL);
      expect(exitCodeNow()).toBe(0);
      expect(await stateOfNow(TOOL_GROUP)).toBe('not set');
      expect(await stateOfNow(CHANNEL)).toBe('not set');
      expect(envNow().OMC_HOMEASSISTANT).toBeUndefined();
      expect(listedItems()).not.toContain('homeassistant');
    });

    it('disabling the group while only OMC_HOMEASSISTANT=1 keeps it on writes nothing and does not say it was saved', async () => {
      await run('enable', CHANNEL);
      stdout = [];
      await run('disable', TOOL_GROUP);
      expect(exitCodeNow()).toBe(0);
      const text = output();
      expect(text).toContain('nothing to change in settings.json.');
      expect(text).toContain('OMC_HOMEASSISTANT=1 (settings.json): run omc features disable homeassistant.');
      expect(text).not.toContain('saved to settings.json');
      expect(envNow().OMC_ENABLE_TOOLS).toBeUndefined();
      expect(await stateOfNow(TOOL_GROUP)).toBe('on');
    });
  });

  describe('a change, the state after it, and what keeps the state', () => {
    interface Row {
      name: string;
      run: 'enable' | 'disable' | 'reset';
      feature: string;
      /** Variables set in the shell, in the project settings file, and in settings.json before the change. */
      shell?: Record<string, string>;
      project?: Record<string, string>;
      settings?: Record<string, string>;
      /** Values that settings.json must hold after the change. */
      env?: Record<string, string>;
      /** Variables that settings.json must not hold after the change. */
      absentEnv?: string[];
      /** The items of a list that settings.json must hold after the change, exactly. */
      items?: Record<string, string[]>;
      /** The states that `list --json` may show after the change. */
      state: string[];
      /** Phrases the report must contain. */
      says: string[];
      /** Phrases the report must not contain. */
      absent: string[];
    }

    const CHANNEL = 'homeassistant';
    const GROUP = 'tools-homeassistant';
    const ROWS: Row[] = [
      {
        name: 'channel: disabled with nothing else on, the report names only what was written',
        run: 'disable',
        feature: CHANNEL,
        settings: { OMC_HOMEASSISTANT: '1' },
        env: { OMC_HOMEASSISTANT: '0' },
        state: ['off'],
        says: ['saved to settings.json: OMC_HOMEASSISTANT=0.'],
        absent: ['because of'],
      },
      {
        name: 'channel: the list in settings.json keeps it on, and the report names the group command',
        run: 'disable',
        feature: CHANNEL,
        settings: { OMC_HOMEASSISTANT: '1', OMC_ENABLE_TOOLS: 'homeassistant' },
        env: { OMC_HOMEASSISTANT: '0' },
        state: ['on'],
        says: [
          'saved to settings.json: OMC_HOMEASSISTANT=0.',
          'homeassistant in OMC_ENABLE_TOOLS (settings.json): run omc features disable tools-homeassistant.',
        ],
        absent: ['the shell', 'a project settings file'],
      },
      {
        name: 'channel: the shell sets its switch, so the file value written off does not turn it off',
        run: 'disable',
        feature: CHANNEL,
        shell: { OMC_HOMEASSISTANT: '1' },
        settings: { OMC_HOMEASSISTANT: '1' },
        env: { OMC_HOMEASSISTANT: '0' },
        state: ['on'],
        says: ['saved to settings.json: OMC_HOMEASSISTANT=0.', 'OMC_HOMEASSISTANT=1 (the shell): change it there.'],
        absent: ['run omc features disable'],
      },
      {
        name: 'channel: the project file sets its switch',
        run: 'disable',
        feature: CHANNEL,
        project: { OMC_HOMEASSISTANT: '1' },
        settings: {},
        env: { OMC_HOMEASSISTANT: '0' },
        state: ['on'],
        says: ['OMC_HOMEASSISTANT=1 (.claude/settings.json): change it there.'],
        absent: ['the shell'],
      },
      {
        name: 'channel: the shell lists it, and settings.json holds the switch on',
        run: 'disable',
        feature: CHANNEL,
        shell: { OMC_ENABLE_TOOLS: 'homeassistant' },
        settings: { OMC_HOMEASSISTANT: '1' },
        env: { OMC_HOMEASSISTANT: '0' },
        state: ['on'],
        says: ['homeassistant in OMC_ENABLE_TOOLS (the shell): change it there.'],
        absent: ['run omc features disable'],
      },
      {
        name: 'channel: the shell sets the switch to 0, and settings.json lists it: the list keeps it on',
        run: 'disable',
        feature: CHANNEL,
        shell: { OMC_HOMEASSISTANT: '0' },
        settings: { OMC_HOMEASSISTANT: '1', OMC_ENABLE_TOOLS: 'homeassistant' },
        env: { OMC_HOMEASSISTANT: '0' },
        state: ['on'],
        says: ['homeassistant in OMC_ENABLE_TOOLS (settings.json): run omc features disable tools-homeassistant.'],
        absent: ['the shell'],
      },
      {
        name: 'channel: reset removes its switch, and the list in settings.json keeps it on',
        run: 'reset',
        feature: CHANNEL,
        settings: { OMC_HOMEASSISTANT: '1', OMC_ENABLE_TOOLS: 'homeassistant' },
        absentEnv: ['OMC_HOMEASSISTANT'],
        state: ['on'],
        says: ['saved to settings.json: OMC_HOMEASSISTANT removed.', 'run omc features disable tools-homeassistant.'],
        absent: ['the shell'],
      },
      {
        name: 'group: a stored item in capitals is removed, and the report names the item as removed',
        run: 'disable',
        feature: GROUP,
        settings: { OMC_ENABLE_TOOLS: 'HOMEASSISTANT,other' },
        items: { OMC_ENABLE_TOOLS: ['other'] },
        state: ['off', 'not set'],
        says: ['saved to settings.json: homeassistant removed from OMC_ENABLE_TOOLS.'],
        absent: ['OMC_ENABLE_TOOLS set'],
      },
      {
        name: 'group: disabled, its item is removed and nothing keeps it on',
        run: 'disable',
        feature: GROUP,
        settings: { OMC_ENABLE_TOOLS: 'homeassistant' },
        items: { OMC_ENABLE_TOOLS: [] },
        state: ['off', 'not set'],
        says: ['saved to settings.json: OMC_ENABLE_TOOLS removed.'],
        absent: ['because of'],
      },
      {
        name: 'group: the switch in settings.json keeps it on, and the report names the channel command',
        run: 'disable',
        feature: GROUP,
        settings: { OMC_ENABLE_TOOLS: 'homeassistant', OMC_HOMEASSISTANT: '1' },
        items: { OMC_ENABLE_TOOLS: [] },
        state: ['on'],
        says: [
          'saved to settings.json: OMC_ENABLE_TOOLS removed.',
          'OMC_HOMEASSISTANT=1 (settings.json): run omc features disable homeassistant.',
        ],
        absent: ['the shell'],
      },
      {
        name: 'group: the shell lists it, and settings.json holds the switch on: nothing to remove in the file',
        run: 'disable',
        feature: GROUP,
        shell: { OMC_ENABLE_TOOLS: 'homeassistant' },
        settings: { OMC_HOMEASSISTANT: '1' },
        state: ['on'],
        says: [
          'nothing to change in settings.json.',
          'homeassistant in OMC_ENABLE_TOOLS (the shell): change it there.',
          'OMC_HOMEASSISTANT=1 (settings.json): run omc features disable homeassistant.',
        ],
        absent: ['saved to settings.json'],
      },
      {
        name: 'group: the project file lists it',
        run: 'disable',
        feature: GROUP,
        project: { OMC_ENABLE_TOOLS: 'homeassistant' },
        settings: { OMC_HOMEASSISTANT: '1' },
        state: ['on'],
        says: ['homeassistant in OMC_ENABLE_TOOLS (.claude/settings.json): change it there.'],
        absent: ['the shell'],
      },
      {
        name: 'group: the shell sets the switch to 0, so the list in settings.json alone does not keep it on',
        run: 'disable',
        feature: GROUP,
        shell: { OMC_HOMEASSISTANT: '0' },
        settings: { OMC_ENABLE_TOOLS: 'homeassistant' },
        items: { OMC_ENABLE_TOOLS: [] },
        state: ['off', 'not set'],
        says: ['saved to settings.json: OMC_ENABLE_TOOLS removed.'],
        absent: ['because of'],
      },
      {
        name: 'group: reset removes the item, and the switch in settings.json keeps it on',
        run: 'reset',
        feature: GROUP,
        settings: { OMC_ENABLE_TOOLS: 'homeassistant', OMC_HOMEASSISTANT: '1' },
        items: { OMC_ENABLE_TOOLS: [] },
        state: ['on'],
        says: ['saved to settings.json: OMC_ENABLE_TOOLS removed.', 'OMC_HOMEASSISTANT=1 (settings.json)'],
        absent: [],
      },
      {
        name: 'group: enabled while the shell disables it: the item is written, and the shell says what keeps it off',
        run: 'enable',
        feature: GROUP,
        shell: { OMC_DISABLE_TOOLS: 'homeassistant' },
        items: { OMC_ENABLE_TOOLS: ['homeassistant'] },
        state: ['off'],
        says: [
          'saved to settings.json: homeassistant added to OMC_ENABLE_TOOLS.',
          'is still off because of:',
          'homeassistant in OMC_DISABLE_TOOLS (the shell): change it there.',
        ],
        absent: [],
      },
      {
        name: 'plan-reminder: reset with the shell at 0 keeps it off, and the report names the shell',
        run: 'reset',
        feature: 'plan-reminder',
        shell: { OMC_PLAN_REMINDER: '0' },
        settings: {},
        state: ['off'],
        says: [
          'nothing to change in settings.json.',
          'plan-reminder is still off because of:',
          'OMC_PLAN_REMINDER=0 (the shell): change it there.',
        ],
        absent: [],
      },
      {
        name: 'plan-reminder: reset with the shell at 1 leaves it on, its default, and names no keeper',
        run: 'reset',
        feature: 'plan-reminder',
        shell: { OMC_PLAN_REMINDER: '1' },
        settings: {},
        state: ['on'],
        says: ['nothing to change in settings.json.'],
        absent: ['because of'],
      },
    ];

    for (const row of ROWS) {
      it(row.name, async () => {
        writeFileSync(settings, JSON.stringify({ env: row.settings ?? {} }));
        if (row.project !== undefined) {
          mkdirSync(join(home, '.claude'), { recursive: true });
          writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env: row.project }));
        }
        Object.assign(process.env, row.shell ?? {});

        await run(row.run, row.feature);
        expect(exitCodeNow()).toBe(0);

        expect(settingsEnv()).toMatchObject(row.env ?? {});
        for (const name of row.absentEnv ?? []) expect(settingsEnv()).not.toHaveProperty(name);
        for (const [name, items] of Object.entries(row.items ?? {})) expect(itemsIn(name)).toEqual(items);

        const text = output();
        for (const phrase of row.says) expect(text).toContain(phrase);
        for (const phrase of row.absent) expect(text).not.toContain(phrase);
        expect(row.state).toContain(await stateNow(row.feature));
      });
    }

    it('channel-inbox is switched by hand: a reset is refused with the instruction and writes nothing', async () => {
      await run('reset', 'channel-inbox');
      expect(exitCodeNow()).toBe(2);
      expect(stderr.join('\n')).toContain('channel-inbox is switched by hand');
      expect(existsSync(settings)).toBe(false);
    });

    it('a value the registry does not know in the shell is named without its value when the change is off, and is never printed', async () => {
      process.env.OMC_PLAN_REMINDER = TOKEN;
      await run('disable', 'plan-reminder', '--force');
      expect(exitCodeNow()).toBe(0);
      expect(settingsEnv()).toEqual({ OMC_PLAN_REMINDER: '0' });
      expect(output()).toContain('OMC_PLAN_REMINDER (the shell): change it there.');
      expect(output()).not.toContain(TOKEN);
    });

    it('a value the registry does not know in a project settings file is named without its value, and is never printed', async () => {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_PLAN_REMINDER: TOKEN } }));
      await run('disable', 'plan-reminder', '--force');
      expect(exitCodeNow()).toBe(0);
      expect(settingsEnv()).toEqual({ OMC_PLAN_REMINDER: '0' });
      expect(output()).toContain('OMC_PLAN_REMINDER (.claude/settings.json): change it there.');
      expect(output()).not.toContain(TOKEN);
    });

    // cost-forecast has a default that depends on the HUD, which the panel does not read: a reset gives no second part.
    for (const shellValue of ['0', '1']) {
      it(`resetting a depends default with the shell at ${shellValue} gives no second part, and nothing is written`, async () => {
        process.env.OMC_COST_FORECAST = shellValue;
        await run('reset', 'cost-forecast');
        expect(exitCodeNow()).toBe(0);
        expect(output()).toContain('nothing to change in settings.json.');
        expect(output()).not.toContain('because of');
        expect(output()).not.toContain('the state is');
        expect(existsSync(settings)).toBe(false);
      });
    }

    it('resetting a depends default that settings.json sets removes the variable and names no state that is kept', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_COST_FORECAST: '1' } }));
      await run('reset', 'cost-forecast');
      expect(exitCodeNow()).toBe(0);
      expect(settingsEnv().OMC_COST_FORECAST).toBeUndefined();
      expect(output()).toContain('OMC_COST_FORECAST removed');
      expect(output()).not.toContain('still on');
      expect(output()).not.toContain('because of');
    });
  });

  describe('a project settings file that cannot be read', () => {
    const projectDir = (): string => join(home, '.claude');
    const warnings = (): string[] => stderr.filter((line) => line.includes('cannot be read'));

    it('list gives one warning line that names the file, prints no content, and exits 0', async () => {
      mkdirSync(projectDir(), { recursive: true });
      writeFileSync(join(projectDir(), 'settings.json'), `{ "env": { "OMC_PLAN_REMINDER": "${TOKEN}" `);

      await run('list');
      expect(exitCodeNow()).toBe(0);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('.claude/settings.json');
      expect(warnings()[0]).not.toContain(home);
      expect(warnings()[0]).not.toContain('not valid JSON');
      expect(output()).not.toContain(TOKEN);
    });

    it('enable gives the same one warning line, saves the switch, and exits 0', async () => {
      mkdirSync(projectDir(), { recursive: true });
      writeFileSync(join(projectDir(), 'settings.json'), '{"env": {');

      await run('enable', first.id);
      expect(exitCodeNow()).toBe(0);
      expect(warnings()).toHaveLength(1);
      expect(settingsEnv()).toEqual({ [first.env]: first.on });
    });

    it('disable gives the same one warning line, saves the switch, and exits 0', async () => {
      mkdirSync(projectDir(), { recursive: true });
      writeFileSync(join(projectDir(), 'settings.json'), '{"env": {');

      await run('disable', first.id);
      expect(exitCodeNow()).toBe(0);
      expect(warnings()).toHaveLength(1);
      expect(settingsEnv()).toEqual({ [first.env]: first.off });
    });

    it('names the local file when it is the one that cannot be read', async () => {
      mkdirSync(projectDir(), { recursive: true });
      writeFileSync(join(projectDir(), 'settings.json'), JSON.stringify({ env: {} }));
      writeFileSync(join(projectDir(), 'settings.local.json'), '{"env": [');

      await run('list');
      expect(exitCodeNow()).toBe(0);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('.claude/settings.local.json');
      expect(warnings()[0]).toContain('so the values there are not seen');
    });

    it('names both files when both cannot be read, and list --json prints only JSON on stdout', async () => {
      mkdirSync(projectDir(), { recursive: true });
      writeFileSync(join(projectDir(), 'settings.json'), '{"env": {');
      writeFileSync(join(projectDir(), 'settings.local.json'), '{"env": [');

      await run('list', '--json');
      expect(exitCodeNow()).toBe(0);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('.claude/settings.local.json and .claude/settings.json');
      expect(() => JSON.parse(stdout.join('\n'))).not.toThrow();
    });

    it('a readable project settings file gives no warning', async () => {
      mkdirSync(projectDir(), { recursive: true });
      writeFileSync(join(projectDir(), 'settings.json'), JSON.stringify({ env: { OMC_PLAN_REMINDER: '1' } }));

      await run('list');
      expect(exitCodeNow()).toBe(0);
      expect(stderr).toEqual([]);
    });
  });

  describe('changes', () => {
    it('disable prints its effects, saves the switch as off and exits 0', async () => {
      await run('enable', 'telegram');
      stdout = [];
      await run('disable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).toContain('saved to settings.json: OMC_TELEGRAM=0.');
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '0' } });
    });

    it('enable on a fresh install writes the switch, and the same change again is reported as already on', async () => {
      await run('enable', first.id);
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).toContain(`saved to settings.json: ${first.env}=${first.on}.`);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [first.env]: first.on } });

      const bytes = readFileSync(settings, 'utf8');
      stdout = [];
      await run('enable', first.id);
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).toContain('nothing to change in settings.json.');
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
      expect(stdout.join('\n')).toContain('saved to settings.json: OMC_TELEGRAM removed.');
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: {} });
    });

    it('reset previews the code default that the report uses, with the note about the lists', async () => {
      await run('reset', 'homeassistant');
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain(
        'Default after reset: off. Also on when homeassistant is listed in OMC_CHANNEL_SOURCES or OMC_ENABLE_TOOLS.',
      );
    });

    it('reset previews on as the default when another variable keeps the switch on', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_MEMORY: '1', OMC_MEMORY_INDEX: '0' } }));
      await run('reset', 'memory-index');
      expect(exitCodeNow()).toBe(0);
      expect(output()).toContain('Default after reset: on');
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

    it('an extra operand of a subcommand exits 1 with commander\'s message, and changes nothing', async () => {
      const root = featuresCommand();
      // Commander ends the process on an error, unless the command throws it instead.
      for (const command of [root, ...root.commands]) {
        command.exitOverride();
        command.configureOutput({ writeErr: () => {} });
      }
      await expect(root.parseAsync(['disable', first.id, 'extra'], { from: 'user' })).rejects.toMatchObject({
        code: 'commander.excessArguments',
        exitCode: 1,
        message: expect.stringContaining("too many arguments for 'disable'"),
      });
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
      expect(stderr.join('\n')).toContain('unknown feature; list them with: omc features list');
      expect(existsSync(settings)).toBe(false);
    });

    it('an id pasted by mistake is refused and is not printed back', async () => {
      await run('enable', TOKEN);
      expect(exitCodeNow()).toBe(2);
      expect(stderr.join('\n')).toContain('unknown feature; list them with: omc features list');
      expect(output()).not.toContain(TOKEN);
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

  describe('a Claude Code session that holds an earlier value', () => {
    it('a disable after the session started with the value of settings.json shows the new state in its result, list and show', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_TELEGRAM: '1' } }));
      // The session started with the value of settings.json in its environment; the loader did not record it.
      process.env.CLAUDECODE = '1';
      process.env.OMC_TELEGRAM = '1';

      await run('disable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '0' } });
      const result = stdout.join('\n');
      expect(result).toContain('telegram: saved to settings.json: OMC_TELEGRAM=0.');
      expect(result).not.toContain('(the shell)');
      expect(result).not.toContain('because of');

      stdout = [];
      await run('list');
      expect(stdout.join('\n')).toMatch(/^telegram\s+off\s/m);

      stdout = [];
      await run('show', 'telegram');
      expect(stdout.join('\n')).toContain('State: off, from settings.json');

      expect(await stateNow('telegram')).toBe('off');
    });

    it('an enable after the session started with the value of settings.json shows the new state in its result, list and show', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_TELEGRAM: '0' } }));
      // The session started with the value that settings.json had before the enable, in its environment.
      process.env.CLAUDECODE = '1';
      process.env.OMC_TELEGRAM = '0';

      await run('enable', 'telegram');
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_TELEGRAM: '1' } });
      const result = stdout.join('\n');
      expect(result).toContain('telegram: saved to settings.json: OMC_TELEGRAM=1.');
      expect(result).not.toContain('(the shell)');
      expect(result).not.toContain('because of');

      stdout = [];
      await run('list');
      expect(stdout.join('\n')).toMatch(/^telegram\s+on\*?\s/m);

      stdout = [];
      await run('show', 'telegram');
      expect(stdout.join('\n')).toContain('State: on, from settings.json');

      expect(await stateNow('telegram')).toBe('on');
    });
  });

  describe('a mode that was asked for', () => {
    it('enable with a mode warns when the shell keeps another mode on, and names the source', async () => {
      const sample = modeSample();
      process.env[sample.env] = sample.second;
      await run('enable', sample.feature, '--mode', sample.first);
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [sample.env]: sample.first } });
      expect(stdout.join('\n')).toContain(`the mode is ${sample.second}, not ${sample.first}, from the shell.`);
    });

    it('enable with a mode says nothing about the mode when the mode that was asked for is on', async () => {
      const sample = modeSample();
      await run('enable', sample.feature, '--mode', sample.first);
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).not.toContain('the mode is');
    });

    it('enable with a mode that is the on value says nothing about the mode, since the on state has that mode', async () => {
      const sample = modeOnSample();
      await run('enable', sample.feature, '--mode', sample.on);
      expect(exitCodeNow()).toBe(0);
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [sample.env]: sample.on } });
      expect(stdout.join('\n')).not.toContain('the mode is');
    });
  });

  describe('the values that omc reads from settings.json at start', () => {
    it('OMC_TEAM_MULTIPLEXER is not one of them, so settings.json does not pick the team multiplexer for omc or omc interop', () => {
      const loadable = loadableVariables(REGISTRY.features, REGISTRY.settings);
      expect(loadable.has('OMC_TEAM_MULTIPLEXER')).toBe(false);
      expect(loadable.has('OMC_TEAM_TASK_LEASE_MS')).toBe(true);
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

    it('without an id, an unmet need of a feature that is on only by default is unknown and leaves exit code 0', async () => {
      // The same sentence the exa need gives when neither EXA_API_KEY nor mcpServers.exa.apiKey is set (exa-needs.test.ts).
      const unmet = 'Set EXA_API_KEY. Or: Set mcpServers.exa.apiKey in the config file.';
      vi.mocked(diagnoseFeature).mockImplementation(async (id) =>
        id === 'exa' ? [{ status: 'problem', message: unmet, nextStep: 'Set it in your shell.' }] : []);
      await run('doctor');
      expect(exitCodeNow()).toBe(0);
      expect(stdout.join('\n')).toContain(`[unknown] On by default, but it does nothing yet. ${unmet}`);
      await run('doctor', 'exa');
      expect(exitCodeNow()).toBe(1);
    });

    it('without an id, another problem of a feature that is on by default stays a problem', async () => {
      vi.mocked(diagnoseFeature).mockImplementation(async (id) =>
        id === 'exa' ? [{ status: 'problem', message: 'The hook file is missing.', nextStep: 'Install it again.' }] : []);
      await run('doctor');
      expect(exitCodeNow()).toBe(1);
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

  describe('notify when the config file holds its keys', () => {
    it('list --json shows notify on when OMC_NOTIFY=1 in settings.json, whatever the file says', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_NOTIFY: '1' } }));
      writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: false } }));
      expect(await stateNow('notify')).toBe('on');
    });

    it('list --json shows notify as not set when OMC_NOTIFY is unset and the file holds the keys, the state depends', async () => {
      writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: true } }));
      expect(await stateNow('notify')).toBe('not set');
    });

    it('enable notify with the file on writes OMC_NOTIFY=1 and does not say the state is not set', async () => {
      writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: true } }));
      await run('enable', 'notify');
      expect(exitCodeNow()).toBe(0);
      const changes = vi.mocked(applyChangesWith).mock.calls.flatMap((call) => [...call[1]]);
      expect(changes).toContainEqual(expect.objectContaining({ target: { feature: 'notify' }, to: 'on' }));
      expect(output()).not.toContain('not set');
    });

    it('doctor without an id checks notify when OMC_NOTIFY=1, even though the file holds the keys', async () => {
      writeFileSync(settings, JSON.stringify({ env: { OMC_NOTIFY: '1' } }));
      writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ notifications: { enabled: false } }));
      vi.mocked(diagnoseFeature).mockClear();
      await run('doctor');
      expect(vi.mocked(diagnoseFeature).mock.calls.map((call) => call[0])).toContain('notify');
    });

    it.each<string[]>([
      ['--json', 'doctor', 'telegram'],
      ['doctor', 'telegram', '--json'],
      ['--json', 'doctor'],
    ])('%j prints the JSON of doctor, whether the flag comes before or after the subcommand', async (...args: string[]) => {
      await run(...args);
      expect(exitCodeNow()).toBe(0);
      const parsed = JSON.parse(stdout.join('\n')) as { features: unknown };
      expect(Array.isArray(parsed.features)).toBe(true);
    });
  });

  describe('the screen or the list', () => {
    it('opens the screen on a terminal that can show it, and prints no list', async () => {
      vi.mocked(canShowScreen).mockReturnValue(true);
      await run();
      expect(runFeaturesScreen).toHaveBeenCalledTimes(1);
      expect(stdout.join('\n')).not.toContain('Details, effects and needs');
    });

    it('prints the list when no terminal can show the screen, and never opens the screen', async () => {
      await run();
      expect(runFeaturesScreen).not.toHaveBeenCalled();
      expect(stdout.join('\n')).toContain('Details, effects and needs');
      expect(exitCodeNow()).toBe(0);
    });

    it.each<string[]>([['--json'], ['--group', 'messages'], ['--on'], ['list'], ['list', '--json']])(
      'on a terminal, %j prints the list and never opens the screen',
      async (...args: string[]) => {
        vi.mocked(canShowScreen).mockReturnValue(true);
        await run(...args);
        expect(runFeaturesScreen).not.toHaveBeenCalled();
        expect(stdout.join('\n')).not.toBe('');
        expect(exitCodeNow()).toBe(0);
      },
    );

    it('an operand that is no subcommand is refused and opens nothing', async () => {
      vi.mocked(canShowScreen).mockReturnValue(true);
      const cmd = featuresCommand();
      cmd.exitOverride();
      cmd.configureOutput({ writeErr: () => {} });
      await expect(cmd.parseAsync(['no-such-word'], { from: 'user' })).rejects.toMatchObject({ code: 'commander.excessArguments' });
      expect(runFeaturesScreen).not.toHaveBeenCalled();
    });

    it('omc features help prints the help and ends without an error', async () => {
      const cmd = featuresCommand();
      cmd.exitOverride();
      const written: string[] = [];
      cmd.configureOutput({ writeOut: (text) => written.push(text), writeErr: () => {} });
      await expect(cmd.parseAsync(['help'], { from: 'user' })).rejects.toMatchObject({ code: 'commander.help', exitCode: 0 });
      expect(written.join('')).toContain('Usage: features');
      expect(runFeaturesScreen).not.toHaveBeenCalled();
    });

    it('the exit code of the screen becomes the exit code of the process', async () => {
      vi.mocked(canShowScreen).mockReturnValue(true);
      vi.mocked(runFeaturesScreen).mockResolvedValue(130);
      await run();
      expect(exitCodeNow()).toBe(130);
    });

    it('an error that the screen throws is printed and exits 1', async () => {
      vi.mocked(canShowScreen).mockReturnValue(true);
      vi.mocked(runFeaturesScreen).mockRejectedValue(new Error('the terminal could not be drawn'));
      await run();
      expect(exitCodeNow()).toBe(1);
      expect(stderr.join('\n')).toContain('the terminal could not be drawn');
    });

    it('the stop of the screen reaches the panel as shouldStop, and a stop is not an error', async () => {
      const stopAsked = (): boolean => true;
      let results: ChangeResult[] | undefined;
      vi.mocked(canShowScreen).mockReturnValue(true);
      vi.mocked(runFeaturesScreen).mockImplementation(async (deps: ScreenDeps) => {
        const view = deps.model.features.find((candidate) => candidate.id === first.id);
        if (view === undefined) throw new Error('the registry has no view for the sample');
        const change = { target: { feature: first.id }, to: 'on' as const, expected: view.revision, force: false };
        results = await deps.apply([change], () => {}, stopAsked);
        return 0;
      });
      await run();
      expect(vi.mocked(applyChangesWith)).toHaveBeenLastCalledWith(
        expect.anything(),
        [expect.objectContaining({ target: { feature: first.id }, to: 'on', force: false })],
        expect.any(Function),
        stopAsked,
      );
      expect(results).toHaveLength(1);
    });

    it('the diagnosis of the screen is the diagnosis of doctor', async () => {
      vi.mocked(canShowScreen).mockReturnValue(true);
      vi.mocked(runFeaturesScreen).mockImplementation(async (deps: ScreenDeps) => {
        await deps.diagnose('telegram');
        return 0;
      });
      await run();
      expect(diagnoseFeature).toHaveBeenCalledWith('telegram', { loadedFromSettings });
    });
  });
});
