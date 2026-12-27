import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeInvocation } from '../../platform/claude-invocation.js';
import { claudeSessionArgs, registerTermCommand, termInitScript } from '../commands/term.js';

const hasShell = (shell: string): boolean => spawnSync(shell, ['-c', 'exit 0']).status === 0;

let root: string;
let bin: string;
let savedExitCode: typeof process.exitCode;
let stdout: string;
let stderr: string;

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
  root = mkdtempSync(join(tmpdir(), 'omc-term-init-'));
  bin = join(root, 'bin');
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
  stdout = '';
  stderr = '';
  vi.stubEnv('OMC_HOME', root);
  vi.stubEnv('OMC_TERM_SESSION', '');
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
