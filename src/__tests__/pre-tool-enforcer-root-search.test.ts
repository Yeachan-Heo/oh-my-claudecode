/**
 * Root search guard of scripts/pre-tool-enforcer.mjs (OMC_ROOT_SEARCH_GUARD=1).
 * Every hook run gets its own temporary home, state and log directories.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'root-search-'));
  for (const dir of [join(tmp, 'home', 'projekty'), join(tmp, 'project', 'src'), join(tmp, 'state'), join(tmp, 'logs')]) {
    mkdirSync(dir, { recursive: true });
  }
  // The guard compares real paths, so the expected roots are the resolved ones.
  homeDir = realpathSync(join(tmp, 'home'));
  projectDir = realpathSync(join(tmp, 'project'));
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_STATE_DIR: stateDir,
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface CallOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

function callTool(toolName: string, toolInput: Record<string, unknown>, options: CallOptions = {}) {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    session_id: 'ses-root-search',
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd: options.cwd ?? projectDir,
  };
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(payload),
    env: hookEnv({ OMC_ROOT_SEARCH_GUARD: '1', ...options.env }),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function bash(command: string, options: CallOptions = {}) {
  return callTool('Bash', { command }, options);
}

function parseOutput(result: ReturnType<typeof callTool>): Record<string, any> | null {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  }
}

function verdictOf(result: ReturnType<typeof callTool>): 'allow' | 'deny' {
  return parseOutput(result)?.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'allow';
}

function reasonOf(result: ReturnType<typeof callTool>): string {
  return parseOutput(result)?.hookSpecificOutput?.permissionDecisionReason ?? '';
}

describe('root search guard (pre-tool-enforcer.mjs)', () => {
  it('denies a Grep of the filesystem root, with the way out', () => {
    const result = callTool('Grep', { pattern: 'foo', path: '/' });
    expect(verdictOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('Refusing to search the filesystem root `/`');
    expect(reasonOf(result)).toContain('OMC_ALLOW_ROOT_SEARCH=1');
  });

  it('denies a Glob that starts at the filesystem root or at the home directory', () => {
    expect(verdictOf(callTool('Glob', { pattern: '/**/*.ts' }))).toBe('deny');
    expect(verdictOf(callTool('Glob', { pattern: '~/**/*.ts' }))).toBe('deny');
    expect(verdictOf(callTool('Glob', { pattern: 'src/**/*.ts' }))).toBe('allow');
  });

  it('judges an absolute Glob pattern by the directory it starts from, not by its path field', () => {
    expect(verdictOf(callTool('Glob', { pattern: `${homeDir}/**/*.ts` }))).toBe('deny');
    expect(verdictOf(callTool('Glob', { pattern: `${dirname(homeDir)}/*/**` }))).toBe('deny');
    expect(verdictOf(callTool('Glob', { pattern: `${homeDir}/*/**/*.ts` }, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(callTool('Glob', { pattern: `${projectDir}/**/*.ts`, path: projectDir }, { cwd: homeDir }))).toBe('allow');
  });

  it('denies a Grep without path when the working directory is the home directory', () => {
    expect(verdictOf(callTool('Grep', { pattern: 'foo' }, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(callTool('Grep', { pattern: 'foo' }, { cwd: join(homeDir, 'projekty') }))).toBe('allow');
  });

  it('denies Bash searches of the filesystem root and of the home directory', () => {
    for (const command of [
      "find / -name '*.log'",
      'sudo rg foo ~',
      'grep -r foo $HOME',
      'ls -R "${HOME}"',
      'du -sh "$HOME/"',
      'echo ok && find / -name x',
      'echo $(find / -name x)',
      'timeout 5 nice -n 5 grep -r foo ~',
    ]) {
      expect(verdictOf(bash(command)), command).toBe('deny');
    }
  });

  it('names the home directory in the reason for a search of it', () => {
    expect(reasonOf(bash('sudo rg foo ~'))).toContain(`\`${homeDir}\``);
  });

  it('allows the searches that stay inside a directory below the root', () => {
    for (const command of [
      'find . -name x',
      'grep -r foo src',
      'grep foo /etc/hosts',
      'echo find /',
      'ls -R ~/projekty',
      'grep -r / .',
    ]) {
      expect(verdictOf(bash(command)), command).toBe('allow');
    }
    expect(verdictOf(callTool('Grep', { pattern: 'foo', path: 'src' }))).toBe('allow');
  });

  it('lets one Bash command through with the OMC_ALLOW_ROOT_SEARCH=1 prefix', () => {
    expect(verdictOf(bash('OMC_ALLOW_ROOT_SEARCH=1 find / -name x'))).toBe('allow');
    expect(verdictOf(bash('OMC_ALLOW_ROOT_SEARCH=1 find / -name x && find / -name y'))).toBe('deny');
  });

  it('judges a search after a cd or pushd, and in a wrapper that changes the directory', () => {
    for (const command of [
      'cd / && find . -name x',
      `cd ${homeDir} && rg foo`,
      'pushd / >/dev/null && ls -R',
      'env -C / find . -name x',
      'env --chdir=/ find . -name x',
      'sudo --chdir / find . -name x',
      'sudo -D / find . -name x',
      'sudo -D/ find . -name x',
    ]) {
      expect(verdictOf(bash(command)), command).toBe('deny');
    }
    for (const command of [`cd ${projectDir}/src && grep -r foo .`, 'cd src && find . -name x', 'env -C src find . -name x']) {
      expect(verdictOf(bash(command)), command).toBe('allow');
    }
  });

  it('does not carry a cd out of a subshell, a pipeline or a background list', () => {
    for (const command of ['(cd / && ls); rg foo', '(cd / && ls) && find . -name x', '(cd / ; ls) ; find . -name x', 'cd / | ls; find . -name x', 'cd / & find . -name x']) {
      expect(verdictOf(bash(command)), command).toBe('allow');
    }
    for (const command of ['cd / && (ls) && find . -name x', 'cd / ; (ls) ; find . -name x']) {
      expect(verdictOf(bash(command)), command).toBe('deny');
    }
  });

  it('follows popd, so a search after pushd and popd judges the directory the shell is in', () => {
    expect(verdictOf(bash('pushd / >/dev/null; popd >/dev/null; find . -name x'))).toBe('allow');
    expect(verdictOf(bash('pushd / && popd && find . -name x'))).toBe('allow');
    expect(verdictOf(bash('cd / && pushd /tmp >/dev/null && popd >/dev/null && find . -name x'))).toBe('deny');
  });

  it('judges a search inside a substitution by the directory the command runs in', () => {
    expect(verdictOf(bash('cd / && echo $(find . -name x)'))).toBe('deny');
    expect(verdictOf(bash('cd / && echo `find . -name x`'))).toBe('deny');
    expect(verdictOf(bash('cd src && echo $(find . -name x)'))).toBe('allow');
  });

  it('judges a bare cd by the home directory, and leaves a search after cd - or an unknown cd target allowed', () => {
    expect(verdictOf(bash('cd && rg foo'))).toBe('deny');
    // The directory is unknown here, so the guard does not judge the search; this is the kept default, pinned on purpose.
    expect(verdictOf(bash('cd - && rg foo'))).toBe('allow');
    expect(verdictOf(bash('cd "$TARGET" && find . -name x'))).toBe('allow');
    expect(verdictOf(bash('cd /does-not-exist && find . -name x'))).toBe('allow');
  });

  it('reads the recursive forms of grep and ls: -d recurse, --directories=recurse and ls --recursive', () => {
    for (const command of ['grep -d recurse foo /', 'grep --directories=recurse foo /', 'grep --directories recurse foo /', 'ls --recursive /']) {
      expect(verdictOf(bash(command)), command).toBe('deny');
    }
    expect(verdictOf(bash('grep -d recurse foo', { cwd: homeDir }))).toBe('deny');
    for (const command of ['grep -d skip foo /', 'grep -d skip foo src', 'ls --recursive src']) {
      expect(verdictOf(bash(command)), command).toBe('allow');
    }
  });

  it('consumes the values of pattern-search options before judging the search paths', () => {
    for (const command of [
      'rg -e / src',
      'rg --regexp=/ src',
      'rg -e / -g "*.ts" src',
      'rg -g / -e foo src',
      'rg -r / foo src',
      'grep -r -e / src',
      'grep -r --regexp / src',
      'grep -r -m 5 foo src',
    ]) {
      expect(verdictOf(bash(command)), command).toBe('allow');
    }
    for (const command of ['rg -e foo /', 'rg -g "*.ts" foo /', 'rg -e foo -g "*.ts" /', 'rg -r x foo /', 'grep -r -e foo /', 'grep -r --regexp=foo /']) {
      expect(verdictOf(bash(command)), command).toBe('deny');
    }
  });

  it('judges the roots that fd and fdfind read from --search-path and --base-directory', () => {
    for (const command of [
      'fd --search-path / foo',
      'fd --search-path=/ foo',
      'fdfind --search-path / foo',
      'fd --base-directory=/ foo',
      'fd --base-directory / foo',
    ]) {
      expect(verdictOf(bash(command)), command).toBe('deny');
    }
    for (const command of ['fd --search-path src foo', 'fd --base-directory=src foo']) {
      expect(verdictOf(bash(command)), command).toBe('allow');
    }
  });

  it('has no effect without the variable and with DISABLE_OMC=1', () => {
    const off = { OMC_ROOT_SEARCH_GUARD: undefined };
    expect(verdictOf(callTool('Grep', { pattern: 'foo', path: '/' }, { env: off }))).toBe('allow');
    expect(verdictOf(bash("find / -name '*.log'", { env: off }))).toBe('allow');
    expect(verdictOf(callTool('Glob', { pattern: '/**/*.ts' }, { env: off }))).toBe('allow');
    expect(verdictOf(bash("find / -name '*.log'", { env: { DISABLE_OMC: '1' } }))).toBe('allow');
  });
});
