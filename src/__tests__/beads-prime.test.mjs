/**
 * scripts/beads-prime.mjs, the SessionStart hook of the beads task tracker. Every case runs the hook as a child process with
 * a temporary HOME, config directory and project. `bd`, `npm` and `go` are fakes on PATH. They are Node scripts with an
 * absolute shebang, so the sandbox PATH is the fake directory alone. Each fake records its arguments in a file, and the
 * npm and go fakes record their working directory too. The hook builds its beads instructions from dist/, so the suite
 * builds dist/ first when it is missing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ensureGoBinOnPath, toolLaunch } from '../../scripts/beads-prime.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = join(REPO_ROOT, 'scripts', 'beads-prime.mjs');
const DIST_BEADS = join(REPO_ROOT, 'dist', 'hooks', 'beads-context', 'core.js');
const CONTEXT_LIMIT = 9500;
const created = [];
// The fakes are shebang scripts without an extension, which Windows does not launch.
const posixDescribe = process.platform === 'win32' ? describe.skip : describe;

// Fake command bodies. Each file starts with a shebang that runs this same node binary.
const fakeScript = body => `#!${process.execPath}\n${body}`;

// bd: `--version` succeeds silently; other calls are recorded in CALLS; `prime` prints the file named by PRIME_OUTPUT.
const FAKE_BD = fakeScript(`const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== '--version') appendFileSync(process.env.CALLS, 'bd ' + args.join(' ') + '\\n');
if (args[0] === 'prime') process.stdout.write(readFileSync(process.env.PRIME_OUTPUT, 'utf8'));
`);

// npm: records the call; unless NPM_FAILS is set, it installs the fake bd into BIN.
const FAKE_NPM = fakeScript(`const { appendFileSync, copyFileSync, chmodSync } = require('node:fs');
const { join } = require('node:path');
appendFileSync(process.env.CALLS, 'npm ' + process.argv.slice(2).join(' ') + '\\n');
appendFileSync(process.env.CWD_LOG, process.cwd() + '\\n');
if (process.env.NPM_FAILS) process.exitCode = 1;
else {
  const bd = join(process.env.BIN, 'bd');
  copyFileSync(process.env.FAKE_BD_SOURCE, bd);
  chmodSync(bd, 0o755);
}
`);

// go: `version` succeeds silently; `env` prints GOBIN and GOPATH; an install is recorded with the environment it ran with
// and writes bd into the GOPATH bin directory, as go install does.
const FAKE_GO = fakeScript(`const { appendFileSync, chmodSync, copyFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'version') process.exit(0);
if (args[0] === 'env') {
  process.stdout.write((process.env.GOBIN || '') + '\\n' + (process.env.GOPATH || '') + '\\n');
  process.exit(0);
}
appendFileSync(process.env.CALLS, 'go ' + args.join(' ') + ' CGO_ENABLED=' + process.env.CGO_ENABLED + ' GOFLAGS=' + process.env.GOFLAGS + '\\n');
appendFileSync(process.env.CWD_LOG, process.cwd() + '\\n');
const bin = join(process.env.GOPATH, 'bin');
mkdirSync(bin, { recursive: true });
const bd = join(bin, 'bd');
copyFileSync(process.env.FAKE_BD_SOURCE, bd);
chmodSync(bd, 0o755);
`);

beforeAll(() => {
  if (existsSync(DIST_BEADS)) return;
  execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { cwd: REPO_ROOT, stdio: 'ignore', timeout: 600_000 });
}, 600_000);

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function setup({ taskTool, settings, beadsDir = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'omc-beads-prime-'));
  created.push(home);
  const ctx = {
    home,
    config: join(home, 'config'),
    project: join(home, 'project'),
    bin: join(home, 'bin'),
    calls: join(home, 'calls.log'),
    primeOutput: join(home, 'prime.json'),
    fakeBdSource: join(home, 'fake-bd.js'),
  };
  for (const dir of [ctx.config, ctx.project, ctx.bin]) mkdirSync(dir, { recursive: true });
  if (taskTool !== undefined) writeFileSync(join(ctx.config, '.omc-config.json'), JSON.stringify({ taskTool }));
  if (settings !== undefined) {
    mkdirSync(join(ctx.project, '.claude'), { recursive: true });
    writeFileSync(join(ctx.project, '.claude', 'settings.json'), JSON.stringify(settings));
  }
  if (beadsDir) mkdirSync(join(ctx.project, '.beads'));
  writeFileSync(ctx.primeOutput, JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'BD-PRIME-STUB' } }));
  writeFileSync(ctx.fakeBdSource, FAKE_BD);
  chmodSync(ctx.fakeBdSource, 0o755);
  return ctx;
}

function installFake(ctx, name, body) {
  const path = join(ctx.bin, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function installFakeBd(ctx) {
  installFake(ctx, 'bd', FAKE_BD);
}

// The hook sees only the fake bin directory on PATH, so a real bd, npm or go cannot answer. The hook starts node by its
// absolute path, and the fakes run through their absolute shebang.
function hookEnv(ctx, extra = {}) {
  return {
    PATH: ctx.bin,
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    CLAUDE_CONFIG_DIR: ctx.config,
    CLAUDE_PLUGIN_ROOT: REPO_ROOT,
    OMC_STATE_DIR: join(ctx.home, 'state'),
    OMC_NOTIFY: '0',
    BIN: ctx.bin,
    CALLS: ctx.calls,
    CWD_LOG: join(ctx.home, 'cwd.log'),
    PRIME_OUTPUT: ctx.primeOutput,
    FAKE_BD_SOURCE: ctx.fakeBdSource,
    GOPATH: join(ctx.home, 'gopath'),
    ...extra,
  };
}

function runHook(ctx, { source = 'startup', env = {} } = {}) {
  return spawnSync(process.execPath, [HOOK], {
    cwd: ctx.project,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1', cwd: ctx.project, source }),
    encoding: 'utf8',
    timeout: 60_000,
    env: hookEnv(ctx, env),
  });
}

function additionalContext(result) {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()).hookSpecificOutput.additionalContext;
}

function callLines(ctx) {
  return existsSync(ctx.calls) ? readFileSync(ctx.calls, 'utf8').split('\n').filter(Boolean) : [];
}

async function waitFor(check, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for the background install');
    await delay(100);
  }
}

// The state root of a project outside git is <OMC_STATE_DIR>/non-git; the install log lives in its state/ directory.
const installLog = ctx => join(ctx.home, 'state', 'non-git', 'state', 'beads-install.log');
const installFinished = ctx => existsSync(installLog(ctx)) && readFileSync(installLog(ctx), 'utf8').includes('finished');

posixDescribe('beads-prime SessionStart hook: taskTool beads', () => {
  it.each(['startup', 'resume', 'clear', 'compact'])('passes the output of bd prime --hook-json on %s', (source) => {
    const ctx = setup({ taskTool: 'beads' });
    installFakeBd(ctx);
    expect(additionalContext(runHook(ctx, { source }))).toBe('BD-PRIME-STUB');
  }, 60_000);

  it('falls back to the static instructions and names the reason when bd is missing', () => {
    const ctx = setup({ taskTool: 'beads' });
    const text = additionalContext(runHook(ctx));
    expect(text).toContain('Task Management: Beads');
    expect(text).toContain('bd unavailable');
  }, 60_000);

  it('prints nothing when the user settings already run bd prime at SessionStart', () => {
    const ctx = setup({
      taskTool: 'beads',
      settings: { hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'bd prime' }] }] } },
    });
    installFakeBd(ctx);
    const result = runHook(ctx);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('');
  }, 60_000);

  it('prints nothing when the user settings run bd prime through command and args', () => {
    const ctx = setup({
      taskTool: 'beads',
      settings: { hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'bd', args: ['prime', '--hook-json'] }] }] } },
    });
    installFakeBd(ctx);
    const result = runHook(ctx);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('');
  }, 60_000);

  it('caps the injected text at 9500 characters', () => {
    const ctx = setup({ taskTool: 'beads' });
    installFakeBd(ctx);
    writeFileSync(ctx.primeOutput, JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'A'.repeat(20_000) } }));
    expect(additionalContext(runHook(ctx)).length).toBe(CONTEXT_LIMIT);
  }, 60_000);
});

posixDescribe('beads-prime SessionStart hook: other task tools', () => {
  it('prints the beads-rust instructions for taskTool beads-rust', () => {
    const ctx = setup({ taskTool: 'beads-rust' });
    expect(additionalContext(runHook(ctx))).toContain('Task Management: Beads-Rust');
  }, 60_000);

  it('prints nothing for taskTool builtin without OMC_BEADS_DETECT', () => {
    const ctx = setup({ taskTool: 'builtin', beadsDir: true });
    const result = runHook(ctx);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('');
  }, 60_000);

  it('prints the .beads/ hint for taskTool builtin with OMC_BEADS_DETECT=1', () => {
    const ctx = setup({ taskTool: 'builtin', beadsDir: true });
    expect(additionalContext(runHook(ctx, { env: { OMC_BEADS_DETECT: '1' } }))).toContain('bd prime');
  }, 60_000);

  it('prints nothing without a config file', () => {
    const ctx = setup({});
    const result = runHook(ctx);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('');
  }, 60_000);
});

posixDescribe('beads-prime SessionStart hook: install in a remote web session', () => {
  it('does nothing without CLAUDE_CODE_REMOTE=true', () => {
    const ctx = setup({ taskTool: 'beads' });
    installFake(ctx, 'npm', FAKE_NPM);
    const envFile = join(ctx.home, 'claude-env');
    const result = runHook(ctx, { env: { OMC_BEADS_WEB_INSTALL: '1', CLAUDE_ENV_FILE: envFile } });
    expect(result.status).toBe(0);
    expect(callLines(ctx)).toEqual([]);
    expect(existsSync(envFile)).toBe(false);
  }, 60_000);

  it('installs bd once with npm and runs bd init once across two starts', async () => {
    const ctx = setup({ taskTool: 'beads' });
    installFake(ctx, 'npm', FAKE_NPM);
    const env = { OMC_BEADS_WEB_INSTALL: '1', CLAUDE_CODE_REMOTE: 'true', CLAUDE_ENV_FILE: join(ctx.home, 'claude-env') };
    runHook(ctx, { env });
    runHook(ctx, { env });
    await waitFor(() => installFinished(ctx));
    expect(callLines(ctx).filter(line => line.startsWith('npm '))).toEqual(['npm install -g @beads/bd']);
    expect(callLines(ctx).filter(line => line === 'bd init --quiet')).toEqual(['bd init --quiet']);
  }, 120_000);

  it('runs npm and go outside the project, so the project .npmrc is not read', async () => {
    const ctx = setup({ taskTool: 'beads' });
    installFake(ctx, 'npm', FAKE_NPM);
    installFake(ctx, 'go', FAKE_GO);
    runHook(ctx, { env: { OMC_BEADS_WEB_INSTALL: '1', CLAUDE_CODE_REMOTE: 'true', NPM_FAILS: '1' } });
    await waitFor(() => installFinished(ctx));
    const dirs = readFileSync(join(ctx.home, 'cwd.log'), 'utf8').split('\n').filter(Boolean);
    expect(dirs).toHaveLength(2);
    const project = realpathSync(ctx.project);
    for (const dir of dirs) expect(dir.startsWith(project)).toBe(false);
  }, 120_000);

  it('installs bd with go into the GOPATH bin directory, then runs bd init', async () => {
    const ctx = setup({ taskTool: 'beads' });
    installFake(ctx, 'npm', FAKE_NPM);
    installFake(ctx, 'go', FAKE_GO);
    runHook(ctx, { env: { OMC_BEADS_WEB_INSTALL: '1', CLAUDE_CODE_REMOTE: 'true', NPM_FAILS: '1' } });
    await waitFor(() => installFinished(ctx));
    expect(callLines(ctx)).toEqual([
      'npm install -g @beads/bd',
      'go install github.com/steveyegge/beads/cmd/bd@latest CGO_ENABLED=1 GOFLAGS=-tags=gms_pure_go',
      'bd init --quiet',
    ]);
  }, 120_000);

  it('appends the directory go reports as its bin directory to CLAUDE_ENV_FILE once', async () => {
    const ctx = setup({ taskTool: 'beads' });
    installFake(ctx, 'go', FAKE_GO);
    const envFile = join(ctx.home, 'claude-env');
    const env = { OMC_BEADS_WEB_INSTALL: '1', CLAUDE_CODE_REMOTE: 'true', CLAUDE_ENV_FILE: envFile };
    runHook(ctx, { env });
    runHook(ctx, { env });
    await waitFor(() => installFinished(ctx));
    const exported = readFileSync(envFile, 'utf8').split('\n').filter(line => line.startsWith('export PATH='));
    expect(exported).toEqual([`export PATH="$PATH:${join(ctx.home, 'gopath', 'bin')}"`]);
  }, 60_000);

  describe('install lock', () => {
    const remoteEnv = ctx => ({ OMC_BEADS_WEB_INSTALL: '1', CLAUDE_CODE_REMOTE: 'true', CLAUDE_ENV_FILE: join(ctx.home, 'claude-env') });
    const lockOf = ctx => join(dirname(installLog(ctx)), 'beads-install.lock');
    function holdLock(ctx, ageMs) {
      mkdirSync(dirname(lockOf(ctx)), { recursive: true });
      writeFileSync(lockOf(ctx), '');
      const at = (Date.now() - ageMs) / 1000;
      utimesSync(lockOf(ctx), at, at);
    }

    it.each([
      ['a fresh', 60_000],
      // The three step limits (npm, go, bd init) add up to 30 minutes; the lock is still held at 35.
      ['a 35 minute old', 35 * 60_000],
    ])('does not start npm while %s lock is held', async (_label, ageMs) => {
      const ctx = setup({ taskTool: 'beads' });
      installFake(ctx, 'npm', FAKE_NPM);
      holdLock(ctx, ageMs);
      runHook(ctx, { env: remoteEnv(ctx) });
      await waitFor(() => existsSync(installLog(ctx)) && readFileSync(installLog(ctx), 'utf8').includes('holds the lock'));
      expect(callLines(ctx)).toEqual([]);
      expect(existsSync(lockOf(ctx))).toBe(true);
    }, 120_000);

    it('replaces a lock older than the stale limit and installs', async () => {
      const ctx = setup({ taskTool: 'beads' });
      installFake(ctx, 'npm', FAKE_NPM);
      holdLock(ctx, 2 * 60 * 60_000);
      runHook(ctx, { env: remoteEnv(ctx) });
      await waitFor(() => installFinished(ctx));
      expect(callLines(ctx)).toContain('npm install -g @beads/bd');
    }, 120_000);
  });
});

posixDescribe('beads-prime ensureGoBinOnPath', () => {
  it('writes one double-quoted PATH export, and the shell reads back the directory unchanged', () => {
    const ctx = setup({});
    const envFile = join(ctx.home, 'claude-env');
    const dir = '/opt/my go/"bin"/$HOME/`bin`/\\x';
    ensureGoBinOnPath(envFile, dir);
    ensureGoBinOnPath(envFile, dir);
    expect(readFileSync(envFile, 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
    const path = execFileSync('sh', ['-c', `. "${envFile}" && printf %s "$PATH"`], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(path).toBe(`/usr/bin:/bin:${dir}`);
  });
});

// toolLaunch takes the platform and PATH as arguments, so the Windows search runs on every host.
describe('beads-prime toolLaunch: Windows search', () => {
  const sameDrive = !isAbsolute(relative(process.cwd(), tmpdir()));
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-beads-launch-'));
    created.push(dir);
    return dir;
  };
  const touch = (dir, file) => writeFileSync(join(dir, file), '');

  it.each(['linux', 'darwin'])('keeps the bare name on %s', (platform) => {
    expect(toolLaunch('bd', { platform, env: {} })).toEqual({ file: 'bd', shell: false });
  });

  it('launches an .exe found in the first PATH entry that holds the tool', () => {
    const first = tempDir();
    const second = tempDir();
    touch(first, 'bd.exe');
    touch(second, 'bd.exe');
    expect(toolLaunch('bd', { platform: 'win32', env: { PATH: `${first};${second}` } }))
      .toEqual({ file: join(first, 'bd.exe'), shell: false });
  });

  it('prefers .exe over .cmd within one PATH entry', () => {
    const dir = tempDir();
    touch(dir, 'bd.cmd');
    touch(dir, 'bd.exe');
    expect(toolLaunch('bd', { platform: 'win32', env: { PATH: dir } })).toEqual({ file: join(dir, 'bd.exe'), shell: false });
  });

  it('runs a .cmd launcher through the shell, with its path quoted', () => {
    const dir = tempDir();
    touch(dir, 'npm.cmd');
    expect(toolLaunch('npm', { platform: 'win32', env: { PATH: dir } }))
      .toEqual({ file: `"${join(dir, 'npm.cmd')}"`, shell: true });
  });

  it('takes the earlier PATH entry even when it holds only a .cmd launcher', () => {
    const cmdDir = tempDir();
    const exeDir = tempDir();
    touch(cmdDir, 'go.cmd');
    touch(exeDir, 'go.exe');
    expect(toolLaunch('go', { platform: 'win32', env: { PATH: `${cmdDir};${exeDir}` } }))
      .toEqual({ file: `"${join(cmdDir, 'go.cmd')}"`, shell: true });
  });

  it('returns null when no PATH entry holds the tool, so a project file is never launched', () => {
    const project = tempDir();
    const empty = tempDir();
    touch(project, 'bd.exe');
    expect(toolLaunch('bd', { platform: 'win32', env: { PATH: empty } })).toBeNull();
    expect(toolLaunch('bd', { platform: 'win32', env: {} })).toBeNull();
  });

  it.skipIf(!sameDrive)('skips empty and relative PATH entries', () => {
    const dir = tempDir();
    touch(dir, 'bd.exe');
    const relativeDir = relative(process.cwd(), dir);
    expect(toolLaunch('bd', { platform: 'win32', env: { PATH: `;${relativeDir}` } })).toBeNull();
    expect(toolLaunch('bd', { platform: 'win32', env: { PATH: `;${dir}` } })).toEqual({ file: join(dir, 'bd.exe'), shell: false });
  });
});
