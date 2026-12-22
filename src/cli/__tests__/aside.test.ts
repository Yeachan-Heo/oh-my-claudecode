import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const INSTALL_URL = 'https://releases.aside.com/install.sh';

// The stand-in `aside` binary prints its argument count, then each argument on its own line.
const ARGV_ECHO = 'echo "$#"; for a in "$@"; do printf \'%s\\n\' "$a"; done';

interface Workspace {
  root: string;
  home: string;
  localBin: string;
  marker: string;
}

function makeWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'omc-aside-'));
  const home = join(root, 'home');
  const localBin = join(home, '.local', 'bin');
  mkdirSync(localBin, { recursive: true });
  return { root, home, localBin, marker: join(root, 'binary-ran') };
}

function writeExecutable(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

function writeArgvAside(path: string, marker: string): string {
  return writeExecutable(path, `touch "${marker}"\n${ARGV_ECHO}`);
}

function parseArgv(stdout: string): string[] {
  const [count, ...rest] = stdout.split('\n');
  return rest.slice(0, Number(count));
}

function runOmc(
  args: readonly string[],
  options: { home: string; path: string; env?: Record<string, string>; timeout?: number },
) {
  const { CLAUDECODE: _cc, OMC_SECURITY: _sec, ...cleanEnv } = process.env;
  return spawnSync(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, ...args], {
    cwd: options.home,
    encoding: 'utf-8',
    timeout: options.timeout,
    env: { ...cleanEnv, HOME: options.home, PATH: options.path, ...options.env },
  });
}

