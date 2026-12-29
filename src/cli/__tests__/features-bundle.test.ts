import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { diagnoseFeature } from '../../features/feature-panel/diagnose.js';
import { applyChangesWith } from '../../features/feature-panel/panel.js';
import { featuresCommand } from '../commands/features.js';

vi.mock('../settings-env.js', () => ({ loadedFromSettings: new Map<string, string>() }));
vi.mock('../../features/feature-panel/diagnose.js', () => ({ diagnoseFeature: vi.fn() }));
vi.mock('../../features/feature-panel/panel.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/feature-panel/panel.js')>();
  return { ...actual, applyChangesWith: vi.fn(actual.applyChangesWith) };
});

/** The expected values come from one run of these commands. The chat-notifications bundle is the only one with data. */
const CODE_TELEGRAM = '3ec7eb03e86b';
const CODE_TWO_ROUTES = '0986f034bc90';
const CODE_WITH_NOTIFY_SEND = '481a30dd604d';
const CODE_WITHOUT_COMPACTION = '19d97a549f7b';
const CODE_DISABLE_BOTH = '61dce5e8b9ca';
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
    expect(output()).toMatch(/^Good to start with\n {2}chat-notifications {2}Chat notifications {2}off {13}0 of 9 add-ons/m);
    expect(output()).toContain('Messages and notifications  0 of 1 on');
    expect(existsSync(settings)).toBe(false);
  });

  it('--json gives each bundle once, with its state and counter and no revision or value', async () => {
    await run('bundle', 'list', '--json');
    const parsed = JSON.parse(output()) as { bundles: Array<{ id: string; state: string; counter: unknown }> };
    expect(parsed.bundles.map((bundle) => bundle.id)).toEqual(['chat-notifications']);
    expect(parsed.bundles[0]).toMatchObject({ state: 'off', counter: { kind: 'add-ons', on: 0, total: 9 } });
    expect(output()).not.toContain('revision');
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
    expect(output()).toContain('Sends data: Session notifications, Telegram notifications, Compaction notices');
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

  it('--json with --yes prints the saved result, the code and the undo commands', async () => {
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram', '--yes', '--json');
    expect(exitCodeNow()).toBe(0);
    const parsed = JSON.parse(output()) as { saved: boolean; code: string; undo: string[] };
    expect(parsed).toMatchObject({ saved: true, code: CODE_TELEGRAM });
    expect(parsed.undo).toContain('omc features disable telegram');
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
    expect(errors()).toContain('Session notifications: failed. The write failed.');
  });
});

describe('omc features bundle disable', () => {
  it('a preview of a bundle that is on says what it resets, and saves nothing', async () => {
    writeSettings({ OMC_TELEGRAM: '1', OMC_NOTIFY: '1' });
    await run('bundle', 'disable', 'chat-notifications');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain(`Plan: ${CODE_DISABLE_BOTH}`);
    expect(savedSettings()?.env).toEqual({ OMC_TELEGRAM: '1', OMC_NOTIFY: '1' });
  });

  it('--yes resets both switches and reports the undo commands', async () => {
    writeSettings({ OMC_TELEGRAM: '1', OMC_NOTIFY: '1' });
    await run('bundle', 'disable', 'chat-notifications', '--yes');
    expect(exitCodeNow()).toBe(0);
    expect(output()).toContain('Saved 2 of 2 changes.');
    expect(output()).toContain('omc features enable telegram');
    expect(savedSettings()?.env).toEqual({});
  });

  it('--also of a feature that is not in the bundle exits 2', async () => {
    writeSettings({ OMC_TELEGRAM: '1' });
    await run('bundle', 'disable', 'chat-notifications', '--also', 'nope');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain('nope is not a feature of this bundle.');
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

  it('outside a session the shell value stays: the route is already on and nothing is written', async () => {
    process.env.OMC_TELEGRAM = '1';
    await run('bundle', 'enable', 'chat-notifications', '--pick', 'telegram');
    expect(output()).toContain(`Plan: ${CODE_SHELL_TELEGRAM}`);
    expect(savedSettings()).toBeUndefined();
  });
});
