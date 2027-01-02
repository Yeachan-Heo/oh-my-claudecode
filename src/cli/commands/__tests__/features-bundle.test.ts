import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnoseFeature } from '../../../features/feature-panel/diagnose.js';
import { featuresCommand } from '../features.js';

vi.mock('../../settings-env.js', () => ({ loadedFromSettings: new Map<string, string>() }));
vi.mock('../../../features/feature-panel/diagnose.js', () => ({ diagnoseFeature: vi.fn() }));

let home: string;
let settings: string;
let stdout: string[];
let stderr: string[];
const savedEnv: Record<string, string | undefined> = {};

const output = (): string => stdout.join('\n');
const errors = (): string => stderr.join('\n');
const exitCodeNow = (): number => Number(process.exitCode ?? 0);
const settingsText = (): string => readFileSync(settings, 'utf8');

async function run(...args: string[]): Promise<void> {
  await featuresCommand().parseAsync(args, { from: 'user' });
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
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-bundle-retired-')));
  const config = join(home, 'claude-config');
  mkdirSync(config);
  settings = join(config, 'settings.json');
  writeFileSync(settings, JSON.stringify({ env: {} }, null, 2));
  process.env.CLAUDE_CONFIG_DIR = config;
  vi.spyOn(process, 'cwd').mockReturnValue(home);
  stdout = [];
  stderr = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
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
  rmSync(home, { recursive: true, force: true });
});

describe('omc features bundle with an old bundle id', () => {
  for (const id of ['project-recall', 'decision-memory']) {
    const message = `${id} is now part of project-memory; plan it with: omc features bundle enable project-memory`;

    it(`show ${id} exits 2 and names the new bundle`, async () => {
      await run('bundle', 'show', id);
      expect(exitCodeNow()).toBe(2);
      expect(errors()).toContain(message);
    });

    it(`enable ${id} exits 2, names the new bundle and saves nothing`, async () => {
      await run('bundle', 'enable', id, '--yes');
      expect(exitCodeNow()).toBe(2);
      expect(errors()).toContain(message);
      expect(settingsText()).toBe(JSON.stringify({ env: {} }, null, 2));
    });

    it(`disable ${id} exits 2, names the new bundle and saves nothing`, async () => {
      await run('bundle', 'disable', id, '--yes');
      expect(exitCodeNow()).toBe(2);
      expect(errors()).toContain(message);
      expect(settingsText()).toBe(JSON.stringify({ env: {} }, null, 2));
    });
  }
});

describe('omc features bundle with an unknown id', () => {
  const message = 'unknown bundle: no-such-bundle; list them with: omc features bundle list';

  it('show exits 2 with the list hint and no retired hint', async () => {
    await run('bundle', 'show', 'no-such-bundle');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain(message);
    expect(errors()).not.toContain('is now part of');
  });

  it('enable and disable exit 2 with the list hint and save nothing', async () => {
    await run('bundle', 'enable', 'no-such-bundle', '--yes');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain(message);

    stderr = [];
    process.exitCode = undefined;
    await run('bundle', 'disable', 'no-such-bundle', '--yes');
    expect(exitCodeNow()).toBe(2);
    expect(errors()).toContain(message);

    expect(settingsText()).toBe(JSON.stringify({ env: {} }, null, 2));
  });
});
