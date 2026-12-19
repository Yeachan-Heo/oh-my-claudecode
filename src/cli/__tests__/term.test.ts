import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerTermCommand, renderTermSegment, termInitScript } from '../commands/term.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hasShell = (shell: string): boolean => spawnSync(shell, ['-c', 'exit 0']).status === 0;

interface SessionEntry {
  id: string;
  cwd: string;
}

interface ClaudeCall {
  argv: string[];
  cwd: string;
}

let root: string;
let bin: string;
let claudeLog: string;
let savedExitCode: typeof process.exitCode;
let stdout: string;
let stderr: string;

// Fake `claude`: appends each call's argv and cwd to the log as one JSON line, waits TERM_TEST_CLAUDE_DELAY_MS,
// then fails with TERM_TEST_CLAUDE_FAIL set (stderr, exit 1) or prints TERM_TEST_CLAUDE_OUTPUT (default: a JSON
// result with a cost and no usage fields).
function writeFakeClaude(): void {
  const script = `#!${process.execPath}
const fs = require('node:fs');
const run = () => {
  fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
  if (process.env.TERM_TEST_CLAUDE_FAIL) {
    process.stderr.write('No conversation found with session ID\\n');
    process.exitCode = 1;
    return;
  }
  const answer = process.env.TERM_TEST_CLAUDE_OUTPUT ?? JSON.stringify({ result: 'ok', session_id: 'U', total_cost_usd: 0.01 });
  process.stdout.write(answer + '\\n');
};
setTimeout(run, Number(process.env.TERM_TEST_CLAUDE_DELAY_MS ?? 0));
`;
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), script);
  chmodSync(join(bin, 'claude'), 0o755);
}

function calls(): ClaudeCall[] {
  if (!existsSync(claudeLog)) return [];
  return readFileSync(claudeLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as ClaudeCall);
}

function sessions(): Record<string, SessionEntry> {
  return JSON.parse(readFileSync(join(root, 'state', 'term', 'sessions.json'), 'utf8')) as Record<string, SessionEntry>;
}

async function omc(...argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerTermCommand(program);
  await program.parseAsync(['node', 'omc', 'term', ...argv]);
}

