import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askClaude, claudeInvocation, claudeSessionArgs, registerTermCommand, renderTermSegment, termInitScript } from '../commands/term.js';

vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteJsonSync: (...args: Parameters<typeof actual.atomicWriteJsonSync>) => {
      if (process.env.TERM_TEST_FAIL_REGISTRY_WRITE) throw new Error('disk full');
      return actual.atomicWriteJsonSync(...args);
    },
  };
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hasShell = (shell: string): boolean => spawnSync(shell, ['-c', 'exit 0']).status === 0;

interface SessionEntry {
  id: string;
  cwd: string;
}

interface ClaudeCall {
  argv: string[];
  cwd: string;
  prompt: string;
}

let root: string;
let bin: string;
let claudeLog: string;
let savedExitCode: typeof process.exitCode;
let stdout: string;
let stderr: string;

// Fake `claude`: reads the prompt from stdin, appends each call's argv, cwd and prompt to the log as one JSON line,
// waits TERM_TEST_CLAUDE_DELAY_MS, then fails with TERM_TEST_CLAUDE_FAIL set (stderr, exit 1) or prints
// TERM_TEST_CLAUDE_OUTPUT (default: a JSON result with a cost and no usage fields).
function writeFakeClaude(): void {
  const script = `#!${process.execPath}
const fs = require('node:fs');
const chunks = [];
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { chunks.push(chunk); });
process.stdin.on('end', () => {
  const prompt = chunks.join('');
  const run = () => {
    fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), prompt }) + '\\n');
    if (process.env.TERM_TEST_CLAUDE_FAIL) {
      process.stderr.write('No conversation found with session ID\\n');
      process.exitCode = 1;
      return;
    }
    if (process.env.TERM_TEST_CLAUDE_ECHO_STDIN) {
      process.stdout.write(JSON.stringify({ result: prompt, total_cost_usd: 0.01 }) + '\\n');
      return;
    }
    if (process.env.TERM_TEST_CLAUDE_SPLIT_UTF8) {
      const payload = Buffer.from(JSON.stringify({ result: '世界🙂', total_cost_usd: 0.01 }) + '\\n');
      const split = payload.indexOf(Buffer.from('世')) + 1;
      process.stdout.write(payload.subarray(0, split));
      setTimeout(() => process.stdout.write(payload.subarray(split)), 10);
      return;
    }
    const answer = process.env.TERM_TEST_CLAUDE_OUTPUT ?? JSON.stringify({ result: 'ok', session_id: 'U', total_cost_usd: 0.01 });
    process.stdout.write(answer + '\\n');
  };
  setTimeout(run, Number(process.env.TERM_TEST_CLAUDE_DELAY_MS ?? 0));
});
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

function writeFakeOmc(): void {
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'omc'),
    `#!/bin/sh
if [ -n "$HISTFILE" ] && [ -f "$HISTFILE" ] && grep -q pending-cmd "$HISTFILE"; then echo history-flushed; fi
echo "omc $*"
`,
  );
  chmodSync(join(bin, 'omc'), 0o755);
}

function runShellInit(
  shell: 'bash' | 'zsh',
  body: string,
  envExtra: NodeJS.ProcessEnv = {},
): { stdout: string; stderr: string; status: number | null } {
  const shellPath = spawnSync('sh', ['-c', `command -v ${shell}`], { encoding: 'utf8' }).stdout.trim();
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: root, SHELL: `/bin/${shell}` };
  delete env.HISTFILE;
  Object.assign(env, envExtra);
  const args = shell === 'zsh' ? ['-fic', body] : ['-c', body];
  return spawnSync(shellPath, args, { encoding: 'utf8', timeout: 15_000, env });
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
    const logged = calls();
    const [first, second] = logged.map((call) => call.argv);
    const uuid = sessions().rev.id;
    expect(uuid).toMatch(UUID);
    expect(first).toEqual(expect.arrayContaining(['--session-id', uuid, '--name', 'rev']));
    expect(logged[0].prompt).toBe('why?');
    expect(second).toEqual(expect.arrayContaining(['--resume', uuid]));
    expect(second).not.toContain('--session-id');
    expect(logged[1].prompt).toBe('and now?');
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

  it('refuses whitespace-only text with exit 2 and no state', async () => {
    await omc('run', '--name', 'rev', '--', '   ');
    expect(process.exitCode).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain('give the text to send');
    expect(calls()).toEqual([]);
    expect(existsSync(join(root, 'state', 'term', 'sessions.json'))).toBe(false);
  });

  it.each(['not json', '[]', 'null'])('exits 1 without launching claude when sessions.json is invalid (%s)', async (content) => {
    mkdirSync(join(root, 'state', 'term'), { recursive: true });
    const file = join(root, 'state', 'term', 'sessions.json');
    writeFileSync(file, content);
    await omc('run', '--name', 'rev', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(calls()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(content);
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

  it('prints nothing for info before the first successful run', async () => {
    await omc('info', '--name', 'fresh');
    expect(process.exitCode).toBeUndefined();
    expect(stdout).toBe('');
    expect(calls()).toEqual([]);
    expect(existsSync(join(root, 'state', 'term'))).toBe(false);
  });

  it('prints the answer and records the session when writing the segment fails', async () => {
    mkdirSync(join(root, 'state', 'term', 'rev.seg'), { recursive: true });
    await omc('run', '--name', 'rev', '--', 'why?');
    expect(stdout).toBe('ok\n');
    expect(process.exitCode).toBeUndefined();
    expect(stderr).toContain('could not write the prompt segment for "rev"');
    expect(sessions().rev.id).toMatch(UUID);
  });

  it('keeps the answer and existing entries when the session registry lock cannot be acquired', async () => {
    mkdirSync(join(root, 'state', 'term'), { recursive: true });
    const file = join(root, 'state', 'term', 'sessions.json');
    const keep = { id: '11111111-1111-4111-8111-111111111111', cwd: root };
    writeFileSync(file, JSON.stringify({ keep }));
    writeFileSync(`${file}.mutation.lock`, 'not a lock owner');
    await omc('run', '--name', 'new', '--', 'x');
    expect(process.exitCode).toBeUndefined();
    expect(stdout).toBe('ok\n');
    expect(stderr).toContain('could not lock');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ keep });
  });

  it('keeps the answer and existing entries when persisting the session registry fails', async () => {
    mkdirSync(join(root, 'state', 'term'), { recursive: true });
    const file = join(root, 'state', 'term', 'sessions.json');
    const keep = { id: '22222222-2222-4222-8222-222222222222', cwd: root };
    writeFileSync(file, JSON.stringify({ keep }));
    vi.stubEnv('TERM_TEST_FAIL_REGISTRY_WRITE', '1');
    await omc('run', '--name', 'new', '--', 'x');
    expect(process.exitCode).toBeUndefined();
    expect(stdout).toBe('ok\n');
    expect(stderr).toContain('could not record "new"');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ keep });
  });

  it('exits 1 and keeps sessions.json unchanged when claude does not answer with JSON', async () => {
    vi.stubEnv('TERM_TEST_CLAUDE_OUTPUT', 'not json');
    await omc('run', '--name', 'bad', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(root, 'state', 'term', 'sessions.json'))).toBe(false);
  });

  it('exits 1 without printing or recording when claude returns an error result', async () => {
    vi.stubEnv('TERM_TEST_CLAUDE_OUTPUT', JSON.stringify({ result: 'boom', is_error: true }));
    await omc('run', '--name', 'err', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('claude returned an error: boom');
    expect(existsSync(join(root, 'state', 'term', 'sessions.json'))).toBe(false);
    expect(existsSync(join(root, 'state', 'term', 'err.seg'))).toBe(false);
  });

  it.each([
    ['empty object', '{}'],
    ['non-string result', JSON.stringify({ result: 1 })],
    ['non-boolean is_error', JSON.stringify({ result: 'ok', is_error: 'yes' })],
    ['malformed usage', JSON.stringify({ result: 'ok', usage: { input_tokens: 'many' } })],
    ['malformed cost', JSON.stringify({ result: 'ok', total_cost_usd: 'free' })],
  ])('exits 1 without printing or recording for schema-invalid output (%s)', async (_label, output) => {
    vi.stubEnv('TERM_TEST_CLAUDE_OUTPUT', output);
    await omc('run', '--name', 'bad', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('claude did not answer with a JSON object that has a result');
    expect(existsSync(join(root, 'state', 'term', 'sessions.json'))).toBe(false);
    expect(existsSync(join(root, 'state', 'term', 'bad.seg'))).toBe(false);
  });

  it('decodes a UTF-8 answer split across stdout chunks', async () => {
    vi.stubEnv('TERM_TEST_CLAUDE_SPLIT_UTF8', '1');
    await omc('run', '--name', 'utf8', '--', 'x');
    expect(process.exitCode).toBeUndefined();
    expect(stdout).toBe('世界🙂\n');
  });

  it('feeds a large multiline prompt through stdin and returns the claude answer', async () => {
    vi.stubEnv('TERM_TEST_CLAUDE_ECHO_STDIN', '1');
    const prompt = Array.from({ length: 20 }, (_, i) => `command-${i} ${'x'.repeat(10_000)}`).join('\n');
    const raw = await askClaude(['-p', '--output-format', 'json'], root, prompt);
    expect((JSON.parse(raw) as { result: string }).result).toBe(prompt);
  });

  it.each([
    ['/bin/bash', 'echo from-bash', 'echo from-zsh'],
    ['/bin/zsh', 'echo from-zsh', 'echo from-bash'],
  ])('uses the active shell history (%s) when HISTFILE is not exported', async (shell, expected, other) => {
    vi.stubEnv('HISTFILE', undefined);
    vi.stubEnv('HOME', root);
    vi.stubEnv('SHELL', shell);
    writeFileSync(join(root, '.bash_history'), 'echo from-bash\n');
    writeFileSync(join(root, '.zsh_history'), ': 1:0;echo from-zsh\n');
    await omc('run', '--name', 'hist', '--include-history', '--', 'why?');
    const prompt = calls()[0].prompt;
    expect(prompt).toContain(expected);
    expect(prompt).not.toContain(other);
  });

  it('reads fish history when the active shell is fish', async () => {
    vi.stubEnv('HISTFILE', undefined);
    vi.stubEnv('HOME', root);
    vi.stubEnv('SHELL', '/usr/bin/fish');
    vi.stubEnv('XDG_DATA_HOME', '');
    mkdirSync(join(root, '.local', 'share', 'fish'), { recursive: true });
    writeFileSync(
      join(root, '.local', 'share', 'fish', 'fish_history'),
      '- cmd: echo from-fish\n  when: 123\n- cmd: echo multi\\nline\n  when: 124\n',
    );
    writeFileSync(join(root, '.bash_history'), 'echo from-bash\n');
    await omc('run', '--name', 'fish', '--include-history', '--', 'why?');
    const prompt = calls()[0].prompt;
    expect(prompt).toContain('echo from-fish');
    expect(prompt).toContain('echo multi');
    expect(prompt).not.toContain('echo from-bash');
  });

  it('reads fish history from XDG_DATA_HOME instead of the home default', async () => {
    vi.stubEnv('HISTFILE', undefined);
    vi.stubEnv('HOME', root);
    vi.stubEnv('SHELL', '/usr/bin/fish');
    const xdg = join(root, 'xdg');
    vi.stubEnv('XDG_DATA_HOME', xdg);
    mkdirSync(join(root, '.local', 'share', 'fish'), { recursive: true });
    writeFileSync(join(root, '.local', 'share', 'fish', 'fish_history'), '- cmd: echo from-default-fish\n  when: 1\n');
    mkdirSync(join(xdg, 'fish'), { recursive: true });
    writeFileSync(join(xdg, 'fish', 'fish_history'), '- cmd: echo from-xdg-fish\n  when: 2\n');
    await omc('run', '--name', 'fish', '--include-history', '--', 'why?');
    const prompt = calls()[0].prompt;
    expect(prompt).toContain('echo from-xdg-fish');
    expect(prompt).not.toContain('echo from-default-fish');
  });

  it('adds no history when fish is active and the configured XDG history file is missing', async () => {
    vi.stubEnv('HISTFILE', undefined);
    vi.stubEnv('HOME', root);
    vi.stubEnv('SHELL', '/usr/bin/fish');
    vi.stubEnv('XDG_DATA_HOME', join(root, 'empty-xdg'));
    mkdirSync(join(root, '.local', 'share', 'fish'), { recursive: true });
    writeFileSync(join(root, '.local', 'share', 'fish', 'fish_history'), '- cmd: echo from-default-fish\n  when: 1\n');
    await omc('run', '--name', 'fish', '--include-history', '--', 'why?');
    expect(calls()[0].prompt).toBe('why?');
  });

  it.each(['missing', 'empty'])('does not fall back to default history when HISTFILE is %s', async (kind) => {
    vi.stubEnv('HOME', root);
    vi.stubEnv('SHELL', '/bin/bash');
    vi.stubEnv('HISTFILE', kind === 'missing' ? join(root, 'custom-history') : '');
    writeFileSync(join(root, '.bash_history'), 'echo from-bash-history\n');
    await omc('run', '--name', 'hist', '--include-history', '--', 'why?');
    expect(calls()[0].prompt).toBe('why?');
  });

  it.each([
    ['unset', undefined],
    ['unrecognised', '/bin/pwsh'],
  ])('searches bash, zsh, then fish history when SHELL is %s', async (_label, shell) => {
    vi.stubEnv('HISTFILE', undefined);
    vi.stubEnv('HOME', root);
    vi.stubEnv('SHELL', shell);
    vi.stubEnv('XDG_DATA_HOME', '');
    mkdirSync(join(root, '.local', 'share', 'fish'), { recursive: true });
    writeFileSync(join(root, '.bash_history'), 'echo from-bash\n');
    writeFileSync(join(root, '.zsh_history'), ': 1:0;echo from-zsh\n');
    writeFileSync(join(root, '.local', 'share', 'fish', 'fish_history'), '- cmd: echo from-fish\n  when: 1\n');
    await omc('run', '--name', 'pref', '--include-history', '--', 'why?');
    const prompt = calls()[0].prompt;
    expect(prompt).toContain('echo from-bash');
    expect(prompt).not.toContain('echo from-zsh');
    expect(prompt).not.toContain('echo from-fish');
  });

  it('selects zsh and then fish history when earlier default candidates are absent', async () => {
    vi.stubEnv('HISTFILE', undefined);
    vi.stubEnv('HOME', root);
    vi.stubEnv('SHELL', undefined);
    vi.stubEnv('XDG_DATA_HOME', '');
    writeFileSync(join(root, '.zsh_history'), ': 1:0;echo from-zsh\n');
    await omc('run', '--name', 'zhist', '--include-history', '--', 'why?');
    expect(calls()[0].prompt).toContain('echo from-zsh');
    rmSync(join(root, '.zsh_history'));
    mkdirSync(join(root, '.local', 'share', 'fish'), { recursive: true });
    writeFileSync(join(root, '.local', 'share', 'fish', 'fish_history'), '- cmd: echo from-fish\n  when: 1\n');
    await omc('run', '--name', 'fhist', '--include-history', '--', 'why?');
    expect(calls()[1].prompt).toContain('echo from-fish');
  });

  it('adds no history when no default history file exists', async () => {
    vi.stubEnv('HISTFILE', undefined);
    vi.stubEnv('HOME', root);
    vi.stubEnv('SHELL', undefined);
    vi.stubEnv('XDG_DATA_HOME', '');
    await omc('run', '--name', 'nohist', '--include-history', '--', 'why?');
    expect(calls()[0].prompt).toBe('why?');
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

  it('exits 1 without recording when the claude executable cannot be launched', async () => {
    const emptyBin = join(root, 'noclaude');
    mkdirSync(emptyBin);
    vi.stubEnv('PATH', emptyBin);
    await omc('run', '--name', 'missing', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('spawn claude ENOENT');
    expect(existsSync(join(root, 'state', 'term', 'sessions.json'))).toBe(false);
    expect(existsSync(join(root, 'state', 'term', 'missing.seg'))).toBe(false);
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

  it('passes a prompt that starts with a dash intact through stdin', async () => {
    await omc('run', '--name', 'dash', '--', '-la shows hidden files, why?');
    expect(calls()[0].argv).not.toContain('-la shows hidden files, why?');
    expect(calls()[0].prompt).toBe('-la shows hidden files, why?');
  });

  it('refuses to resume when the recorded directory no longer exists, without starting claude', async () => {
    await omc('run', '--name', 'gone', '--', 'why?');
    const file = join(root, 'state', 'term', 'sessions.json');
    const saved = sessions();
    saved.gone.cwd = join(root, 'deleted-dir');
    writeFileSync(file, JSON.stringify(saved));
    await omc('run', '--name', 'gone', '--', 'and now?');
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('no longer exists');
    expect(calls()).toHaveLength(1);
  });

  it('refuses a recorded entry without a valid session id instead of starting a random one', async () => {
    mkdirSync(join(root, 'state', 'term'), { recursive: true });
    writeFileSync(join(root, 'state', 'term', 'sessions.json'), JSON.stringify({ hand: { cwd: root } }));
    await omc('run', '--name', 'hand', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('invalid entry for "hand"');
    expect(calls()).toEqual([]);
  });

  it.each([null, false, 0])('refuses a falsy recorded entry (%j) instead of starting a random conversation', async (bad) => {
    mkdirSync(join(root, 'state', 'term'), { recursive: true });
    writeFileSync(join(root, 'state', 'term', 'sessions.json'), JSON.stringify({ hand: bad }));
    await omc('run', '--name', 'hand', '--', 'x');
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('invalid entry for "hand"');
    expect(calls()).toEqual([]);
  });

  it('warns when a concurrent first run already recorded the name, and keeps the recorded id', async () => {
    vi.stubEnv('TERM_TEST_CLAUDE_DELAY_MS', '300');
    await Promise.all([omc('run', '--name', 'same', '--', 'x'), omc('run', '--name', 'same', '--', 'y')]);
    expect(process.exitCode).toBeUndefined();
    expect(stdout).toBe('ok\nok\n');
    expect(stderr).toContain('was also started by another run');
    const ids = calls().map((call) => call.argv[call.argv.indexOf('--session-id') + 1]);
    expect(ids).toHaveLength(2);
    expect(ids).toContain(sessions().same.id);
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
  it.each(['bash', 'zsh', 'fish'] as const)('%s without --default defines no command-not-found handler', (shell) => {
    expect(termInitScript(shell, { name: 'rev', default: false })).not.toMatch(/command_not_found|CommandNotFound/);
  });

  it('exports the session name and defines @omc and @o', () => {
    const script = termInitScript('bash', { name: 'rev', default: false });
    expect(script).toContain('OMC_TERM_SESSION');
    expect(script).toContain('rev');
    expect(script).toContain('@omc');
    expect(script).toContain('@o');
  });

  it.each([
    ['bash', 'history -a'],
    ['zsh', 'fc -W'],
  ] as const)('%s init exports HISTFILE and flushes history before sending', (shell, flush) => {
    const script = termInitScript(shell, { name: 'rev', default: true });
    expect(script).toContain('export HISTFILE=');
    expect(script).toContain(flush);
  });

  it.each(['bash', 'zsh'] as const)('%s --default handler does not flush history from its subshell', (shell) => {
    const script = termInitScript(shell, { name: 'rev', default: true });
    expect(script.slice(script.indexOf('command_not_found'))).not.toContain('omc_term_flush_history');
  });

  it.skipIf(!hasShell('bash'))('bash init preserves an explicitly empty HISTFILE and defaults an unset one', () => {
    const script = termInitScript('bash', { name: 'rev', default: false });
    const run = (env: NodeJS.ProcessEnv) =>
      spawnSync('bash', ['-c', `${script}\nprintf '%s' "$HISTFILE"`], { encoding: 'utf8', env });
    expect(run({ ...process.env, HOME: root, HISTFILE: '' }).stdout).toBe('');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root };
    delete env.HISTFILE;
    expect(run(env).stdout).toBe(join(root, '.bash_history'));
  });

  it.skipIf(!hasShell('bash'))('bash --default parses with bash -n', () => {
    checkSyntax('bash', termInitScript('bash', { name: 'rev', default: true }));
  });

  it.each([
    ['bash', 'command_not_found_handle'],
    ['zsh', 'command_not_found_handler'],
    ['fish', 'function fish_command_not_found'],
  ] as const)('%s --default defines its handler and checks that omc is on PATH', (shell, handler) => {
    const script = termInitScript(shell, { name: 'rev', default: true });
    expect(script).toContain(handler);
    expect(script).toMatch(/command -v omc|type -q omc|Get-Command omc|which omc/);
  });

  // Runs the handler with a fake omc on PATH (the handler must call it) and without omc (the handler must return 127).
  for (const shell of ['bash', 'zsh'] as const) {
    it.skipIf(!hasShell(shell))(`${shell} --default answers through omc, and fails with 127 when omc is not on PATH`, () => {
      const shellPath = spawnSync('sh', ['-c', `command -v ${shell}`], { encoding: 'utf8' }).stdout.trim();
      const init = termInitScript(shell, { name: 'rev', default: true });
      const script = `${init}\nmissing-cmd-x arg\n`;
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'omc'), '#!/bin/sh\necho "omc $*"\n');
      chmodSync(join(bin, 'omc'), 0o755);
      // A timeout: the unfixed handler recurses through command_not_found_handle when omc is missing, and never returns.
      const answered = spawnSync(shellPath, ['-c', script], {
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: root },
      });
      expect(answered.stdout).toContain('omc term run -- missing-cmd-x arg');

      const absent = join(root, 'nobin');
      mkdirSync(absent);
      const missing = spawnSync(shellPath, ['-c', script], {
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, PATH: absent, HOME: root },
      });
      expect(missing.status).toBe(127);
      expect(missing.stderr).toContain('missing-cmd-x: command not found');
      expect(missing.stderr).not.toContain('sending to model');
    });
  }

  it.skipIf(!hasShell('fish'))('fish --default answers through omc, and fails with 127 when omc is not on PATH', () => {
    const fishPath = spawnSync('sh', ['-c', 'command -v fish'], { encoding: 'utf8' }).stdout.trim();
    const init = termInitScript('fish', { name: 'rev', default: true });
    const script = `${init}\nmissing-cmd-x arg\n`;
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'omc'), '#!/bin/sh\necho "omc $*"\n');
    chmodSync(join(bin, 'omc'), 0o755);
    const answered = spawnSync(fishPath, ['-c', script], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: root },
    });
    expect(answered.status).toBe(0);
    expect(answered.stdout).toContain('omc term run -- missing-cmd-x arg');
    expect(answered.stderr).toContain('sending to model');

    const absent = join(root, 'nobin');
    mkdirSync(absent);
    const missing = spawnSync(fishPath, ['-c', script], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, PATH: absent, HOME: root },
    });
    expect(missing.status).toBe(127);
    expect(missing.stderr).toContain('missing-cmd-x: command not found');
    expect(missing.stderr).not.toContain('sending to model');
  });

  it.skipIf(!hasShell('fish'))('fish @omc and @o forward arguments without --default', () => {
    const fishPath = spawnSync('sh', ['-c', 'command -v fish'], { encoding: 'utf8' }).stdout.trim();
    const init = termInitScript('fish', { name: 'rev', default: false });
    const script = `${init}\n@omc one two\n@o three four\n`;
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'omc'), '#!/bin/sh\necho "omc $*"\n');
    chmodSync(join(bin, 'omc'), 0o755);
    const result = spawnSync(fishPath, ['-c', script], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: root },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('omc term run -- one two');
    expect(result.stdout).toContain('omc term run -- three four');
  });

  it.skipIf(!hasShell('zsh'))('zsh --default parses with zsh -n', () => {
    checkSyntax('zsh', termInitScript('zsh', { name: 'rev', default: true }));
  });

  it.skipIf(!hasShell('fish'))('fish --default parses with fish -n', () => {
    checkSyntax('fish', termInitScript('fish', { name: 'rev', default: true }));
  });

  for (const shell of ['bash', 'zsh'] as const) {
    const setup = shell === 'bash' ? 'set -o history' : 'HISTSIZE=10; SAVEHIST=10';
    const seed = shell === 'bash' ? 'history -s pending-cmd' : 'print -s pending-cmd';
    const body = (init: string, extra = ''): string => `${setup}\n${init}\n${seed}\n${extra}@omc hi\n@o bye\n`;

    it.skipIf(!hasShell(shell))(`${shell} @omc flushes history before dispatch`, () => {
      writeFakeOmc();
      const init = termInitScript(shell, { name: 'rev', default: false });
      const result = runShellInit(shell, body(init));
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('history-flushed');
      expect(result.stdout).toContain('omc term run -- hi');
      expect(result.stdout).toContain('omc term run -- bye');
    });

    it.skipIf(!hasShell(shell))(`${shell} @omc leaves explicitly disabled history unwritten`, () => {
      writeFakeOmc();
      const init = termInitScript(shell, { name: 'rev', default: false });
      const result = runShellInit(shell, body(init), { HISTFILE: '' });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('history-flushed');
      expect(result.stdout).toContain('omc term run -- hi');
      expect(result.stdout).toContain('omc term run -- bye');
      expect(existsSync(join(root, '.bash_history'))).toBe(false);
      expect(existsSync(join(root, '.zsh_history'))).toBe(false);
    });

    it.skipIf(!hasShell(shell))(`${shell} @omc still dispatches when flushing history fails`, () => {
      writeFakeOmc();
      const init = termInitScript(shell, { name: 'rev', default: false });
      const failFlush = shell === 'bash' ? 'history() { return 1; };' : 'fc() { return 1; }';
      const result = runShellInit(shell, body(init, `${failFlush}\n`));
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('omc term run -- hi');
      expect(result.stdout).toContain('omc term run -- bye');
    });
  }

  for (const shell of ['bash', 'zsh'] as const) {
    it.skipIf(!hasShell(shell))(`${shell} omc_term_seg prints the segment and is silent when missing`, () => {
      const spacedHome = join(root, "home with space's");
      vi.stubEnv('OMC_HOME', spacedHome);
      const segDir = join(spacedHome, 'state', 'term');
      mkdirSync(segDir, { recursive: true });
      writeFileSync(join(segDir, 'rev.seg'), '●○○○○ model');
      const init = termInitScript(shell, { name: 'rev', default: false });
      const present = runShellInit(shell, `${init}\nomc_term_seg\n`);
      expect(present.status).toBe(0);
      expect(present.stdout).toBe('●○○○○ model');
      rmSync(join(segDir, 'rev.seg'));
      const missing = runShellInit(shell, `${init}\nomc_term_seg\n`);
      expect(missing.stdout).toBe('');
    });
  }

  it.skipIf(!hasShell('fish'))('fish omc_term_seg prints the segment and is silent when missing', () => {
    const fishPath = spawnSync('sh', ['-c', 'command -v fish'], { encoding: 'utf8' }).stdout.trim();
    const spacedHome = join(root, "home with space's");
    vi.stubEnv('OMC_HOME', spacedHome);
    const segDir = join(spacedHome, 'state', 'term');
    mkdirSync(segDir, { recursive: true });
    writeFileSync(join(segDir, 'rev.seg'), '●○○○○ model');
    const init = termInitScript('fish', { name: 'rev', default: false });
    const run = () =>
      spawnSync(fishPath, ['-c', `${init}\nomc_term_seg\n`], {
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: root },
      });
    const present = run();
    expect(present.status).toBe(0);
    expect(present.stdout).toBe('●○○○○ model');
    rmSync(join(segDir, 'rev.seg'));
    expect(run().stdout).toBe('');
  });

  it('builds the claude invocation directly on POSIX and through cmd.exe on Windows', () => {
    expect(claudeInvocation(['-p', '--', 'x'], 'linux')).toEqual({
      command: 'claude',
      args: ['-p', '--', 'x'],
      windowsVerbatimArguments: false,
    });
    const win = claudeInvocation(['-p', '--', 'why "now"?'], 'win32', 'C:\\Windows\\System32\\cmd.exe');
    expect(win).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', 'claude -p -- "why ""now""?"'],
      windowsVerbatimArguments: true,
    });
    expect(claudeInvocation(['-p'], 'win32', undefined).command).toBe('cmd.exe');
  });

  it('passes prompts through stdin on every platform so newlines and large history stay off argv', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const prompt = 'why?\n\nRecent shell commands:\nls -la';
    const first = claudeSessionArgs({ known: false, uuid, name: 'rev', prompt });
    expect(first).toEqual({
      args: ['-p', '--session-id', uuid, '--name', 'rev', '--output-format', 'json'],
      stdin: prompt,
    });
    expect(claudeInvocation(first.args, 'win32', 'cmd.exe').args).toEqual([
      '/d',
      '/s',
      '/c',
      `claude -p --session-id ${uuid} --name rev --output-format json`,
    ]);
    expect(claudeSessionArgs({ known: true, uuid, name: 'rev', prompt })).toEqual({
      args: ['-p', '--resume', uuid, '--output-format', 'json'],
      stdin: prompt,
    });
  });

  it('prints the script to stdout, and refuses a name that is not a plain file name', async () => {
    await omc('init', 'bash', '--name', 'rev');
    expect(stdout).toContain('OMC_TERM_SESSION');
    expect(process.exitCode).toBeUndefined();
    await omc('init', 'bash', '--name', '../escape');
    expect(process.exitCode).toBe(2);
  });

  it('generates fresh valid names when init has no --name, ignoring an inherited session name', async () => {
    vi.stubEnv('OMC_TERM_SESSION', 'from-env');
    await omc('init', 'bash');
    const first = stdout;
    stdout = '';
    await omc('init', 'bash');
    const second = stdout;
    const pattern = /^export OMC_TERM_SESSION='(term-[0-9a-f]{8})'$/m;
    const firstName = first.match(pattern)?.[1];
    const secondName = second.match(pattern)?.[1];
    expect(firstName).toBeDefined();
    expect(secondName).toBeDefined();
    expect(firstName).not.toBe('from-env');
    expect(firstName).not.toBe(secondName);
    expect(process.exitCode).toBeUndefined();
  });

  it('refuses PowerShell and nu, whose @omc names do not parse there', async () => {
    await omc('init', 'pwsh', '--name', 'rev');
    expect(process.exitCode).toBe(2);
    expect(stderr).toContain('unknown shell "pwsh"');
  });
});
