import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'exa-test-secret-7f3a9c';
const MANAGED_ENV = ['OMC_CLI_SKIP_PARSE', 'EXA_API_KEY', 'HOME', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR'];

let home = '';
let savedCwd = '';
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'omc-repro-config-'));
  savedEnv = Object.fromEntries(MANAGED_ENV.map((name) => [name, process.env[name]]));
  process.env.OMC_CLI_SKIP_PARSE = '1';
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, 'config');
  process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  process.env.EXA_API_KEY = SECRET;
  savedCwd = process.cwd();
  process.chdir(home);
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('omc config output', () => {
  it('[D00137] omc config does not print the Exa key taken from EXA_API_KEY', async () => {
    const { buildProgram } = await import('../../cli/index.js');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(' '));
    });

    await buildProgram().parseAsync(['node', 'omc', 'config'], { from: 'node' });

    const output = lines.join('\n');
    expect(output).toContain('Current configuration');
    expect(output).not.toContain(SECRET);
  });
});