describe('omc aside', () => {
  let ws: Workspace;

  beforeEach(() => {
    ws = makeWorkspace();
  });

  afterEach(() => {
    rmSync(ws.root, { recursive: true, force: true });
  });

  it('passes an exec subcommand and its quoted arguments to the binary unchanged', () => {
    const bin = writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const result = runOmc(['aside', 'exec', 'a b', '--flag'], { home: ws.home, path: '/usr/bin:/bin' });

    expect({ status: result.status, argv: parseArgv(result.stdout), bin }).toEqual({
      status: 0,
      argv: ['exec', 'a b', '--flag'],
      bin,
    });
  });

  it('passes the binary exit code through, so a failed exec is not reported as success', () => {
    writeExecutable(join(ws.localBin, 'aside'), 'exit 7');
    const result = runOmc(['aside', 'exec', 'x'], { home: ws.home, path: '/usr/bin:/bin' });
    expect(result.status).toBe(7);
  }, 60_000);

  it('finds the binary on PATH when no candidate under HOME holds it', () => {
    const pathDir = join(ws.root, 'path-bin');
    const bin = writeArgvAside(join(pathDir, 'aside'), ws.marker);
    const result = runOmc(['aside', 'exec', 'from path'], { home: ws.home, path: `${pathDir}:/usr/bin:/bin` });

    expect({ status: result.status, argv: parseArgv(result.stdout), ran: existsSync(ws.marker), bin }).toEqual({
      status: 0,
      argv: ['exec', 'from path'],
      ran: true,
      bin,
    });
  });

  it('joins a bare prompt into one exec argument', () => {
    writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const result = runOmc(['aside', 'zrób', 'coś'], { home: ws.home, path: '/usr/bin:/bin' });

    expect({ status: result.status, argv: parseArgv(result.stdout) }).toEqual({
      status: 0,
      argv: ['exec', 'zrób coś'],
    });
  });

  it('sends -h to aside instead of printing commander help', () => {
    writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const result = runOmc(['aside', '-h'], { home: ws.home, path: '/usr/bin:/bin' });

    expect({ status: result.status, argv: parseArgv(result.stdout), commanderHelp: result.stdout.includes('Usage:') }).toEqual({
      status: 0,
      argv: ['exec', '-h'],
      commanderHelp: false,
    });
  });

  it('exits 1 with the installer address and never tries to download when no binary exists', () => {
    const curlMarker = join(ws.root, 'curl-ran');
    // The stubs use the shell builtin `:`, since the PATH here has no `touch`.
    writeExecutable(join(ws.root, 'empty-bin', 'curl'), `: > "${curlMarker}"`);
    writeExecutable(join(ws.root, 'empty-bin', 'bash'), `: > "${curlMarker}"`);
    // Control: a stub that is run leaves its marker, so a missing marker below means the stub did not run.
    const controlMarker = join(ws.root, 'control-ran');
    spawnSync(writeExecutable(join(ws.root, 'control', 'curl'), `: > "${controlMarker}"`), [], { encoding: 'utf-8' });
    expect(existsSync(controlMarker)).toBe(true);
    const result = runOmc(['aside', 'exec', 'x'], {
      home: ws.home,
      path: join(ws.root, 'empty-bin'),
    });

    expect({ status: result.status, mentionsInstaller: result.stderr.includes(INSTALL_URL), downloadAttempted: existsSync(curlMarker) }).toEqual({
      status: 1,
      mentionsInstaller: true,
      downloadAttempted: false,
    });
  });

  it('finds the binary under the second candidate path of the test HOME', () => {
    const bin = writeArgvAside(join(ws.home, '.aside', 'cli', 'Aside CLI.app', 'Contents', 'MacOS', 'aside'), ws.marker);
    const result = runOmc(['aside', 'exec', 'x'], { home: ws.home, path: '/usr/bin:/bin' });

    expect({ status: result.status, argv: parseArgv(result.stdout), bin }).toEqual({
      status: 0,
      argv: ['exec', 'x'],
      bin,
    });
  });

  it('refuses repl without a terminal on stdin, exit 2, and never starts the binary', () => {
    writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const result = runOmc(['aside', 'repl'], { home: ws.home, path: '/usr/bin:/bin' });

    expect({ status: result.status, ran: existsSync(ws.marker), saysTerminal: result.stderr.includes('terminal') }).toEqual({
      status: 2,
      ran: false,
      saysTerminal: true,
    });
  });

  it('mcp prints the whole claude mcp add line for the resolved binary', () => {
    const bin = writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const result = runOmc(['aside', 'mcp'], { home: ws.home, path: '/usr/bin:/bin' });

    expect({ status: result.status, ran: existsSync(ws.marker), lines: result.stdout.split('\n') }).toEqual({
      status: 0,
      ran: false,
      lines: expect.arrayContaining([`claude mcp add --scope project aside -- ${bin} mcp`]),
    });
  });

  it('blocks exec and prompts when external LLM is disabled, but still runs account', () => {
    writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const env = { OMC_SECURITY: 'strict' };
    // Each start loads the whole CLI through tsx, so a cold or loaded runner can take several seconds per start.
    const timeout = 60_000;
    const blockedExec = runOmc(['aside', 'exec', 'x'], { home: ws.home, path: '/usr/bin:/bin', env, timeout });
    const blockedPrompt = runOmc(['aside', 'x'], { home: ws.home, path: '/usr/bin:/bin', env, timeout });
    const blockedMcp = runOmc(['aside', 'mcp'], { home: ws.home, path: '/usr/bin:/bin', env, timeout });

    expect({
      exec: blockedExec.status,
      prompt: blockedPrompt.status,
      mcp: blockedMcp.status,
      ranWhileBlocked: existsSync(ws.marker),
    }).toEqual({ exec: 1, prompt: 1, mcp: 1, ranWhileBlocked: false });

    const account = runOmc(['aside', 'account', '--json'], { home: ws.home, path: '/usr/bin:/bin', env, timeout });
    expect({ status: account.status, argv: parseArgv(account.stdout) }).toEqual({
      status: 0,
      argv: ['account', '--json'],
    });
  }, 120_000);

  it('takes the words after help as a prompt, not as the usage text', () => {
    writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const result = runOmc(['aside', 'help', 'me', 'refactor'], { home: ws.home, path: '/usr/bin:/bin' });

    expect({ status: result.status, argv: parseArgv(result.stdout) }).toEqual({
      status: 0,
      argv: ['exec', 'help me refactor'],
    });
  });

  it('the skill account example is an invocation the wrapper routes to account', () => {
    const skill = readFileSync(join(REPO_ROOT, 'skills', 'aside', 'SKILL.md'), 'utf8');
    const example = skill.split('\n').find((line) => line.startsWith('/oh-my-claudecode:aside account'));

    expect(example).toBeDefined();
    const words = example!.trim().split(/\s+/);
    expect(words[0]).toBe('/oh-my-claudecode:aside');
    expect(words[1]).toBe('account');
    expect(words.slice(2).every((word) => word.startsWith('-'))).toBe(true);
  });

  it('takes the words after account as a prompt, so the external LLM gate applies to it', () => {
    writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const result = runOmc(['aside', 'account', 'for', 'the', 'edge', 'cases'], {
      home: ws.home,
      path: '/usr/bin:/bin',
      env: { OMC_SECURITY: 'strict' },
      timeout: 60_000,
    });

    expect({ status: result.status, ranWhileBlocked: existsSync(ws.marker) }).toEqual({ status: 1, ranWhileBlocked: false });
  }, 120_000);

  it('prints the binary path with no subcommand', () => {
    const bin = writeArgvAside(join(ws.localBin, 'aside'), ws.marker);
    const result = runOmc(['aside'], { home: ws.home, path: '/usr/bin:/bin' });

    expect({ status: result.status, pathShown: result.stdout.includes(`Aside CLI: ${bin}`) }).toEqual({
      status: 0,
      pathShown: true,
    });
  });

  it('stops an exec that outlives the internal limit with its own message and a nonzero code', async () => {
    const { asideCommand } = await import('../aside.js');
    writeExecutable(join(ws.localBin, 'aside'), 'exec sleep 5');
    const savedHome = process.env.HOME;
    const savedPath = process.env.PATH;
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    process.env.HOME = ws.home;
    process.env.PATH = '/usr/bin:/bin';
    try {
      const code = await asideCommand(['exec', 'x'], { timeoutMs: 300 });
      expect({ nonzero: code !== 0, ownMessage: writes.join('').includes('did not finish') }).toEqual({
        nonzero: true,
        ownMessage: true,
      });
    } finally {
      spy.mockRestore();
      process.env.HOME = savedHome;
      process.env.PATH = savedPath;
    }
  }, 15000);

  it('kills an exec that ignores SIGTERM after the grace period and exits 124', async () => {
    const { asideCommand } = await import('../aside.js');
    writeExecutable(join(ws.localBin, 'aside'), 'trap "" TERM\nwhile true; do sleep 1; done');
    const savedHome = process.env.HOME;
    const savedPath = process.env.PATH;
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.env.HOME = ws.home;
    process.env.PATH = '/usr/bin:/bin';
    try {
      const code = await asideCommand(['exec', 'x'], { timeoutMs: 300 });
      expect(code).toBe(124);
    } finally {
      spy.mockRestore();
      process.env.HOME = savedHome;
      process.env.PATH = savedPath;
    }
  }, 20000);
});
