import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

// Windows only: omc ask starts a provider through windowsInvocation in scripts/run-provider-advisor.js there, and the prompt must
// never reach cmd.exe unquoted.
const ADVISOR_PATH = join(process.cwd(), 'scripts', 'run-provider-advisor.js');
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ask-windows-cmd-shell-'));
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  // Stubs: accept any arguments, print nothing, exit 0. The real providers must not run.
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
  it('cursor: an & in the prompt does not run an extra command', () => {
    const canary = join(root, 'canary-cursor-and.txt');
    runAdvisor('cursor-and', 'cursor', `hello & echo pwned> "${canary}"`);
    expect(existsSync(canary)).toBe(false);
  });

  it('claude: a short one-line prompt with & does not run an extra command', () => {
    const canary = join(root, 'canary-claude-and.txt');
    runAdvisor('claude-and', 'claude', `hello & echo pwned> "${canary}"`);
    expect(existsSync(canary)).toBe(false);
  });

  it('cursor: a | in the prompt does not run an extra command', () => {
    const canary = join(root, 'canary-cursor-pipe.txt');
    runAdvisor('cursor-pipe', 'cursor', `hello | echo pwned> "${canary}"`);
    expect(existsSync(canary)).toBe(false);
  });

  it('claude: a | in a short one-line prompt does not run an extra command', () => {
    const canary = join(root, 'canary-claude-pipe.txt');
    runAdvisor('claude-pipe', 'claude', `hello | echo pwned> "${canary}"`);
    expect(existsSync(canary)).toBe(false);
  });
});