function checkSyntax(shell: string, script: string): void {
  const file = join(root, `init.${shell}`);
  writeFileSync(file, script);
  const result = spawnSync(shell, ['-n', file], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-term-'));
  bin = join(root, 'bin');
  claudeLog = join(root, 'claude-calls.jsonl');
  writeFakeClaude();
  vi.stubEnv('OMC_HOME', root);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
  vi.stubEnv('OMC_TERM_SESSION', '');
  vi.stubEnv('OMC_TERM_CONTEXT_WINDOW', '');
  vi.stubEnv('HISTFILE', join(root, 'history'));
  writeFileSync(join(root, 'history'), 'ls -la\ncat notes.txt\n');
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
  stdout = '';
  stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('omc term run', () => {
  it('starts a named session with a new UUID, then resumes the same UUID', async () => {
    await omc('run', '--name', 'rev', '--', 'why?');
    await omc('run', '--name', 'rev', '--', 'and now?');
    const [first, second] = calls().map((call) => call.argv);
    const uuid = sessions().rev.id;
    expect(uuid).toMatch(UUID);
    expect(first).toEqual(expect.arrayContaining(['--session-id', uuid, '--name', 'rev']));
    expect(first).toContain('why?');
    expect(second).toEqual(expect.arrayContaining(['--resume', uuid]));
    expect(second).not.toContain('--session-id');
    expect(stdout).toBe('ok\nok\n');
  });

  it('takes the name from OMC_TERM_SESSION when --name is absent', async () => {
    vi.stubEnv('OMC_TERM_SESSION', 'shell-a');
    await omc('run', '--', 'hi');
    expect(Object.keys(sessions())).toEqual(['shell-a']);
  });

  it('refuses a missing name and a name that is not a plain file name, without starting claude', async () => {
    await omc('run', '--', 'hi');
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
    await omc('run', '--name', '../escape', '--', 'hi');
    expect(process.exitCode).toBe(2);
    expect(calls()).toEqual([]);
  });

  it('sends the shell history only with --include-history, and warns', async () => {
    await omc('run', '--name', 'rev', '--', 'why?');
    expect(JSON.stringify(calls())).not.toContain('cat notes.txt');
    await omc('run', '--name', 'rev', '--include-history', '--', 'why?');
    expect(JSON.stringify(calls()[1])).toContain('cat notes.txt');
    expect(stderr).toContain('sent to the model provider');
  });

  it('prints the result, writes the segment, and omc term info prints the segment', async () => {
    await omc('run', '--name', 'rev', '--', 'why?');
    expect(stdout).toBe('ok\n');
    expect(readFileSync(join(root, 'state', 'term', 'rev.seg'), 'utf8')).toBe('rev $0.01');
    stdout = '';
    await omc('info', '--name', 'rev');
    expect(stdout).toBe('rev $0.01\n');
  });

  it('exits 1 and keeps sessions.json unchanged when claude does not answer with JSON', async () => {
    vi.stubEnv('TERM_TEST_CLAUDE_OUTPUT', 'not json');
    await omc('run', '--name', 'bad', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(root, 'state', 'term', 'sessions.json'))).toBe(false);
  });

  it('records the directory of the first run and resumes the session in that directory', async () => {
    await omc('run', '--name', 'rev', '--', 'why?');
    expect(sessions().rev.cwd).toBe(process.cwd());

    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    const file = join(root, 'state', 'term', 'sessions.json');
    const saved = sessions();
    saved.rev.cwd = elsewhere;
    writeFileSync(file, JSON.stringify(saved));
    await omc('run', '--name', 'rev', '--', 'and now?');

    expect(calls()[1].cwd).toBe(realpathSync(elsewhere));
  });

  it('shows the error that claude printed when it fails', async () => {
    vi.stubEnv('TERM_TEST_CLAUDE_FAIL', '1');
    await omc('run', '--name', 'rev', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('No conversation found with session ID');
  });

  it('keeps the names that other runs add while a first run waits for claude', async () => {
    vi.stubEnv('TERM_TEST_CLAUDE_DELAY_MS', '300');
    await Promise.all([omc('run', '--name', 'a', '--', 'x'), omc('run', '--name', 'b', '--', 'y')]);
    expect(Object.keys(sessions()).sort()).toEqual(['a', 'b']);
  });
});

describe('renderTermSegment', () => {
  const usage = { input_tokens: 46, cache_creation_input_tokens: 0, cache_read_input_tokens: 21760, output_tokens: 14 };

  it('draws one dot per 20 percent of OMC_TERM_CONTEXT_WINDOW and names the model', () => {
    vi.stubEnv('OMC_TERM_CONTEXT_WINDOW', '50000');
    expect(renderTermSegment('rev', { usage, modelUsage: { 'acme-small[1m]': {} } })).toBe('●●○○○ acme-small[1m]');
  });

  it('uses the default window of 200000 and caps the dots at five', () => {
    expect(renderTermSegment('rev', { usage, modelUsage: { m: {} } })).toBe('○○○○○ m');
    vi.stubEnv('OMC_TERM_CONTEXT_WINDOW', '1000');
    expect(renderTermSegment('rev', { usage })).toBe('●●●●●');
  });

  it('without usage it shows the session name and the cost', () => {
    expect(renderTermSegment('rev', { total_cost_usd: 0.0114 })).toBe('rev $0.01');
    expect(renderTermSegment('rev', {})).toBe('rev');
  });
});

describe('omc term init', () => {
  it.each(['bash', 'zsh', 'fish', 'pwsh', 'nu'] as const)('%s without --default defines no command-not-found handler', (shell) => {
    expect(termInitScript(shell, { name: 'rev', default: false })).not.toMatch(/command_not_found|CommandNotFound/);
  });

  it('exports the session name and defines @omc and @o', () => {
    const script = termInitScript('bash', { name: 'rev', default: false });
    expect(script).toContain('OMC_TERM_SESSION');
    expect(script).toContain('rev');
    expect(script).toContain('@omc');
    expect(script).toContain('@o');
  });

  it.skipIf(!hasShell('bash'))('bash --default parses with bash -n', () => {
    checkSyntax('bash', termInitScript('bash', { name: 'rev', default: true }));
  });

  it.skipIf(!hasShell('zsh'))('zsh --default parses with zsh -n', () => {
    checkSyntax('zsh', termInitScript('zsh', { name: 'rev', default: true }));
  });

  it.skipIf(!hasShell('fish'))('fish --default parses with fish -n', () => {
    checkSyntax('fish', termInitScript('fish', { name: 'rev', default: true }));
  });

  it('prints the script to stdout, and refuses a name that is not a plain file name', async () => {
    await omc('init', 'bash', '--name', 'rev');
    expect(stdout).toContain('OMC_TERM_SESSION');
    expect(process.exitCode).toBeUndefined();
    await omc('init', 'bash', '--name', '../escape');
    expect(process.exitCode).toBe(2);
  });
});
