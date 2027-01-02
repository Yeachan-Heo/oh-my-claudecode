import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  manualResumeCommand,
  parseDarwinProcessEnvironment,
  readSessionEnvironment,
  writeRestartLauncher,
  type RestartLauncher,
} from '../mcp-restart-launcher.js';

const SESSION = '5f2a8c1e-0000-4000-8000-00000000c0de';

/** Prints what the launched program received; the launcher file must already be gone and no other launcher may remain. */
const PROBE = [
  "const fs = require('node:fs');",
  'const dir = process.env.TMPDIR;',
  "const leftovers = fs.readdirSync(dir).filter((name) => name.startsWith('omc-restart-'));",
  'process.stdout.write(JSON.stringify({ env: process.env, args: process.argv.slice(1), cwd: process.cwd(), leftovers }));',
].join('\n');

const ARGS = ['plain', 'has space', "it's", '$HOME `id`', 'multi\nline', ''];

interface ProbeReport {
  env: Record<string, string>;
  args: string[];
  cwd: string;
  leftovers: string[];
}

let tmpRoot: string;
let savedTmpdir: string | undefined;
let launchers: RestartLauncher[];

beforeEach(() => {
  tmpRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-launch-test-')));
  savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmpRoot;
  launchers = [];
});

afterEach(() => {
  for (const launcher of launchers) launcher.remove();
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function writeLauncher(env: Record<string, string>, args: string[] = ['-e', PROBE, ...ARGS]): RestartLauncher {
  const cwd = join(tmpRoot, 'work');
  mkdirSync(cwd, { recursive: true });
  const launcher = writeRestartLauncher({
    env: { HOME: tmpRoot, PATH: '/usr/bin:/bin', TMPDIR: tmpRoot, ...env },
    cwd,
    program: process.execPath,
    args,
  });
  launchers.push(launcher);
  return launcher;
}

/** Runs the launcher exactly as the restart does: `/usr/bin/env -i /bin/sh <file>`. */
function runLauncher(launcher: RestartLauncher): ProbeReport {
  const result = spawnSync(launcher.argv[0], launcher.argv.slice(1), { encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as ProbeReport;
}

describe.skipIf(process.platform === 'win32')('writeRestartLauncher', () => {
  it('starts through env -i and /bin/sh with the launcher path', () => {
    const launcher = writeLauncher({});
    expect(launcher.argv).toEqual(['/usr/bin/env', '-i', '/bin/sh', launcher.path]);
  });

  it('restores values exactly: newline, apostrophe, dollar, backquote, spaces, empty', () => {
    const env = {
      OMC_TEST_MULTILINE: 'first line\nsecond line',
      OMC_TEST_QUOTE: "it's",
      OMC_TEST_DOLLAR: '$HOME $(id) `id` \\n',
      OMC_TEST_SPACES: '  padded  ',
      OMC_TEST_EMPTY: '',
    };
    const report = runLauncher(writeLauncher(env));
    for (const [name, value] of Object.entries(env)) expect(report.env[name]).toBe(value);
  });

  it('passes arguments unchanged and runs the program in the given directory', () => {
    const launcher = writeLauncher({});
    const report = runLauncher(launcher);
    expect(report.args).toEqual(ARGS);
    expect(report.cwd).toBe(join(tmpRoot, 'work'));
  });

  it('keeps env values out of the argv that starts the launcher', () => {
    const launcher = writeLauncher({ OMC_TEST_SECRET: 'sekret-wartosc' });
    expect(launcher.argv.join('\n')).not.toContain('sekret-wartosc');
  });

  it('removes the launcher file before the program runs and leaves no directory behind', () => {
    const launcher = writeLauncher({});
    const report = runLauncher(launcher);
    expect(report.leftovers).toEqual([]);
    expect(existsSync(launcher.path)).toBe(false);
    expect(existsSync(dirname(launcher.path))).toBe(false);
  });

  it('removes the files with the node of this process, not with /bin/rm or /bin/rmdir', () => {
    const launcher = writeLauncher({});
    const script = readFileSync(launcher.path, 'utf8');
    expect(script.split('\n')[0]).toContain(process.execPath);
    expect(script).not.toContain('/bin/rm');
    expect(script).not.toContain('/bin/rmdir');
  });

  it('creates the launcher under an absolute path when TMPDIR is relative', () => {
    process.env.TMPDIR = relative(process.cwd(), tmpRoot);
    const launcher = writeLauncher({});
    expect(isAbsolute(launcher.path)).toBe(true);
    expect(dirname(dirname(launcher.path))).toBe(tmpRoot);
  });

  it('creates a 0700 directory and a 0600 file', () => {
    const launcher = writeLauncher({});
    expect(statSync(dirname(launcher.path)).mode & 0o777).toBe(0o700);
    expect(statSync(launcher.path).mode & 0o777).toBe(0o600);
  });

  it('leaves out names sh cannot export, without their values appearing in the file', () => {
    const launcher = writeLauncher({ OMC_TEST_OK: 'kept', UID: '4242', 'BAD-NAME': 'dropped-value' });
    const script = readFileSync(launcher.path, 'utf8');
    const report = runLauncher(launcher);
    expect(report.env.OMC_TEST_OK).toBe('kept');
    expect(report.env).not.toHaveProperty('UID');
    expect(report.env).not.toHaveProperty('BAD-NAME');
    expect(script).not.toContain('4242');
    expect(script).not.toContain('dropped-value');
  });

  it('remove() deletes the directory and can be called again', () => {
    const launcher = writeLauncher({});
    const dir = dirname(launcher.path);
    launcher.remove();
    expect(existsSync(dir)).toBe(false);
    expect(() => launcher.remove()).not.toThrow();
  });
});

describe('parseDarwinProcessEnvironment', () => {
  const PANE = '%4';
  const COMMAND = `/opt/claude/bin/claude --resume ${SESSION}`;

  it('reads the variables after the command words', () => {
    const output = `${COMMAND} HOME=/Users/ana PATH=/usr/bin:/bin TMUX_PANE=%4 CLAUDE_CONFIG_DIR=/Users/ana/.claude-work\n`;
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, output, PANE)).toEqual({
      ok: true,
      env: {
        HOME: '/Users/ana',
        PATH: '/usr/bin:/bin',
        TMUX_PANE: '%4',
        CLAUDE_CONFIG_DIR: '/Users/ana/.claude-work',
      },
      omitted: [],
    });
  });

  it('takes the variables from the environment, never from an argument that looks like one', () => {
    const command = `/opt/claude/bin/claude CLAUDE_CONFIG_DIR=/Users/ana/wrong --resume ${SESSION}`;
    const output = `${command} HOME=/Users/ana PATH=/usr/bin TMUX_PANE=%4 CLAUDE_CONFIG_DIR=/Users/ana/right\n`;
    expect(parseDarwinProcessEnvironment(`${command}\n`, output, PANE)).toEqual({
      ok: true,
      env: { HOME: '/Users/ana', PATH: '/usr/bin', TMUX_PANE: '%4', CLAUDE_CONFIG_DIR: '/Users/ana/right' },
      omitted: [],
    });
  });

  it('restores a variable other than the account one whose value has spaces, ^ or M-, as ps prints it', () => {
    const output = `${COMMAND} HOME=/Users/ana PATH=/usr/bin TMUX_PANE=%4 LESS=-R  -F GIT_X=a^A PLAIN=x M-y\n`;
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, output, PANE)).toEqual({
      ok: true,
      env: {
        HOME: '/Users/ana',
        PATH: '/usr/bin',
        TMUX_PANE: '%4',
        LESS: '-R  -F',
        GIT_X: 'a^A',
        PLAIN: 'x M-y',
      },
      omitted: [],
    });
  });

  it('reports a hidden environment when no variable is shown', () => {
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, `${COMMAND}\n`, PANE)).toEqual({
      ok: false,
      reason: 'environment_hidden',
    });
  });

  it('refuses an environment that does not follow the arguments', () => {
    const output = `/usr/bin/other HOME=/Users/ana PATH=/usr/bin TMUX_PANE=%4\n`;
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, output, PANE)).toEqual({
      ok: false,
      reason: 'environment_ambiguous',
    });
  });

  it('refuses an account variable whose value contains a space', () => {
    const text = `${COMMAND} HOME=/Users/ana PATH=/usr/bin TMUX_PANE=%4 CLAUDE_CONFIG_DIR=/Users/ana/my config\n`;
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, text, PANE)).toEqual({
      ok: false,
      reason: 'environment_ambiguous',
    });
  });

  it('refuses an account variable that ps escapes with ^, M- or an octal escape', () => {
    for (const value of ['/x^A', '/xM-y', '/x\\011y']) {
      const text = `${COMMAND} HOME=/Users/ana PATH=/usr/bin TMUX_PANE=%4 CLAUDE_CONFIG_DIR=${value}\n`;
      expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, text, PANE)).toEqual({
        ok: false,
        reason: 'environment_escaped',
      });
    }
  });

  it('refuses an account variable that is set twice', () => {
    const text = `${COMMAND} HOME=/Users/ana PATH=/usr/bin TMUX_PANE=%4 CLAUDE_CONFIG_DIR=/a CLAUDE_CONFIG_DIR=/b\n`;
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, text, PANE)).toEqual({
      ok: false,
      reason: 'environment_ambiguous',
    });
  });

  it('refuses any variable that is set twice, not only the account one', () => {
    const text = `${COMMAND} HOME=/Users/ana X=a PATH=/zly PATH=/usr/bin TMUX_PANE=%4\n`;
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, text, PANE)).toEqual({
      ok: false,
      reason: 'environment_ambiguous',
    });
  });

  it('lists the names it cannot carry over, without their values', () => {
    const text = `${COMMAND} HOME=/Users/ana PATH=/usr/bin TMUX_PANE=%4 UID=501 BAD-NAME=secret-value\n`;
    const result = parseDarwinProcessEnvironment(`${COMMAND}\n`, text, PANE);
    expect(result).toEqual({
      ok: true,
      env: { HOME: '/Users/ana', PATH: '/usr/bin', TMUX_PANE: '%4' },
      omitted: ['UID', 'BAD-NAME'],
    });
    expect(JSON.stringify(result)).not.toContain('secret-value');
  });

  it('refuses an environment of another pane', () => {
    const text = `${COMMAND} HOME=/Users/ana PATH=/usr/bin TMUX_PANE=%9\n`;
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, text, PANE)).toEqual({
      ok: false,
      reason: 'environment_other_pane',
    });
  });

  it('refuses an environment without HOME', () => {
    const text = `${COMMAND} PATH=/usr/bin TMUX_PANE=%4\n`;
    expect(parseDarwinProcessEnvironment(`${COMMAND}\n`, text, PANE)).toEqual({
      ok: false,
      reason: 'environment_incomplete',
    });
  });
});

