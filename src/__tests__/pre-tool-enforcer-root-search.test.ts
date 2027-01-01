/**
 * Root search guard of scripts/pre-tool-enforcer.mjs (OMC_ROOT_SEARCH_GUARD=1).
 * Every hook run gets its own temporary home, state and log directories.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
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
  for (const dir of [
    join(tmp, 'home', 'projekty'), join(tmp, 'project', 'src'), join(tmp, 'outside', 'a', 'b', 'c'),
    join(tmp, 'state'), join(tmp, 'logs'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  // The guard compares real paths, so the expected roots are the resolved ones.
  homeDir = realpathSync(join(tmp, 'home'));
  projectDir = realpathSync(join(tmp, 'project'));
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  writeFileSync(join(homeDir, 'input.txt'), 'needle\n', 'utf8');
  writeFileSync(join(homeDir, 'empty.txt'), '', 'utf8');
  writeFileSync(join(homeDir, 'existing.txt'), 'old\n', 'utf8');
  writeFileSync(join(homeDir, 'projekty', 'regular'), 'x\n', 'utf8');
  symlinkSync(join(homeDir, 'projekty'), join(projectDir, 'alias'), 'dir');
  symlinkSync(join(projectDir, 'src'), join(homeDir, 'alias'), 'dir');
  symlinkSync(join(tmp, 'outside', 'a', 'b', 'c'), join(projectDir, 'deepalias'), 'dir');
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

  it('checks every literal brace-expansion search root', () => {
    expect(verdictOf(bash('rg needle {"$HOME",.}', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle {src,.}', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('find {"$HOME",.} -name needle', { cwd: projectDir }))).toBe('deny');
  });

  it('reads the operands of rg and grep past the values of their options', () => {
    expect(verdictOf(bash('rg -t py foo', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg foo -g "*.ts"', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('grep -r --include "*.c" foo', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg -t py foo src', { cwd: homeDir }))).toBe('allow');
  });

  it('reads ag and ack search roots past option values', () => {
    for (const command of [
      'ag needle /',
      'ag -G "*.ts" needle /',
      'ag --ignore node_modules needle /',
      'ack needle /',
      'ack --ignore-dir node_modules needle /',
      'ack --type-add foo:ext:ts needle /',
    ]) {
      expect(verdictOf(bash(command)), command).toBe('deny');
    }
    expect(verdictOf(bash('ag needle src'))).toBe('allow');
    expect(verdictOf(bash('ack needle src'))).toBe('allow');
    expect(verdictOf(bash('git log | ag needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('git log | ack needle', { cwd: homeDir }))).toBe('allow');
  });

  it('recognizes grep directory-action recursion options', () => {
    expect(verdictOf(bash('grep --directories=recurse needle /'))).toBe('deny');
    expect(verdictOf(bash('grep --directories recurse needle /'))).toBe('deny');
    expect(verdictOf(bash('grep -d recurse needle /'))).toBe('deny');
    expect(verdictOf(bash('grep -drecurse needle /'))).toBe('deny');
    expect(verdictOf(bash('grep --directories skip needle /'))).toBe('allow');
    expect(verdictOf(bash('grep -d recurse needle src'))).toBe('allow');
  });

  it('normalizes unambiguous GNU grep long-option prefixes', () => {
    expect(verdictOf(bash('grep --rec needle "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('grep --rec needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('grep --rec needle src', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('grep --dere needle "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('grep --dir=recurse needle "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('grep --dir=skip needle "$HOME"', { cwd: projectDir }))).toBe('allow');
  });

  it('normalizes accepted GNU ls recursive-option prefixes', () => {
    expect(verdictOf(bash('ls --rec "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('ls --rec src', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('ls --rec --wid 20 "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('ls -R --time mtime', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('ls -R --quoting-style literal', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('ls -R --time mtime src', { cwd: projectDir }))).toBe('allow');
  });

  it('normalizes valued GNU grep option prefixes before extracting roots', () => {
    expect(verdictOf(bash("grep -r --incl '*.txt' needle", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("grep -r --incl '*.txt' needle src", { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash("grep -r --incl='*.txt' needle", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("grep -r -e -- --incl '*.txt'", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("grep -r -e -- --incl '*.txt' src", { cwd: projectDir }))).toBe('allow');
  });

  it('judges a Glob by the directory its pattern reads when it has no path field', () => {
    expect(verdictOf(callTool('Glob', { pattern: `${projectDir}/**/*.ts` }, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(callTool('Glob', { pattern: 'projekty/x/**/*.ts' }, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(callTool('Glob', { pattern: '*.md' }, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(callTool('Glob', { pattern: '**/*.ts' }, { cwd: homeDir }))).toBe('deny');
  });

  it('does not read the working directory for a piped rg, ag or ack', () => {
    expect(verdictOf(bash('git log | rg foo', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg foo', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf needle | rg -e --files', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf needle | rg --replace --files needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf needle | rg --files', { cwd: homeDir }))).toBe('deny');
  });

  it('checks cwd when the pipe supplies patterns or --files lists files', () => {
    expect(verdictOf(bash("printf 'needle\\n' | rg -f -", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf 'needle\\n' | rg --file=-", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('ls | rg --files', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf x | rg -e needle', { cwd: homeDir }))).toBe('allow');
  });

  it('recognizes known stdin redirections before falling back to cwd', () => {
    expect(verdictOf(bash("rg needle <<< 'needle'", { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < input.txt', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < empty.txt', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < /dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle < /dev/zero', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("rg -f - <<< 'needle'", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg --files < input.txt', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle > out.txt', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle 3< input.txt', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf x | rg needle < /dev/null", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf x | rg needle < input.txt", { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < input.txt 0<&-', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf x | rg needle 0<&-', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle 0<&- < input.txt', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < input.txt 0<&0', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf x | rg needle 0<&0', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < input.txt 0>&-', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf needle | rg needle 0>/dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf needle | rg needle 0>>out.txt', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf needle | rg needle >/dev/null', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle 0>/dev/null < input.txt', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < /dev/stdin', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle < /proc/self/fd/0', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf needle | rg needle < /dev/stdin', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('exec < input.txt; rg needle < /proc/self/fd/0', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf pipeonly | rg needle < /dev/null < /dev/stdin', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf needle | rg needle < input.txt < /dev/stdin', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < <(printf needle)', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg needle < <(find /)', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle < <(printf needle) < /dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle < /dev/null < <(printf needle)', { cwd: homeDir }))).toBe('allow');
  });

  it('resolves symlink components before applying .. in path operands', () => {
    expect(verdictOf(bash('rg needle alias/..', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('rg needle alias/../projekty', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('find alias/.. -name x', { cwd: projectDir }))).toBe('deny');
  });

  it('allows a search limited to a shallow depth', () => {
    expect(verdictOf(bash('find / -maxdepth 1 -name x'))).toBe('allow');
    expect(verdictOf(bash('tree -L 1 ~'))).toBe('allow');
    expect(verdictOf(bash('find / -maxdepth 9 -name x'))).toBe('deny');
  });

  it('uses the effective (last) depth limit when options repeat', () => {
    expect(verdictOf(bash('rg --max-depth 1 --max-depth 9 needle /'))).toBe('deny');
    expect(verdictOf(bash('rg --max-depth 9 --max-depth 1 needle /'))).toBe('allow');
    expect(verdictOf(bash('rg --max-depth 1 --maxdepth 9 needle "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('rg --maxdepth 1 needle "$HOME"', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('rg --maxdepth=1 needle "$HOME"', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('find / -maxdepth 1 -maxdepth 9 -name x'))).toBe('deny');
    expect(verdictOf(bash('find / -maxdepth 9 -maxdepth 1 -name x'))).toBe('allow');
  });

  it('clears a prior shallow depth bound when a later depth is unresolved', () => {
    expect(verdictOf(bash('LIMIT=9; rg --max-depth 1 --max-depth "$LIMIT" needle "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('LIMIT=9; rg -d 1 -d "$LIMIT" needle "$HOME"', { cwd: projectDir }))).toBe('deny');
  });

  it('does not read option values as depth limits', () => {
    expect(verdictOf(bash("rg -e '--max-depth=1' /"))).toBe('deny');
    expect(verdictOf(bash("rg --regexp '--max-depth=1' /"))).toBe('deny');
    expect(verdictOf(bash("rg -e '-d' /"))).toBe('deny');
  });

  it('detects pattern flags only after consuming other option values', () => {
    expect(verdictOf(bash('rg --replace -foo needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg --replace -foo needle /'))).toBe('deny');
    expect(verdictOf(bash('rg --replace -foo needle src'))).toBe('allow');
  });

  it('recognizes -- only when it is not consumed as an option value', () => {
    expect(verdictOf(bash('rg --replace -- -e needle /'))).toBe('deny');
    expect(verdictOf(bash('rg --replace -- needle /'))).toBe('deny');
    expect(verdictOf(bash('rg --replace -- -e needle src'))).toBe('allow');
  });

  it("does not treat du's display depth as a traversal limit", () => {
    expect(verdictOf(bash('du -d 1 /'))).toBe('deny');
    expect(verdictOf(bash('du --max-depth=0 ~'))).toBe('deny');
    expect(verdictOf(bash('du -d 2 ~'))).toBe('deny');
    expect(verdictOf(bash('du -d 1 src'))).toBe('allow');
  });

  it('reads the search roots and base directory of fd and fdfind', () => {
    for (const name of ['fd', 'fdfind']) {
      expect(verdictOf(bash(`${name} --search-path / needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --search-path=/ needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --search-path / --search-path src needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --base-directory / needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} -C / needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --base-directory ${homeDir} needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --base-directory / needle etc`)), name).toBe('allow');
      expect(verdictOf(bash(`${name} --base-directory ${homeDir} --search-path projekty needle`)), name).toBe('allow');
      expect(verdictOf(bash(`${name} --base-directory="$HOME" needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --search-path="$HOME" needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} -C"$HOME" needle`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} needle /`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} needle ~`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --base-directory ${homeDir} needle /`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --and needle needle`, { cwd: homeDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} --or needle needle`, { cwd: homeDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} needle src`)), name).toBe('allow');
    }
  });

  it('reads fd/fdfind depth limits including clustered overrides', () => {
    for (const name of ['fd', 'fdfind']) {
      expect(verdictOf(bash(`${name} -d 1 needle ~`)), name).toBe('allow');
      expect(verdictOf(bash(`${name} --max-depth 2 needle ~`)), name).toBe('allow');
      expect(verdictOf(bash(`${name} -d 9 needle ~`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} --max-depth=9 needle ~`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} -d 1 -Hd9 needle ~`)), name).toBe('deny');
      expect(verdictOf(bash(`${name} -d 9 -Hd1 needle ~`)), name).toBe('allow');
    }
  });

  it('excludes fd exec command arguments from search operands and depth options', () => {
    for (const name of ['fd', 'fdfind']) {
      expect(verdictOf(bash(`${name} -x printf '%s'`, { cwd: homeDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} --exec printf '%s'`, { cwd: homeDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} --exec-batch printf '%s'`, { cwd: homeDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} -x echo --max-depth=1`, { cwd: homeDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} needle src -x echo`, { cwd: homeDir })), name).toBe('allow');
    }
  });

  it('preserves fd execution spans when locating the option terminator', () => {
    expect(verdictOf(bash(`fdfind -d 1 -x echo -- ';' -d 9 needle "$HOME"`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`fdfind -d 1 -x echo -- ';' -d 9 needle src`, { cwd: projectDir }))).toBe('allow');
  });

  it('consumes fd batch-size values before deriving search roots', () => {
    expect(verdictOf(bash('fdfind --batch-size 1 needle -X echo', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('fdfind --batch-size 1 needle -X echo', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('fdfind --batch-size=1 needle -X echo', { cwd: homeDir }))).toBe('deny');
  });

  it('checks independently resolvable fd roots with an unresolved base', () => {
    expect(verdictOf(bash('BASE=.; fdfind --base-directory "$BASE" needle "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('BASE=.; fdfind --base-directory "$BASE" needle src', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('BASE=.; fdfind --base-directory "$BASE" --search-path="$HOME" needle', { cwd: projectDir }))).toBe('deny');
  });

  it('resolves relative inline fd roots against cwd and base-directory', () => {
    for (const name of ['fd', 'fdfind']) {
      expect(verdictOf(bash(`${name} --search-path=../home needle`, { cwd: projectDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} --search-path=src needle`, { cwd: projectDir })), name).toBe('allow');
      expect(verdictOf(bash(`${name} --base-directory=.. needle home`, { cwd: projectDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} --base-directory=.. needle project`, { cwd: projectDir })), name).toBe('allow');
      expect(verdictOf(bash(`${name} --base-directory=.. --search-path=home needle`, { cwd: projectDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} --base-directory=.. --search-path=project needle`, { cwd: projectDir })), name).toBe('allow');
    }
  });

  it('consumes fd exact-depth and date alias option values', () => {
    for (const name of ['fd', 'fdfind']) {
      expect(verdictOf(bash(`${name} --exact-depth 6 needle`, { cwd: homeDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} --newer yesterday needle`, { cwd: homeDir })), name).toBe('deny');
      expect(verdictOf(bash(`${name} --older yesterday needle`, { cwd: homeDir })), name).toBe('deny');
    }
  });

  it('handles unresolved fd base-directory aliases without failing open', () => {
    expect(verdictOf(bash('fdfind --base-directory ~- needle src "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('fdfind --base-directory ~- needle src', { cwd: projectDir }))).toBe('deny');
  });

  it('verifies the original cd pathname before normalizing components away', () => {
    expect(verdictOf(bash('cd "$HOME/projekty/missing/.."; find -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd "$HOME/projekty/../projekty"; find -name needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('cd deepalias/../../project/..; find . -name needle', { cwd: projectDir }))).toBe('deny');
  });

  it('preserves the incoming cwd for unresolved cd globs', () => {
    expect(verdictOf(bash('cd "$HOME/projekty"/missing*; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd "$HOME/projekty"/missing*; find . -name needle', { cwd: projectDir }))).toBe('allow');
  });

  it('accounts for descriptor-duplication failures before changing cwd', () => {
    expect(verdictOf(bash('exec 9<&-; cd "$HOME/projekty" <&9; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd "$HOME/projekty" 2>&1; find . -name needle', { cwd: homeDir }))).toBe('allow');
  });

  it('keeps cwd when a redirection prevents cd from executing', () => {
    expect(verdictOf(bash('cd "$HOME/projekty" < missing; find -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd "$HOME/projekty" < input.txt; find -name needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('cd "$HOME/projekty" > missing-dir/out; find -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd "$HOME/projekty" > out.txt; find -name needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('cd "$HOME/projekty" &>missing/out; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd "$HOME/projekty" &>>missing/out; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('LOGFILE=/dev/null; cd "$HOME" > "$LOGFILE"; find . -name needle', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('cd "$HOME" < .; find . -name needle', { cwd: projectDir }))).toBe('deny');
  });

  it('keeps hyphen-leading operands after the option terminator', () => {
    expect(verdictOf(bash('rg -- -x /'))).toBe('deny');
    expect(verdictOf(bash('grep -r -- -x /'))).toBe('deny');
    expect(verdictOf(bash('rg -- -x src'))).toBe('allow');
    expect(verdictOf(bash('grep -- -r /'))).toBe('allow');
  });

  it('follows a cd in the same command list to the directory the search runs in', () => {
    expect(verdictOf(bash('cd / && find . -name "*.log"'))).toBe('deny');
    expect(verdictOf(bash(`cd ${homeDir} && grep -r foo .`))).toBe('deny');
    expect(verdictOf(bash(`cd ${projectDir} && find . -name x`, { cwd: homeDir }))).toBe('allow');
  });

  it('checks command substitutions in the scope set by an enclosing cd', () => {
    expect(verdictOf(bash('cd / && echo "$(find . -name x)"'))).toBe('deny');
    expect(verdictOf(bash('cd / && echo $(find . -name x)'))).toBe('deny');
    expect(verdictOf(bash('cd / && cat <<EOF\n$(find .)\nEOF'))).toBe('deny');
    expect(verdictOf(bash(`cd ${projectDir} && echo "$(find . -name x)"`, { cwd: homeDir }))).toBe('allow');
  });

  it('does not leak a cd out of subshells or pipelines', () => {
    expect(verdictOf(bash(`(cd ${projectDir}); find . -name x`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('(cd / && find . -name x)', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`cd ${projectDir} | cat; find . -name x`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`cd ${projectDir} && find . -name x`, { cwd: homeDir }))).toBe('allow');
  });

  it('tracks cd inside a piped subshell without leaking it to the parent', () => {
    expect(verdictOf(bash('printf x | (cd /; find . -name x)', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`printf x | (cd ${projectDir}; find . -name x)`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`printf x | (cd ${projectDir}; find . -name x); find . -name x`, { cwd: homeDir }))).toBe('deny');
  });

  it('keeps the incoming cwd possible when a conditional can skip a cd', () => {
    expect(verdictOf(bash(`if false; then cd ${projectDir}; fi; find . -name x`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`false && cd ${projectDir}; find . -name x`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`true && cd /; find . -name x`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`cd ${projectDir} && find . -name x`, { cwd: homeDir }))).toBe('allow');
  });

  it('keeps the incoming cwd when a literal cd target is not an existing directory', () => {
    expect(verdictOf(bash('cd missing; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd missing; find . -name needle', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash(`cd ${join(homeDir, 'input.txt')}; find . -name needle`, { cwd: projectDir }))).toBe('allow');
  });

  it('skips inline assignments before recognizing cd', () => {
    expect(verdictOf(bash('CDPATH= cd /; find . -name needle', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`FOO=1 cd ${projectDir}; find . -name needle`, { cwd: homeDir }))).toBe('allow');
  });

  it('unwraps executing command/builtin forms before tracking cd', () => {
    expect(verdictOf(bash('command cd "$HOME"; find . -name needle', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('builtin cd "$HOME"; find . -name needle', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('command -v cd; find . -name needle', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash(`builtin -v cd ${projectDir}; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`command --physical cd ${projectDir}; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('tracks cd - and ~- after a successful directory change', () => {
    expect(verdictOf(bash(`cd ${projectDir}; find ~- -name x`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`cd ${projectDir}; cd -; find . -name x`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`cd ${projectDir}; cd -; find ~- -name x`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`cd ${projectDir}; cd ${homeDir}; find ~- -name x`, { cwd: homeDir }))).toBe('allow');
  });

  it('models logical cd resolution and physical cd -P', () => {
    expect(verdictOf(bash('cd alias/..; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd -L alias/..; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd -P alias/..; find . -name needle', { cwd: homeDir }))).toBe('allow');
  });

  it('carries the shell physical option into cd resolution', () => {
    expect(verdictOf(bash('set -P; cd alias/..; find . -name needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('set -o physical; cd alias/..; find . -name needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('set -P; set +P; cd alias/..; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('set -o physical; set +o physical; cd alias/..; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('set -P; cd -L alias/..; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('(set -P); cd alias/..; find . -name needle', { cwd: homeDir }))).toBe('deny');
  });

  it('rejects invalid cd options and keeps the incoming cwd', () => {
    expect(verdictOf(bash(`cd --physical ${projectDir}; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`cd --logical ${projectDir}; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`cd -Q ${projectDir}; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('does not leak a cd out of asynchronous lists', () => {
    expect(verdictOf(bash(`cd ${projectDir} && true & wait; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`cd ${projectDir} & find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('tracks and isolates cwd inside braced pipeline stages', () => {
    expect(verdictOf(bash(`printf x | { cd ${homeDir}; find . -name needle; }`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`printf x | { cd ${projectDir}; find . -name needle; }`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`{ cd ${projectDir}; } | cat; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`{ cd ${projectDir}; }; find . -name needle`, { cwd: homeDir }))).toBe('allow');
  });

  it('persists stdin changes from redirection-only exec commands', () => {
    expect(verdictOf(bash("printf needle | bash -c 'exec < /dev/null; rg needle'", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf needle | bash -c 'exec < input.txt; rg needle'", { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`printf needle | bash -c 'exec < /dev/null; bash -c "rg needle"'`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf needle | { exec < /dev/null; rg needle; }', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; rg needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('exec < input.txt; (rg needle) < /dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; (rg needle) < input.txt', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('false && exec < input.txt; rg needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('f() { exec < input.txt; }; rg needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; if true; then exec < /dev/null; rg needle; fi', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; while true; do exec < /dev/null; rg needle; done', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; if true; then exec < input.txt; rg needle; fi', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('exec < input.txt; if true; then exec < /dev/null; fi; rg needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; if true; then :; fi < /dev/null; rg needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('exec < input.txt; if true; then { exec < /dev/null; }; rg needle; fi', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; if true; then { exec < input.txt; }; rg needle; fi', { cwd: homeDir }))).toBe('allow');
  });

  it('preserves stdin when a redirection-only exec fails', () => {
    expect(verdictOf(bash('exec < missing; rg needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf needle | bash -c 'exec < missing; rg needle'", { cwd: homeDir }))).toBe('allow');
  });

  it('includes read/write opens in redirection failure checks', () => {
    expect(verdictOf(bash('exec <> missing/input; rg needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec <> out.txt; rg needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('cd "$HOME/projekty" <> missing/input; find -name needle', { cwd: homeDir }))).toBe('deny');
  });

  it('recognizes command-prefixed redirection-only exec calls', () => {
    expect(verdictOf(bash("printf needle | bash -c 'command exec < /dev/null; rg needle'", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf needle | bash -c 'command -p exec < /dev/null; rg needle'", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf needle | bash -c 'command -v exec; rg needle'", { cwd: homeDir }))).toBe('allow');
  });

  it('gives redirection substitutions the preceding stdin state', () => {
    expect(verdictOf(bash(`printf pipeonly | : < /dev/null > "$(rg UNIQUE_DEEP_MARKER >&2; printf out)"`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`printf needle | : > "$(rg needle)" < /dev/null`, { cwd: homeDir }))).toBe('allow');
  });

  it('parses exec options before deciding that it has a command', () => {
    expect(verdictOf(bash("printf needle | bash -c 'exec -c < /dev/null; rg needle'", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf needle | bash -c 'exec -l < /dev/null; rg needle'", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf needle | bash -c 'exec -c < input.txt; rg needle'", { cwd: homeDir }))).toBe('allow');
  });

  it('restores stdin changes made in background command lists', () => {
    expect(verdictOf(bash('exec < input.txt & wait; rg needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('{ exec < input.txt & wait; rg needle; }', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; exec < /dev/null & wait; rg needle', { cwd: homeDir }))).toBe('allow');
  });

  it('accounts for implicit background stdin before flushing a search', () => {
    expect(verdictOf(bash('exec < input.txt; rg needle & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; rg needle | cat & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; rg needle && : & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; rg needle || : & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; rg needle && printf { & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; rg needle && { :; } & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; if true; then rg needle; fi & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; for x in a; do rg needle; done & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; if true; then rg needle; fi; wait', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('exec < input.txt; (rg needle) & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; { rg needle; } & wait', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf needle | rg needle & wait', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('exec < input.txt; rg needle < input.txt & wait', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('exec < input.txt; : && : & wait; rg needle', { cwd: homeDir }))).toBe('allow');
  });

  it('preserves inherited stdin across grouped command separators', () => {
    expect(verdictOf(bash('printf needle | (true; rg needle)', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf needle | { true; rg needle; }', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf needle | (true; rg needle < /dev/null)', { cwd: homeDir }))).toBe('deny');
  });

  it('applies group redirections before inherited stdin analysis', () => {
    expect(verdictOf(bash('printf x | (rg needle) < /dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('printf x | { rg needle; } < /dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('(rg needle) < input.txt', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf x | (rg needle) < input.txt', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf x | { echo {; rg needle; } < /dev/null', { cwd: homeDir }))).toBe('deny');
  });

  it('skips group redirections when locating a trailing pipeline', () => {
    expect(verdictOf(bash('{ cd "$HOME/projekty"; } > /dev/null | cat; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('{ cd "$HOME"; } > /dev/null | cat; find . -name needle', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('{ cd "$HOME/projekty"; } > /dev/null; find . -name needle', { cwd: homeDir }))).toBe('allow');
  });

  it('restores outer stdin after a stdin-redirected brace group', () => {
    expect(verdictOf(bash('{ exec < input.txt; } < /dev/null; rg needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('{ exec < input.txt; } < input.txt; rg needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('{ exec < input.txt; }; rg needle', { cwd: homeDir }))).toBe('allow');
  });

  it('respects failed redirections on an entire brace group', () => {
    expect(verdictOf(bash('{ cd "$HOME/projekty"; } < missing; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('{ cd "$HOME/projekty"; } < input.txt; find . -name needle', { cwd: homeDir }))).toBe('allow');
  });

  it('analyzes brace group redirection expansions in the entry scope', () => {
    expect(verdictOf(bash('{ cd "$HOME/projekty"; } <<< "$(find . -name needle)"', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('{ cd "$HOME/projekty"; } <<EOF\n$(find . -name needle)\nEOF', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('{ cd "$HOME"; } <<< "$(find . -name needle)"', { cwd: projectDir }))).toBe('allow');
  });

  it('keeps conditionally entered brace groups conditional throughout', () => {
    expect(verdictOf(bash('false && { :; cd "$HOME/projekty"; }; find . -name needle', { cwd: homeDir }))).toBe('deny');
  });

  it('does not let function declaration bodies change cwd', () => {
    expect(verdictOf(bash(`f() { cd ${projectDir}; }; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`function f { cd ${projectDir}; }; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`f() { echo '{'; cd ${projectDir}; }; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`f() { echo '}'; cd ${projectDir}; }; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('applies env directory changes to the wrapped command only', () => {
    expect(verdictOf(bash('env -C / find . -name x'))).toBe('deny');
    expect(verdictOf(bash('env --chdir=/ find . -name x'))).toBe('deny');
    expect(verdictOf(bash('env --chdir="$HOME" find . -name x'))).toBe('deny');
    expect(verdictOf(bash(`env -C ${projectDir} find . -name x`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('env -C / true; find . -name x', { cwd: projectDir }))).toBe('allow');
  });

  it('keeps shell expansion separate from the env child cwd', () => {
    expect(verdictOf(bash(`env -C ${projectDir} find ~+ -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`env -C ${projectDir} find ~+ -name needle`, { cwd: projectDir }))).toBe('allow');
  });

  it('resolves multiple env directory options from the incoming cwd', () => {
    expect(verdictOf(bash('env -Csrc -C.. find . -name needle', { cwd: join(homeDir, 'projekty') }))).toBe('deny');
    expect(verdictOf(bash('env -Csrc -C.. find . -name needle', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('env -C.. -Cproject find . -name needle', { cwd: projectDir }))).toBe('allow');
  });

  it('parses env value-taking options inside short clusters', () => {
    expect(verdictOf(bash('env -iC "$HOME" find . -name needle', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`env -iC${projectDir} find . -name needle`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('env -iu FOO --ch "$HOME" find . -name needle', { cwd: projectDir }))).toBe('deny');
  });

  it('normalizes abbreviated env directory options and ignores unrelated options safely', () => {
    expect(verdictOf(bash(`env --ch "${homeDir}" find . -name needle`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`env --ch ${projectDir} find . -name needle`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`env --ch=${projectDir} find . -name needle`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`env -i --ch "${homeDir}" find . -name needle`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`env --ignore-environment --ch ${projectDir} find . -name needle`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`env --unset FOO --ch "${homeDir}" find . -name needle`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`env --unset FOO --ch ${projectDir} find . -name needle`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`env -u FOO find "${homeDir}" -name needle`, { cwd: projectDir }))).toBe('deny');
  });

  it('rebases the context for a shell launched by env', () => {
    expect(verdictOf(bash(`env -C ${homeDir} bash -c 'find ~+ -name needle'`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`env -C ${projectDir} bash -c 'find ~+ -name needle'`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`env -C ${projectDir} bash -c 'cd src; find . -name needle'`, { cwd: homeDir }))).toBe('allow');
  });

  it('forwards effective stdin into an explicitly launched shell', () => {
    expect(verdictOf(bash("printf needle | bash -c 'rg needle'", { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash("printf needle | bash -c 'true; rg needle'", { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash("printf needle | bash -c 'rg needle < /dev/null'", { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash("printf needle | bash -c 'find . -name needle'", { cwd: homeDir }))).toBe('deny');
  });

  it('passes inherited stdin into command substitutions', () => {
    expect(verdictOf(bash('printf needle | (echo "$(rg needle)")', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf needle | echo "$(rg needle)"', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf needle | (echo "$(rg needle)" < /dev/null)', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf needle | (echo "$(rg needle)") < /dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('echo "$(rg needle)"', { cwd: homeDir }))).toBe('deny');
  });

  it('gives output process substitutions pipe-backed stdin', () => {
    expect(verdictOf(bash('printf needle > >(rg needle); wait', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('printf needle > >(rg needle < /dev/null); wait', { cwd: homeDir }))).toBe('deny');
  });

  it('expands the outer script word before parsing a nested shell', () => {
    expect(verdictOf(bash(`bash -c "rg needle '$HOME'"`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`bash -c "rg needle '$HOME'/projekty"`, { cwd: projectDir }))).toBe('allow');
  });

  it('reads the command of a shell -c string, of a control word and of a loop body', () => {
    expect(verdictOf(bash("bash -c 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("sh -lc 'grep -r foo ~'"))).toBe('deny');
    expect(verdictOf(bash("bash -o pipefail -c 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("bash --rcfile /dev/null -c 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("bash -rcfile rc.sh -c 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("bash -init-file rc.sh -c 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("bash -c -e 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("bash -c -o pipefail 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash(`bash -euo pipefail -c 'find "$HOME" -name needle'`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash("bash -eo pipefail -c 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("bash -euo pipefail -c 'find . -name needle'", { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('if true; then find / -name x; fi'))).toBe('deny');
    expect(verdictOf(bash('for f in a b; do find / -name "$f"; done'))).toBe('deny');
    expect(verdictOf(bash("OMC_ALLOW_ROOT_SEARCH=1 bash -c 'find / -name x'"))).toBe('allow');
  });

  it('does not read a word after an expanded option as a script unless -c is given', () => {
    expect(verdictOf(bash("bash $X 'find /'"))).toBe('allow');
    expect(verdictOf(bash(`bash "$SCRIPT" 'find /'`))).toBe('allow');
    expect(verdictOf(bash(`bash "$SCRIPT" find`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash("bash $X -c 'find /'"))).toBe('deny');
    expect(verdictOf(bash('bash "$DIR/run.sh" "$ARG"'))).toBe('allow');
  });

  it('does not skip a double-quoted expansion after -c, which is the script', () => {
    expect(verdictOf(bash('bash -c "$CMD" find', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash("bash -c $FLAGS 'find /'"))).toBe('deny');
  });

  it('reads the -o value of bash, sh and dash wherever o stands in the cluster', () => {
    expect(verdictOf(bash("bash -oc pipefail 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("sh -oc pipefail 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("dash -oc errexit 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("bash -oe pipefail -c 'find / -name x'"))).toBe('deny');
    expect(verdictOf(bash("bash -oc pipefail 'find . -name needle'", { cwd: projectDir }))).toBe('allow');
  });

  it('takes --rcfile and --init-file as a value in every shell, and -rcfile as a value only in bash and sh before a short option', () => {
    expect(verdictOf(bash("zsh --rcfile /dev/null -c 'find /'"))).toBe('deny');
    expect(verdictOf(bash("dash --init-file rc.sh -c 'find /'"))).toBe('deny');
    expect(verdictOf(bash("ksh --rcfile rc.sh -c 'find /'"))).toBe('deny');
    expect(verdictOf(bash("bash -x -rcfile 'find /'"))).toBe('deny');
    expect(verdictOf(bash("zsh -rcfile 'find /'"))).toBe('deny');
    expect(verdictOf(bash("bash -rcfile rc.sh 'find /'"))).toBe('allow');
    expect(verdictOf(bash("sh -rcfile rc.sh 'find /'"))).toBe('allow');
  });

  it('does not unwrap command -v or -V as an executed search', () => {
    expect(verdictOf(bash('command -v rg', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('command -V rg', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('command -p rg needle /', { cwd: homeDir }))).toBe('deny');
  });

  it('recognizes short help and version flags as informational modes', () => {
    expect(verdictOf(bash('rg -h', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg -V', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('fd -h', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('fdfind -V', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('grep -V', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('rg -e -h', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg --regexp -h', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('rg -- -h', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('fd -x echo -h', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('ls -Rh "$HOME"', { cwd: projectDir }))).toBe('deny');
  });

  it('allows informational help and version modes before falling back to cwd', () => {
    for (const command of ['rg --help', 'rg --version', 'rg -i --help', 'find --help', 'find --version', 'find -L --help', 'fd --help', 'ls --help']) {
      expect(verdictOf(bash(command, { cwd: homeDir })), command).toBe('allow');
    }
    expect(verdictOf(bash('rg -e --help', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('find -name --help', { cwd: homeDir }))).toBe('deny');
  });

  it('consumes find debug options before collecting starting paths', () => {
    expect(verdictOf(bash('find -D search / -name x'))).toBe('deny');
    expect(verdictOf(bash('find -D search src -name x'))).toBe('allow');
  });

  it('keeps find expressions separate from starting paths after --', () => {
    expect(verdictOf(bash('find -- -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('find -- src -name needle', { cwd: homeDir }))).toBe('allow');
  });

  it('consumes time options before locating its command', () => {
    expect(verdictOf(bash('time -p find "$HOME" -name needle'))).toBe('deny');
    expect(verdictOf(bash('time -p find src -name needle'))).toBe('allow');
    expect(verdictOf(bash('time -p cd /; find . -name needle', { cwd: projectDir }))).toBe('deny');
  });

  it('excludes find predicate values from depth-limit detection', () => {
    expect(verdictOf(bash('find "$HOME" -name -maxdepth1', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('find "$HOME" -iname -maxdepth1', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('find "$HOME" -maxdepth 1 -nouser -maxdepth 9 -o -print', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('find "$HOME" -maxdepth 1 -nogroup -maxdepth 9 -o -print', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('find "$HOME" -maxdepth 1 -name -- -maxdepth 9 -o -print', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('find src -name -maxdepth1', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('find src -maxdepth 1 -nouser -maxdepth 9 -o -print', { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash('find src -maxdepth 1 -name -- -maxdepth 9 -o -print', { cwd: projectDir }))).toBe('allow');
  });

  it('excludes find execution-command arguments from depth-limit detection', () => {
    expect(verdictOf(bash(`find ${homeDir} -exec printf '%s' -maxdepth 1 {} +`))).toBe('deny');
    expect(verdictOf(bash(`find ${homeDir} -exec printf '%s' -maxdepth 1 {} \\;`))).toBe('deny');
    expect(verdictOf(bash(`find ${projectDir} -exec printf '%s' -maxdepth 1 {} +`))).toBe('allow');
    expect(verdictOf(bash(`find "$HOME" -exec printf x + -maxdepth 1 {} +`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`find src -exec printf x + -maxdepth 1 {} +`, { cwd: projectDir }))).toBe('allow');
  });

  it('reads recursive tree roots and ANSI-C quoted literal paths', () => {
    expect(verdictOf(bash('tree /'))).toBe('deny');
    expect(verdictOf(bash('tree ~'))).toBe('deny');
    expect(verdictOf(bash('tree -L 9 ~'))).toBe('deny');
    expect(verdictOf(bash('tree src'))).toBe('allow');
    expect(verdictOf(bash('tree -L 9 src'))).toBe('allow');
    expect(verdictOf(bash("find $'/' -name x"))).toBe('deny');
    expect(verdictOf(bash(`find $'${homeDir}' -name x`))).toBe('deny');
    expect(verdictOf(bash("find $'\\x2f' -name x"))).toBe('deny');
    expect(verdictOf(bash("find $'src' -name x"))).toBe('allow');
  });

  it('decodes ANSI-C words before classifying commands and options', () => {
    expect(verdictOf(bash(`grep $'-\\x72' needle "$HOME"`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`$'\\x72g' needle "$HOME"`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash(`$'\\x72g' needle src`, { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash("grep $'-\\x72' needle src", { cwd: projectDir }))).toBe('allow');
    expect(verdictOf(bash("grep $'\\x80r' needle src", { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash("echo $'\\x80'", { cwd: projectDir }))).toBe('allow');
  });

  it('handles the Bash tilde aliases for the working directory', () => {
    expect(verdictOf(bash('find ~+ -name x', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('find ~+/ -name x', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('find ~+ -name x', { cwd: join(homeDir, 'projekty') }))).toBe('allow');
    expect(verdictOf(bash('cd / && find ~+ -name x', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('find ~- -name x', { cwd: projectDir }))).toBe('deny');
  });

  it('judges Bash glob operands by the directory the shell expands them from', () => {
    expect(verdictOf(bash('grep -R foo ~/*', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('grep -R foo ~/projekty/*', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('grep -R foo /*', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('grep -R foo "$HOME"/*', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('grep -R foo *', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('grep -R foo "~/*"', { cwd: homeDir }))).toBe('allow');
  });

  it('visits command substitutions in unquoted here-document bodies', () => {
    expect(verdictOf(bash('cat <<EOF\n$(find / -name x)\nEOF'))).toBe('deny');
    expect(verdictOf(bash('cat <<EOF\n`grep -r foo ~`\nEOF'))).toBe('deny');
    expect(verdictOf(bash("cat <<'EOF'\n$(find / -name x)\nEOF"))).toBe('allow');
  });

  it('recognizes the long recursive option of ls', () => {
    expect(verdictOf(bash('ls --recursive /'))).toBe('deny');
    expect(verdictOf(bash('ls --recursive ~'))).toBe('deny');
    expect(verdictOf(bash('ls --recursive ~/projekty'))).toBe('allow');
  });

  it('counts only command-position braces in function bodies', () => {
    expect(verdictOf(bash('f() { echo {; cd "$HOME/projekty"; }; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('f() { echo {; cd "$HOME"; }; find . -name needle', { cwd: projectDir }))).toBe('allow');
  });

  it('applies trailing block stdin redirections before scanning the body', () => {
    expect(verdictOf(bash('exec < input.txt; if true; then rg UNIQUE_DEEP_MARKER; fi < /dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; for f in a; do rg UNIQUE_DEEP_MARKER; done < /dev/null', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('exec < input.txt; if true; then rg needle; fi', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('if true; then rg needle; fi < input.txt', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('if true; then rg needle; fi < /dev/null', { cwd: homeDir }))).toBe('deny');
  });

  it('carries shell options into launched shells and substitutions', () => {
    expect(verdictOf(bash(`bash -C -c 'cd "$HOME/projekty" >existing.txt; find . -name needle'`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`bash -c 'cd "$HOME/projekty" >existing.txt; find . -name needle'`, { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash(`set -C; echo "$(cd "$HOME/projekty" >existing.txt; find . -name needle)"`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`set -P; echo "$(cd alias/..; find . -name needle)"`, { cwd: homeDir }))).toBe('allow');
  });

  it('changes cwd only for the exact cd builtin', () => {
    expect(verdictOf(bash(`CD "$HOME/projekty"; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`./cd "$HOME/projekty"; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('keeps case pattern parentheses inside a subshell', () => {
    expect(verdictOf(bash(`(cd "$HOME"; case x in x) find . -name needle;; esac)`, { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('case x in x) cd "$HOME";; esac; find . -name needle', { cwd: projectDir }))).toBe('deny');
  });

  it('applies shell option setters behind command and builtin prefixes', () => {
    expect(verdictOf(bash(`command set -C; cd "$HOME/projekty" >existing.txt; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`builtin set -C; cd "$HOME/projekty" >existing.txt; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('retains both option values after an uncertain setter redirection', () => {
    expect(verdictOf(bash(`exec 9<input.txt; set -C <&9; cd "$HOME/projekty" >existing.txt; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('rejects a physical cd through a regular file component', () => {
    expect(verdictOf(bash(`cd -P "$HOME/projekty/regular/.."; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('models conditional setters as two possible option states', () => {
    expect(verdictOf(bash(`true && set -C; cd "$HOME/projekty" >existing.txt; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`set -P; true && set +P; cd alias/..; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`true && set -P; cd alias/..; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('stops set option parsing at the positional terminator', () => {
    expect(verdictOf(bash(`set -C; set - +C; cd "$HOME/projekty" >existing.txt; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`set -C; set positional +C; cd "$HOME/projekty" >existing.txt; find . -name needle`, { cwd: homeDir }))).toBe('deny');
  });

  it('resolves exact grep option names before abbreviations', () => {
    expect(verdictOf(bash('grep --exclude --directories --recursive UNIQUE_DEEP_MARKER "$HOME"', { cwd: projectDir }))).toBe('deny');
    expect(verdictOf(bash('grep --exclude --directories --recursive UNIQUE_DEEP_MARKER src', { cwd: projectDir }))).toBe('allow');
  });

  it('keeps shell options when a set redirection fails', () => {
    expect(verdictOf(bash(`set -C; set +C <missing; cd "$HOME/projekty" >existing.txt; find . -name needle`, { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash(`set -C; set +C < existing.txt; cd "$HOME/projekty" >existing.txt; find . -name needle`, { cwd: homeDir }))).toBe('allow');
  });

  it('does not treat a device output as a noclobber failure', () => {
    expect(verdictOf(bash(`set -C; cd "$HOME/projekty" >/dev/null; find . -name needle`, { cwd: homeDir }))).toBe('allow');
  });

  it('accounts for noclobber when accepting output redirections before cd', () => {
    expect(verdictOf(bash('set -C; cd "$HOME/projekty" > existing.txt; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('set -o noclobber; cd "$HOME/projekty" > existing.txt; find . -name needle', { cwd: homeDir }))).toBe('deny');
    expect(verdictOf(bash('cd "$HOME/projekty" > existing.txt; find . -name needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('set -C; cd "$HOME/projekty" >| existing.txt; find . -name needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('set -C; cd "$HOME/projekty" >> existing.txt; find . -name needle', { cwd: homeDir }))).toBe('allow');
    expect(verdictOf(bash('set -C; set +C; cd "$HOME/projekty" > existing.txt; find . -name needle', { cwd: homeDir }))).toBe('allow');
  });

  it('has no effect without the variable and with DISABLE_OMC=1', () => {
    const off = { OMC_ROOT_SEARCH_GUARD: undefined };
    expect(verdictOf(callTool('Grep', { pattern: 'foo', path: '/' }, { env: off }))).toBe('allow');
    expect(verdictOf(bash("find / -name '*.log'", { env: off }))).toBe('allow');
    expect(verdictOf(callTool('Glob', { pattern: '/**/*.ts' }, { env: off }))).toBe('allow');
    expect(verdictOf(bash("find / -name '*.log'", { env: { DISABLE_OMC: '1' } }))).toBe('allow');
  });
});

describe('root search guard for Monitor commands (pre-tool-enforcer.mjs)', () => {
  const monitor = (command: string, options: CallOptions = {}) => callTool('Monitor', { command }, options);

  it('denies a Monitor command that searches the filesystem root or the home directory', () => {
    for (const command of ["find / -name '*.log'", 'sudo rg foo ~', 'grep -r foo $HOME', 'echo ok && find / -name x']) {
      expect(verdictOf(monitor(command)), command).toBe('deny');
    }
    expect(reasonOf(monitor("find / -name '*.log'"))).toContain('OMC_ALLOW_ROOT_SEARCH=1');
  });

  it('lets a Monitor command through when it is shallow or searches nothing at the root', () => {
    for (const command of ['find / -maxdepth 1 -name x', 'tail -f build.log', 'ls -la', 'echo find /']) {
      expect(verdictOf(monitor(command)), command).toBe('allow');
    }
  });

  it('gives no decision for a Monitor without a command', () => {
    expect(verdictOf(callTool('Monitor', { description: 'watch the build' }))).toBe('allow');
  });

  it('has no effect on a Monitor command without the variable', () => {
    expect(verdictOf(monitor("find / -name '*.log'", { env: { OMC_ROOT_SEARCH_GUARD: undefined } }))).toBe('allow');
  });
});
