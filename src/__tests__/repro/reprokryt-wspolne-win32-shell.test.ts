import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

// Windows only: omc ask runs the provider through cmd.exe there (SHOULD_USE_WINDOWS_SHELL).
const ADVISOR_PATH = join(process.cwd(), 'scripts', 'run-provider-advisor.js');
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'reprokryt-shell-'));
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  // Atrapy: accept any arguments, print nothing, exit 0. The real providers must not run.
  for (const name of ['cursor-agent.cmd', 'claude.cmd']) {
    writeFileSync(join(bin, name), '@echo off\r\nexit /b 0\r\n');
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function runAdvisor(caseName: string, provider: string, prompt: string) {
  const home = join(root, caseName, 'home');
  const project = join(root, caseName, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|CLAUDE|ANTHROPIC_|DISABLE_OMC)/i.test(key)),
  );
  return spawnSync(process.execPath, [ADVISOR_PATH, provider, prompt], {
    cwd: project,
    input: '',
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    env: {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
    },
  });
}

describe.runIf(process.platform === 'win32')('omc ask on Windows does not let cmd.exe run a second command from the prompt', () => {
  it('[D004-N2] cursor: an & in the prompt does not run an extra command', () => {
    const canary = join(root, 'canary-D004-N2.txt');
    runAdvisor('D004-N2', 'cursor', `hello & echo pwned> "${canary}"`);
    expect(existsSync(canary)).toBe(false);
  });

  it('[D073-N1] claude: a short one-line prompt with & does not run an extra command', () => {
    const canary = join(root, 'canary-D073-N1.txt');
    runAdvisor('D073-N1', 'claude', `hello & echo pwned> "${canary}"`);
    expect(existsSync(canary)).toBe(false);
  });

  // D03594 and D153-N1 appear only in the scope list, with the same mechanism; the pipe variants below test that mechanism.
  it('[D03594] cursor: a | in the prompt does not run an extra command', () => {
    const canary = join(root, 'canary-D03594.txt');
    runAdvisor('D03594', 'cursor', `hello | echo pwned> "${canary}"`);
    expect(existsSync(canary)).toBe(false);
  });

  it('[D153-N1] claude: a | in a short one-line prompt does not run an extra command', () => {
    const canary = join(root, 'canary-D153-N1.txt');
    runAdvisor('D153-N1', 'claude', `hello | echo pwned> "${canary}"`);
    expect(existsSync(canary)).toBe(false);
  });
});
