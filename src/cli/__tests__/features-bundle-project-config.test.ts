import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { diagnoseFeature } from '../../features/feature-panel/diagnose.js';
import { getUserConfigPath } from '../../utils/paths.js';
import { featuresCommand } from '../commands/features.js';

vi.mock('../../features/feature-panel/diagnose.js', () => ({ diagnoseFeature: vi.fn() }));

// `context7` is the switch of an omc.jsonc key, and the sdk-sessions bundle has it as a part. When the project .claude/omc.jsonc sets
// the key, the switch is held: a bundle and the single switch must not write the user file for it, and the undo must not name it.
const BUNDLE = 'sdk-sessions';
const SWITCH = 'context7';
const HELD = '.claude/omc.jsonc sets it; change it there.';

let root: string;
let project: string;
let stdout: string[];
let stderr: string[];
let logSpy: MockInstance<typeof console.log>;
let errorSpy: MockInstance<typeof console.error>;
const savedEnv: Record<string, string | undefined> = {};

const output = (): string => stdout.join('\n');

async function run(...args: string[]): Promise<void> {
  await featuresCommand().parseAsync(args, { from: 'user' });
}

function writeUserContext7(enabled: boolean): void {
  mkdirSync(dirname(getUserConfigPath()), { recursive: true });
  writeFileSync(getUserConfigPath(), JSON.stringify({ mcpServers: { context7: { enabled } } }));
}

function writeProjectContext7(enabled: boolean): void {
  writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ mcpServers: { context7: { enabled } } }));
}

function userContext7(): unknown {
  const parsed = JSON.parse(readFileSync(getUserConfigPath(), 'utf8')) as { mcpServers?: { context7?: { enabled?: unknown } } };
  return parsed.mcpServers?.context7?.enabled;
}

beforeEach(() => {
  for (const name of ['CLAUDECODE', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'APPDATA']) savedEnv[name] = process.env[name];
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('OMC_')) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
  }
  delete process.env.CLAUDECODE;
  root = mkdtempSync(join(tmpdir(), 'omc-bundle-project-config-'));
  project = join(root, 'project');
  mkdirSync(join(project, '.claude'), { recursive: true });
  // The user config is read from under this root, never from the developer's own config.
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude-config');
  process.env.XDG_CONFIG_HOME = join(root, 'xdg');
  // Windows reads the user config from APPDATA, so it points at the same root there too.
  process.env.APPDATA = join(root, 'appdata');
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  stdout = [];
  stderr = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.join(' '));
  });
  errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr.push(args.join(' '));
  });
  vi.mocked(diagnoseFeature).mockResolvedValue([]);
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('a config key that the project .claude/omc.jsonc sets', () => {
  it('enable of the bundle leaves the user file as it is, lists the switch as by hand, and the undo does not name it', async () => {
    writeUserContext7(false);
    writeProjectContext7(false);
    await run('bundle', 'enable', BUNDLE, '--yes', '--json');
    const parsed = JSON.parse(output()) as { byHand: Array<{ id: string; howTo: string }>; undo: string[] };
    expect(parsed.byHand).toContainEqual(expect.objectContaining({ id: SWITCH, howTo: HELD }));
    expect(parsed.undo.some((command) => command.includes(SWITCH))).toBe(false);
    expect(userContext7()).toBe(false);
  });

  it('disable of the bundle leaves the user file as it is, lists the switch as by hand, and the undo does not name it', async () => {
    writeUserContext7(true);
    writeProjectContext7(true);
    await run('bundle', 'disable', BUNDLE, '--yes', '--json');
    const parsed = JSON.parse(output()) as { byHand: Array<{ id: string; howTo: string }>; undo: string[] };
    expect(parsed.byHand).toContainEqual(expect.objectContaining({ id: SWITCH, howTo: HELD }));
    expect(parsed.undo.some((command) => command.includes(SWITCH))).toBe(false);
    expect(userContext7()).toBe(true);
  });

  it('a single enable and a single disable still save the user file', async () => {
    writeProjectContext7(false);
    await run('disable', SWITCH);
    expect(userContext7()).toBe(false);
    stdout = [];
    await run('enable', SWITCH);
    expect(userContext7()).toBe(true);
  });
});