describe.skipIf(process.platform !== 'linux')('readSessionEnvironment on Linux', () => {
  it('reads the environment of a live process in its pane and lists the names sh cannot carry over', async () => {
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
      {
        env: { HOME: tmpRoot, PATH: '/usr/bin:/bin', TMUX_PANE: '%7', OMC_TEST_SPACED: 'a b\nc', UID: '4242', 'BAD-NAME': 'x' },
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    try {
      await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
      expect(await readSessionEnvironment(child.pid!, '%7')).toEqual({
        ok: true,
        env: expect.objectContaining({ OMC_TEST_SPACED: 'a b\nc', TMUX_PANE: '%7' }),
        omitted: expect.arrayContaining(['UID', 'BAD-NAME']),
      });
      const result = await readSessionEnvironment(child.pid!, '%7');
      expect(result.ok && result.env).not.toHaveProperty('UID');
      expect(await readSessionEnvironment(child.pid!, '%8')).toEqual({
        ok: false,
        reason: 'environment_other_pane',
      });
    } finally {
      child.kill();
    }
  });
});

describe('manualResumeCommand', () => {
  it('quotes the directory and flags and omits CLAUDE_CONFIG_DIR when it is null', () => {
    expect(
      manualResumeCommand({
        cwd: '/work/my repo',
        configDir: null,
        flags: ['--dangerously-skip-permissions'],
        sessionId: SESSION,
      }),
    ).toBe(`cd '/work/my repo' && claude '--dangerously-skip-permissions' --resume '${SESSION}'`);
  });

  it('sets CLAUDE_CONFIG_DIR before claude when it is given', () => {
    expect(
      manualResumeCommand({ cwd: '/work', configDir: '/home/ana/.claude "w"', flags: [], sessionId: SESSION }),
    ).toBe(`cd '/work' && CLAUDE_CONFIG_DIR='/home/ana/.claude "w"' claude --resume '${SESSION}'`);
  });

  it('replaces a --settings JSON value with a placeholder and keeps the token out', () => {
    const command = manualResumeCommand({
      cwd: '/work',
      configDir: null,
      flags: ['--settings', '{"env":{"T":"sekret"}}'],
      sessionId: SESSION,
    });
    expect(command).toBe(`cd '/work' && claude '--settings' '<your --settings JSON>' --resume '${SESSION}'`);
    expect(command).not.toContain('sekret');
  });

  it('replaces a --settings={...} value with a placeholder and keeps the token out', () => {
    const command = manualResumeCommand({
      cwd: '/work',
      configDir: null,
      flags: ['--settings={"env":{"T":"sekret"}}'],
      sessionId: SESSION,
    });
    expect(command).toBe(`cd '/work' && claude '--settings=<your --settings JSON>' --resume '${SESSION}'`);
    expect(command).not.toContain('sekret');
  });

  it('keeps a --settings file path as it is', () => {
    expect(
      manualResumeCommand({
        cwd: '/work',
        configDir: null,
        flags: ['--settings', '/x/settings.json'],
        sessionId: SESSION,
      }),
    ).toBe(`cd '/work' && claude '--settings' '/x/settings.json' --resume '${SESSION}'`);
  });
});
