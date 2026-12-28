import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

// Windows only: omc ask starts a .cmd provider through cmd.exe there. A prompt with & or | must reach the provider as one argument, and
// the text after the & or | must not run as a command. The stubs record what they receive, so the test checks the argument itself.
const ADVISOR_PATH = join(process.cwd(), 'scripts', 'run-provider-advisor.js');
let root = '';

interface Call {
  argv: string[];
  stdin: string;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ask-windows-cmd-shell-'));
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  // The recorder runs under node, so the arguments reach it as cmd.exe handed them over through %*.
  writeFileSync(
    join(root, 'record.js'),
    [
      "const { appendFileSync, readFileSync } = require('fs');",
      "let stdin = '';",
      "try { stdin = readFileSync(0, 'utf8'); } catch { stdin = ''; }",
      "appendFileSync(process.env.CALL_LOG, JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n');",
      '',
    ].join('\n'),
  );
  for (const name of ['cursor-agent.cmd', 'claude.cmd']) {
    writeFileSync(join(bin, name), `@echo off\r\n"${process.execPath}" "${join(root, 'record.js')}" %*\r\n`);
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// Runs the advisor. The calls are the --version probe first, then the provider launch when there was one.
function runAdvisor(caseName: string, provider: string, prompt: string): { status: number | null; stderr: string; calls: Call[] } {
  const home = join(root, caseName, 'home');
  const project = join(root, caseName, 'project');
  const callLog = join(root, caseName, 'calls.jsonl');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|CLAUDE|ANTHROPIC_|DISABLE_OMC)/i.test(key)),
  );
  const result = spawnSync(process.execPath, [ADVISOR_PATH, provider, prompt], {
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
      CALL_LOG: callLog,
      PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
    },
  });
  const calls = existsSync(callLog)
    ? readFileSync(callLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Call)
    : [];
  return { status: result.status, stderr: result.stderr || '', calls };
}

function launchOf(calls: Call[]): Call {
  const launch = calls.at(-1);
  if (!launch) throw new Error('no provider call was recorded');
  return launch;
}

describe.runIf(process.platform === 'win32')('omc ask on Windows passes a prompt with & or | to the provider as one argument', () => {
  it('cursor: an & in the prompt arrives as one argument', () => {
    const prompt = 'hello & echo second';
    const run = runAdvisor('cursor-and', 'cursor', prompt);
    expect(run.status).toBe(0);
    expect(launchOf(run.calls).argv).toEqual(['--print', '--force', '--trust', '--sandbox', 'disabled', prompt]);
  });

  it('cursor: a | in the prompt arrives as one argument', () => {
    const prompt = 'hello | echo second';
    const run = runAdvisor('cursor-pipe', 'cursor', prompt);
    expect(run.status).toBe(0);
    expect(launchOf(run.calls).argv).toEqual(['--print', '--force', '--trust', '--sandbox', 'disabled', prompt]);
  });

  it('cursor: a double quote in the prompt is refused before the provider starts, and the error holds no prompt text', () => {
    const prompt = 'say "hi" & more';
    const run = runAdvisor('cursor-quote', 'cursor', prompt);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('[ask-cursor] cannot pass an argument through cmd.exe: it holds a double quote');
    expect(run.stderr).not.toContain(prompt);
    expect(run.calls.map((call) => call.argv)).toEqual([['--version']]);
  });

  it('claude: an & in a short one-line prompt arrives whole on stdin', () => {
    const prompt = 'hello & echo second';
    const run = runAdvisor('claude-and', 'claude', prompt);
    expect(run.status).toBe(0);
    const launch = launchOf(run.calls);
    expect(launch.argv).toEqual(['-p']);
    expect(launch.stdin).toBe(prompt);
  });

  it('claude: a | in a short one-line prompt arrives whole on stdin', () => {
    const prompt = 'hello | echo second';
    const run = runAdvisor('claude-pipe', 'claude', prompt);
    expect(run.status).toBe(0);
    const launch = launchOf(run.calls);
    expect(launch.argv).toEqual(['-p']);
    expect(launch.stdin).toBe(prompt);
  });
});
