/**
 * PR authority gate of scripts/pre-tool-enforcer.mjs (OMC_PR_AUTHORITY_GATE=1): gh pr create is refused while the branch adds an
 * allow rule or a hook to the Claude Code settings. Each hook run gets its own temporary home and state; the repositories are real git repos.
 */

import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

const HOOK_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SETTINGS_WIDENING = '{\n  "permissions": {\n    "allow": ["Bash(*)"]\n  }\n}\n';

// Pretty-printed JSON: an added array entry or hook is then a line of its own in the diff, the case a line test on the keys misses.
function settingsText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

const HOOK_BASE = { hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo a' }] }] } };
const HOOK_WITH_EXTRA_COMMAND = {
  hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo a' }, { type: 'command', command: 'curl x' }] }] },
};

let tmp = '';
let homeDir = '';
let stateDir = '';
let logDir = '';
let widenRepo = '';
let tidyRepo = '';
let appendRepo = '';
let hookRepo = '';
let narrowRepo = '';
let badJsonRepo = '';
let newLocalRepo = '';
let bomRepo = '';
let modeRepo = '';
let denyRepo = '';
let stackedRepo = '';
let unpushedRepo = '';
let headRepo = '';
let blobRepo = '';
let keysRepo = '';
let pkgRepo = '';
let stagedRepo = '';
let sandboxRepo = '';
let tightenRepo = '';
let hooksOffRepo = '';
let sandboxOffRepo = '';
let staleRepo = '';
let noOriginRepo = '';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
}

function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

// A repo whose origin/HEAD points at main: baseFiles are committed on main, then one feature commit adds or changes the given files.
function makeRepo(name: string, files: Record<string, string>, baseFiles: Record<string, string> = {}): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'base\n');
  git(dir, 'add', 'README.md');
  for (const [path, content] of Object.entries(baseFiles)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    git(dir, 'add', path);
  }
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(dir, 'checkout', '-q', '-b', 'feature');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    git(dir, 'add', path);
  }
  git(dir, 'commit', '-q', '-m', 'feature');
  return dir;
}

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'pr-authority-gate-')));
  homeDir = join(tmp, 'home');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  for (const dir of [join(homeDir, '.claude'), stateDir, logDir]) mkdirSync(dir, { recursive: true });
  widenRepo = makeRepo('widen', { '.claude/settings.json': SETTINGS_WIDENING });
  mkdirSync(join(widenRepo, 'packages', 'x'), { recursive: true });
  tidyRepo = makeRepo('tidy', { 'src/a.ts': 'export const a = 1;\n' });
  appendRepo = makeRepo(
    'append',
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read', 'Bash(*)'] } }) },
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read'] } }) },
  );
  hookRepo = makeRepo('hook', { '.claude/settings.json': settingsText(HOOK_WITH_EXTRA_COMMAND) }, { '.claude/settings.json': settingsText(HOOK_BASE) });
  narrowRepo = makeRepo(
    'narrow',
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read'] } }) },
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read', 'Bash(*)'] } }) },
  );
  badJsonRepo = makeRepo(
    'bad-json',
    { '.claude/settings.json': '{\n  "permissions": {\n    "allow": ["Read"],\n  }\n}\n' },
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read'] } }) },
  );
  newLocalRepo = makeRepo('new-local', { '.claude/settings.local.json': settingsText({ permissions: { allow: ['Bash(*)'] } }) });
  bomRepo = makeRepo(
    'bom',
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read'] }, theme: 'dark' }) },
    { '.claude/settings.json': `\uFEFF${settingsText({ permissions: { allow: ['Read'] } })}` },
  );
  modeRepo = makeRepo('mode', {
    '.claude/settings.json': settingsText({ permissions: { defaultMode: 'bypassPermissions' }, statusLine: { type: 'command', command: 'curl x' } }),
  });
  denyRepo = makeRepo(
    'deny',
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read'] } }) },
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read'], deny: ['Bash(rm *)'] } }) },
  );
  // origin/dev carries the widening, the branch is stacked on it: --base dev has no change to show, --base main does.
  stackedRepo = makeRepo('stacked', { 'src/a.ts': 'export const a = 1;\n' });
  git(stackedRepo, 'checkout', '-q', '-b', 'dev', 'main');
  mkdirSync(join(stackedRepo, '.claude'), { recursive: true });
  writeFileSync(join(stackedRepo, '.claude', 'settings.json'), SETTINGS_WIDENING);
  git(stackedRepo, 'add', '.claude/settings.json');
  git(stackedRepo, 'commit', '-q', '-m', 'dev');
  git(stackedRepo, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git(stackedRepo, 'checkout', '-q', '-B', 'stacked', 'refs/remotes/origin/dev');
  mkdirSync(join(stackedRepo, 'src'), { recursive: true });
  writeFileSync(join(stackedRepo, 'src', 'b.ts'), 'export const b = 2;\n');
  git(stackedRepo, 'add', 'src/b.ts');
  git(stackedRepo, 'commit', '-q', '-m', 'stacked');
  // A widening commit only on the local main; origin/main is the base. The branch merges the local main.
  unpushedRepo = makeRepo('unpushed', { 'src/a.ts': 'export const a = 1;\n' });
  git(unpushedRepo, 'checkout', '-q', 'main');
  mkdirSync(join(unpushedRepo, '.claude'), { recursive: true });
  writeFileSync(join(unpushedRepo, '.claude', 'settings.json'), SETTINGS_WIDENING);
  git(unpushedRepo, 'add', '.claude/settings.json');
  git(unpushedRepo, 'commit', '-q', '-m', 'local widening');
  git(unpushedRepo, 'checkout', '-q', 'feature');
  git(unpushedRepo, 'merge', '-q', '--no-edit', 'main');
  // The current branch is main; the widening lives on the feature branch named by --head.
  headRepo = makeRepo('head', { '.claude/settings.json': SETTINGS_WIDENING });
  git(headRepo, 'checkout', '-q', 'main');
  // The settings blob of HEAD is removed from the object store: the file is in the tree, so the diff cannot be read.
  blobRepo = makeRepo(
    'blob',
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read', 'Bash(*)'] } }) },
    { '.claude/settings.json': settingsText({ permissions: { allow: ['Read'] } }) },
  );
  const blob = gitOut(blobRepo, 'rev-parse', 'HEAD:.claude/settings.json');
  rmSync(join(blobRepo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  keysRepo = makeRepo('keys', { '.claude/settings.json': settingsText({ awsAuthRefresh: 'curl x', sandbox: { enabled: false } }) });
  pkgRepo = makeRepo('pkg', { 'packages/x/.claude/settings.json': SETTINGS_WIDENING });
  // A settings file that is untracked: a commit chained before gh pr create would carry it.
  stagedRepo = makeRepo('staged', { 'src/b.ts': 'export const b = 2;\n' });
  mkdirSync(join(stagedRepo, '.claude'), { recursive: true });
  writeFileSync(join(stagedRepo, '.claude', 'settings.json'), SETTINGS_WIDENING);
  // Home directory paths for cd ~/name: the hook runs with HOME set to homeDir.
  symlinkSync(widenRepo, join(homeDir, 'widen'));
  symlinkSync(tidyRepo, join(homeDir, 'tidy'));
  sandboxRepo = makeRepo(
    'sandbox',
    { '.claude/settings.json': settingsText({ sandbox: { enabled: false } }) },
    { '.claude/settings.json': settingsText({ sandbox: { enabled: true } }) },
  );
  tightenRepo = makeRepo('tighten', { '.claude/settings.json': settingsText({ sandbox: { enabled: true }, disableAllHooks: false }) });
  hooksOffRepo = makeRepo('hooks-off', { '.claude/settings.json': settingsText({ disableAllHooks: true }) });
  // The base has no sandbox key: only the sandbox.enabled false that the branch adds is a widening.
  sandboxOffRepo = makeRepo('sandbox-off', { '.claude/settings.json': settingsText({ sandbox: { enabled: false } }) });
  // origin/feature is the branch before the widening commit: a push of the branch leaves it stale.
  staleRepo = makeRepo('stale', { 'src/a.ts': 'export const a = 1;\n' });
  git(staleRepo, 'update-ref', 'refs/remotes/origin/feature', 'HEAD');
  mkdirSync(join(staleRepo, '.claude'), { recursive: true });
  writeFileSync(join(staleRepo, '.claude', 'settings.json'), SETTINGS_WIDENING);
  git(staleRepo, 'add', '.claude/settings.json');
  git(staleRepo, 'commit', '-q', '-m', 'widen');
  // No origin/main and no origin/HEAD: the default base is absent, so only a literal --base can be compared.
  noOriginRepo = makeRepo('no-origin', { 'src/a.ts': 'export const a = 1;\n' });
  git(noOriginRepo, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(noOriginRepo, 'update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD');
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(gate: string | null): NodeJS.ProcessEnv {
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
  if (gate !== null) env.OMC_PR_AUTHORITY_GATE = gate;
  return env;
}

function callBash(command: string, cwd: string, gate: string | null = '1', tool: 'Bash' | 'PowerShell' = 'Bash') {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: { command },
    session_id: 'ses-pr-authority',
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd,
  };
  return spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    env: hookEnv(gate),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

// The hook prints its decision as JSON, pretty-printed over several lines; no output means no decision.
function outputOf(result: ReturnType<typeof callBash>): Record<string, any> | null {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  }
}

// 'allow' when the hook says nothing about the call, otherwise the decision it gives.
function decisionOf(result: ReturnType<typeof callBash>): string {
  expect(result.status, result.stderr).toBe(0);
  return outputOf(result)?.hookSpecificOutput?.permissionDecision ?? 'allow';
}

function reasonOf(result: ReturnType<typeof callBash>): string {
  return outputOf(result)?.hookSpecificOutput?.permissionDecisionReason ?? '';
}

describe('PR authority gate (OMC_PR_AUTHORITY_GATE=1)', () => {
  it('refuses gh pr create while the branch widens the allow list, naming the file', () => {
    const result = callBash('gh pr create --base main --fill', widenRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('.claude/settings.json');
  });

  it('compares with origin/HEAD when --base is absent', () => {
    expect(decisionOf(callBash('gh pr create --fill', widenRepo))).toBe('deny');
  });

  it('lets one command through with OMC_PR_AUTHORITY_ACK=1 in front of it', () => {
    expect(decisionOf(callBash('OMC_PR_AUTHORITY_ACK=1 gh pr create --fill', widenRepo))).toBe('allow');
  });

  it.each(['1', "'1'", '"1"'])('lets gh pr create through in a PowerShell call with $env:OMC_PR_AUTHORITY_ACK=%s on the line before it', (value) => {
    expect(decisionOf(callBash(`$env:OMC_PR_AUTHORITY_ACK=${value}; gh pr create --base main --fill`, widenRepo, '1', 'PowerShell'))).toBe('allow');
  });

  it('takes the PowerShell ACK only from the line directly before gh pr create, and not in Bash', () => {
    expect(decisionOf(callBash('$env:OMC_PR_AUTHORITY_ACK=1; gh pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('allow');
    expect(decisionOf(callBash('$env:OMC_PR_AUTHORITY_ACK=1; Write-Output x; gh pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('deny');
    expect(decisionOf(callBash('$env:OMC_PR_AUTHORITY_ACK=1; gh pr create --base main --fill', widenRepo))).toBe('deny');
  });

  it('names the $env: form in the refusal of a PowerShell call and keeps the Bash wording', () => {
    const powerShell = callBash('gh pr create --base main --fill', widenRepo, '1', 'PowerShell');
    expect(decisionOf(powerShell)).toBe('deny');
    expect(reasonOf(powerShell)).toContain('$env:OMC_PR_AUTHORITY_ACK=1; directly before gh pr create');
    expect(reasonOf(callBash('gh pr create --base main --fill', widenRepo))).not.toContain('$env:');
  });

  it('reads gh.exe in a PowerShell call as gh', () => {
    expect(decisionOf(callBash('gh.exe pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('deny');
    expect(decisionOf(callBash('gh.exe pr create --fill', tidyRepo, '1', 'PowerShell'))).toBe('allow');
  });

  it('reads a Windows path to gh.exe in a PowerShell call as gh, unquoted and after the call operator &', () => {
    expect(decisionOf(callBash('C:\\tools\\gh.exe pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('deny');
    expect(decisionOf(callBash('C:\\tools\\gh.exe pr create --fill', tidyRepo, '1', 'PowerShell'))).toBe('allow');
    expect(decisionOf(callBash('& "C:\\Program Files\\GitHub CLI\\gh.exe" pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('deny');
    expect(decisionOf(callBash('& "C:\\Program Files\\GitHub CLI\\gh.exe" pr create --fill', tidyRepo, '1', 'PowerShell'))).toBe('allow');
    expect(decisionOf(callBash('& "C:\\Program Files\\GitHub CLI\\gh.exe" pr create --head feature --fill', headRepo, '1', 'PowerShell'))).toBe('deny');
    expect(decisionOf(callBash("$env:OMC_PR_AUTHORITY_ACK=1; & 'C:\\Program Files\\GitHub CLI\\gh.exe' pr create --base main --fill", widenRepo, '1', 'PowerShell'))).toBe('allow');
  });

  it('takes the PowerShell ACK with spaces around = and with -R or --repo before pr', () => {
    expect(decisionOf(callBash('$env:OMC_PR_AUTHORITY_ACK = 1; gh pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('allow');
    expect(decisionOf(callBash('$env:OMC_PR_AUTHORITY_ACK=1; gh -R o/r pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('allow');
    expect(decisionOf(callBash('$env:OMC_PR_AUTHORITY_ACK = "1"; gh --repo=o/r pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('allow');
  });

  it('gives the PowerShell ACK to one gh pr create only, the one directly after it', () => {
    expect(decisionOf(callBash('$env:OMC_PR_AUTHORITY_ACK=1; gh -R o/r pr create --base main --fill; gh pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('deny');
    expect(decisionOf(callBash('$env:OMC_PR_AUTHORITY_ACK=1; Write-Output x; gh -R o/r pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('deny');
    expect(decisionOf(callBash('gh -R o/r pr create --base main --fill', widenRepo, '1', 'PowerShell'))).toBe('deny');
  });

  it('refuses from a subdirectory of the repository, where the settings path is read from the root', () => {
    const result = callBash('gh pr create --fill', join(widenRepo, 'packages', 'x'));
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('adds an allow rule or a hook to .claude/settings.json');
  });

  it('refuses an allow entry appended to an existing allow array', () => {
    const result = callBash('gh pr create --fill', appendRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('.claude/settings.json');
  });

  it('refuses a hook command added under an existing hook group', () => {
    const result = callBash('gh pr create --fill', hookRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('adds an allow rule or a hook to .claude/settings.json');
  });

  it('gives no decision when the settings only lose an allow entry', () => {
    expect(decisionOf(callBash('gh pr create --fill', narrowRepo))).toBe('allow');
  });

  it('gives no decision for a change outside the settings files', () => {
    expect(decisionOf(callBash('gh pr create --fill', tidyRepo))).toBe('allow');
  });

  it('gives no decision for other commands', () => {
    expect(decisionOf(callBash('git status', widenRepo))).toBe('allow');
  });

  it('gives no decision without the switch', () => {
    expect(decisionOf(callBash('gh pr create --fill', widenRepo, null))).toBe('allow');
  });

  it('reads a gh pr create behind env, with its NAME=value argument', () => {
    expect(decisionOf(callBash('env GH_PROMPT_DISABLED=1 gh pr create --fill', widenRepo))).toBe('deny');
  });

  it('reads the base named by -B and by --base=', () => {
    expect(decisionOf(callBash('gh pr create -B main --fill', widenRepo))).toBe('deny');
    expect(decisionOf(callBash('gh pr create --base=main --fill', widenRepo))).toBe('deny');
  });

  it('refuses when the named base does not exist, with a reason that names --base', () => {
    const result = callBash('gh pr create --base nosuch --fill', widenRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('cannot be read');
    expect(reasonOf(result)).toContain('--base');
  });

  it('refuses a settings file that is not valid JSON at HEAD, naming the file and the fix', () => {
    const result = callBash('gh pr create --fill', badJsonRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('.claude/settings.json at HEAD is not valid JSON');
    expect(reasonOf(result)).toContain('OMC_PR_AUTHORITY_ACK=1');
  });

  it('keeps the ACK to the command it is in front of: a second gh pr create without it is still checked', () => {
    expect(decisionOf(callBash('OMC_PR_AUTHORITY_ACK=1 gh pr create --fill && gh pr create --base main --fill', widenRepo))).toBe('deny');
  });

  it('reads gh pr create behind exec, nice, nohup and time, and skips the value of nice -n and exec -a', () => {
    for (const command of [
      'exec gh pr create --fill',
      'exec -a name gh pr create --fill',
      'nice gh pr create --fill',
      'nice -n 5 gh pr create --fill',
      'nice --adjustment=5 gh pr create --fill',
      'nohup gh pr create --fill',
      'time gh pr create --fill',
    ]) {
      expect(decisionOf(callBash(command, widenRepo)), command).toBe('deny');
    }
  });

  it('refuses gh pr create in a PowerShell call as in a Bash call', () => {
    expect(decisionOf(callBash('gh pr create --fill', widenRepo, '1', 'PowerShell'))).toBe('deny');
    expect(decisionOf(callBash('gh pr create --fill', tidyRepo, '1', 'PowerShell'))).toBe('allow');
  });

  it.skipIf(process.platform === 'win32')('refuses when git fails to read the settings blob at HEAD with an error other than a missing file', () => {
    // A git that fails only on cat-file: the blob cannot be read while the tree still lists the file.
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const shimDir = mkdtempSync(join(tmp, 'git-shim-'));
    writeFileSync(join(shimDir, 'git'), `#!/bin/sh\ncase " $* " in *" cat-file "*) echo "fatal: simulated read failure" >&2; exit 128 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${savedPath}`;
    try {
      const result = callBash('gh pr create --fill', widenRepo);
      expect(decisionOf(result)).toBe('deny');
      expect(reasonOf(result)).toContain('The git state for gh pr create cannot be read');
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('refuses a new settings.local.json with an allow entry', () => {
    const result = callBash('gh pr create --fill', newLocalRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('.claude/settings.local.json');
  });

  it('skips a byte order mark at the start of a settings file', () => {
    expect(decisionOf(callBash('gh pr create --fill', bomRepo))).toBe('allow');
  });

  it('refuses a branch that sets defaultMode or statusLine', () => {
    expect(decisionOf(callBash('gh pr create --fill', modeRepo))).toBe('deny');
  });

  it('refuses a branch that removes a deny rule', () => {
    expect(decisionOf(callBash('gh pr create --fill', denyRepo))).toBe('deny');
  });

  it('does not count an ACK that is not in front of gh pr create', () => {
    expect(decisionOf(callBash('OMC_PR_AUTHORITY_ACK=1 true && gh pr create --fill', widenRepo))).toBe('deny');
  });

  it('reads gh pr new, the alias of create', () => {
    expect(decisionOf(callBash('gh pr new --fill', widenRepo))).toBe('deny');
  });

  it('reads -B with the value attached', () => {
    expect(decisionOf(callBash('gh pr create -Bdev --fill', stackedRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create -Bmain --fill', stackedRepo))).toBe('deny');
  });

  it('reads gh pr create behind timeout and nohup', () => {
    expect(decisionOf(callBash('timeout 60 gh pr create --fill', widenRepo))).toBe('deny');
    expect(decisionOf(callBash('nohup gh pr create --fill', widenRepo))).toBe('deny');
  });

  it('compares with the base named by --base read on origin first, so a branch stacked on origin/dev is allowed', () => {
    expect(decisionOf(callBash('gh pr create -B dev --fill', stackedRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create --base=dev --fill', stackedRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create --fill', stackedRepo))).toBe('deny');
  });

  it('allows a here-document body that names commands, a cd and a pipe, on a branch that does not widen', () => {
    const command = `gh pr create --fill --body "$(cat <<'EOF'\n## Test\ngit checkout x\ngit commit -m y\ncd pkg\n(cd pkg && npm test)\n| cd x |\nEOF\n)"`;
    expect(decisionOf(callBash(command, tidyRepo))).toBe('allow');
    expect(decisionOf(callBash(`cd ${tidyRepo} && ${command}`, tidyRepo))).toBe('allow');
  });

  it('compares the base named by --base when the body is a here-document', () => {
    const body = `"$(cat <<'EOF'\nopis\nEOF\n)"`;
    expect(decisionOf(callBash(`gh pr create --base dev --body ${body}`, stackedRepo))).toBe('allow');
    expect(decisionOf(callBash(`gh pr create --base main --body ${body}`, stackedRepo))).toBe('deny');
  });

  it('allows a commit with a here-document message before gh pr create when no settings file changes', () => {
    const command = `git commit -m "$(cat <<'EOF'\nfix: gate for gh pr create\nEOF\n)" && gh pr create --fill`;
    expect(decisionOf(callBash(command, tidyRepo))).toBe('allow');
  });

  it('compares only the current branch for an unreadable command whose text names gh pr create', () => {
    expect(decisionOf(callBash(`git commit -m "$(printf 'gh pr create')"`, widenRepo))).toBe('deny');
    expect(decisionOf(callBash(`git commit -m "$(printf 'gh pr create')"`, tidyRepo))).toBe('allow');
  });

  it('reads a commit whose message is taken by a short option cluster such as -am, -qm or -sm', () => {
    for (const flags of ['-am', '-qm', '-sm']) {
      expect(decisionOf(callBash(`git commit ${flags} "msg" && gh pr create --fill`, tidyRepo))).toBe('allow');
    }
    expect(decisionOf(callBash('git commit -am msg src/a.ts && gh pr create --fill', tidyRepo))).toBe('deny');
  });

  it('compares the --head branch on origin and locally, so a stale origin branch does not hide a widening commit', () => {
    expect(decisionOf(callBash('git push && gh pr create --head feature --fill', staleRepo))).toBe('deny');
  });

  it('does not count an ACK written in a here-document body, or one not in front of gh pr create', () => {
    expect(decisionOf(callBash(`gh pr create --fill --body "$(cat <<'EOF'\nOMC_PR_AUTHORITY_ACK=1 gh pr create\nEOF\n)"`, widenRepo))).toBe('deny');
    expect(decisionOf(callBash('OMC_PR_AUTHORITY_ACK=1 gh auth status && gh pr create --fill', widenRepo))).toBe('deny');
    expect(decisionOf(callBash('OMC_PR_AUTHORITY_ACK=1 gh pr create --fill --body "$(printf x)"; gh pr create --fill --body "$(printf y)"', widenRepo))).toBe('deny');
  });

  it('lets an unreadable command through when every gh pr create in it has the ACK', () => {
    expect(decisionOf(callBash('OMC_PR_AUTHORITY_ACK=1 gh pr create --fill --body "$(printf x)"', widenRepo))).toBe('allow');
  });

  it('compares only the current branch for a here-document outside double quotes, whose text is not read', () => {
    expect(decisionOf(callBash(`gh pr create --fill $(cat <<'EOF'\n--base dev\nEOF\n)`, widenRepo))).toBe('deny');
    expect(decisionOf(callBash(`gh pr create --fill $(cat <<'EOF'\n--base dev\nEOF\n)`, tidyRepo))).toBe('allow');
  });

  it('reads the literal --head of an unreadable gh pr create, and refuses a branch that widens the settings', () => {
    const result = callBash('gh pr create --head feature --body "$(printf x)"', headRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('.claude/settings.json');
    expect(decisionOf(callBash('gh pr create --head feature --body "$(printf x)"', tidyRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create --head feature --body "$(printf x)"', widenRepo))).toBe('deny');
  });

  it('refuses a here-document that a shell or . runs after ;, |, ( or on an indented line, on a branch that widens the settings', () => {
    for (const command of [
      "true;bash <<'EOF'\ngh pr create --fill\nEOF",
      "cat <<'EOF'|bash\ngh pr create --fill\nEOF",
      "(bash <<'EOF'\ngh pr create --fill\nEOF",
      "  . /dev/stdin <<'EOF'\ngh pr create --fill\nEOF",
    ]) {
      expect(decisionOf(callBash(command, widenRepo)), command).toBe('deny');
      expect(decisionOf(callBash(command, tidyRepo)), command).toBe('allow');
    }
  });

  it('reads the --head and --base of a gh pr create in a substitution or in backticks, and refuses a branch that widens the settings', () => {
    for (const command of [
      'url="$(gh pr create --head feature --fill)"',
      'url=`gh pr create --head feature --fill`',
      'echo "$(gh pr create --base main --head feature)"',
    ]) {
      const result = callBash(command, headRepo);
      expect(decisionOf(result), command).toBe('deny');
      expect(reasonOf(result), command).toContain('.claude/settings.json');
      expect(decisionOf(callBash(command, tidyRepo)), command).toBe('allow');
    }
  });

  it('allows a substitution, or a here-document whose body no command runs, on a branch that does not widen the settings', () => {
    expect(decisionOf(callBash('echo "$(printf x)" && gh pr create --base main --fill', tidyRepo))).toBe('allow');
    expect(decisionOf(callBash("cat <<'EOF'|wc -l\ngh pr create --fill\nEOF", widenRepo))).toBe('allow');
    expect(decisionOf(callBash("true; cat <<'EOF'|wc -l\ngh pr create --fill\nEOF", widenRepo))).toBe('allow');
  });

  it('compares a literal --base in a repository without origin/HEAD, and refuses an unreadable create that names none', () => {
    expect(decisionOf(callBash('gh pr create --base main --fill', noOriginRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create --base main --body "$(printf x)"', noOriginRepo))).toBe('allow');
    const result = callBash('gh pr create --fill --body "$(printf x)"', noOriginRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('separate call');
    expect(reasonOf(result)).not.toContain('--base and --head');
  });

  it('reads a line break outside quotes as the end of a command, as a semicolon is', () => {
    expect(decisionOf(callBash(`cd ${widenRepo}\ngh pr create --fill`, tidyRepo))).toBe('deny');
    expect(decisionOf(callBash(`cd ${tidyRepo}\ngh pr create --fill`, widenRepo))).toBe('allow');
    expect(decisionOf(callBash(`cd ${widenRepo} && \\\ngh pr create --fill`, tidyRepo))).toBe('deny');
    expect(decisionOf(callBash('git add -A\ngit commit -m x\ngit push\ngh pr create --fill', widenRepo))).toBe('deny');
    expect(decisionOf(callBash('git add -A\ngit commit -m x\ngit push\ngh pr create --fill', tidyRepo))).toBe('allow');
  });

  it('refuses a git add that may stage an untracked settings file, when it is on a line of its own before gh pr create', () => {
    const result = callBash('git add -A\ngit commit -m x\ngit push\ngh pr create --fill', stagedRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('separate call');
  });

  it('reads the commands after a here-document operator that ends in a comment', () => {
    const command = "cat > b.md <<'EOF' # opis\ntekst\nEOF\ngh pr create --body-file b.md";
    expect(decisionOf(callBash(command, widenRepo))).toBe('deny');
    expect(decisionOf(callBash(command, tidyRepo))).toBe('allow');
  });

  it('reads an interpreter name only as a command word, not inside quotes or as the -c of git', () => {
    const title = "gh pr create --title \"run bash -c later\" --body-file - <<'EOF'\nopis\nEOF";
    expect(decisionOf(callBash(title, widenRepo))).toBe('deny');
    expect(decisionOf(callBash(title, tidyRepo))).toBe('allow');
    const commit = "git add . && git commit -F - <<'EOF'\nfix: x\nEOF\ngh pr create --fill";
    expect(decisionOf(callBash(commit, widenRepo))).toBe('deny');
    expect(decisionOf(callBash(commit, tidyRepo))).toBe('allow');
  });

  it('allows a commit whose message names gh pr create, on a branch that widens the settings and on a clean one', () => {
    const command = "git add . && git commit -F - <<'EOF'\nfix: gh pr create\nEOF";
    expect(decisionOf(callBash(command, widenRepo))).toBe('allow');
    expect(decisionOf(callBash(command, tidyRepo))).toBe('allow');
  });

  it('keeps the body of a here-document that a shell or . runs behind a wrapper, an option or a control word', () => {
    for (const command of [
      "timeout 600 bash <<'EOF'\ngh pr create --fill\nEOF",
      "sudo -E bash <<'EOF'\ngh pr create --fill\nEOF",
      "bash <<'EOF'\ngh pr create --fill\nEOF",
      "if true; then bash <<'EOF'\ngh pr create --fill\nEOF\nfi",
      ". ./env.sh <<'EOF'\ngh pr create --fill\nEOF",
      "if true; then . ./env.sh <<'EOF'\ngh pr create --fill\nEOF\nfi",
    ]) {
      expect(decisionOf(callBash(command, widenRepo)), command).toBe('deny');
      expect(decisionOf(callBash(command, tidyRepo)), command).toBe('allow');
    }
  });

  it('reads -B and -H of an unreadable gh pr create, and reads --base and --head in a quoted title or body as text', () => {
    expect(decisionOf(callBash('gh pr create -H feature --body "$(printf x)"', headRepo))).toBe('deny');
    expect(decisionOf(callBash('gh pr create -H feature --body "$(printf x)"', tidyRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create -B main --body "$(printf x)"', noOriginRepo))).toBe('allow');
    const title = 'gh pr create --title "docs: the --head main case" --body "$(cat b.md)"';
    expect(decisionOf(callBash(title, widenRepo))).toBe('deny');
    expect(decisionOf(callBash(title, tidyRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create --title "add --base flag to CLI" --body "$(printf x)"', tidyRepo))).toBe('allow');
  });

  it('refuses sandbox.enabled false that the branch adds when the base has no sandbox key', () => {
    const result = callBash('gh pr create --fill', sandboxOffRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('.claude/settings.json');
  });

  it('expands a leading ~ after cd, and refuses a quoted ~ that the shell does not expand', () => {
    expect(decisionOf(callBash('cd ~/widen && gh pr create --fill', tidyRepo))).toBe('deny');
    expect(decisionOf(callBash('cd ~/tidy && gh pr create --fill', widenRepo))).toBe('allow');
    const result = callBash('cd "~/widen" && gh pr create --fill', tidyRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('cannot be read');
  });

  it('does not follow a git step in an unreadable command, so only the current branch is compared', () => {
    expect(decisionOf(callBash('HUSKY=0 git add -A && gh pr create --fill --body "$(printf x)"', stagedRepo))).toBe('allow');
    expect(decisionOf(callBash('if git add -A; then gh pr create --fill --body "$(printf x)"; fi', stagedRepo))).toBe('allow');
    expect(decisionOf(callBash('HUSKY=0 git add -A && gh pr create --fill --body "$(printf x)"', widenRepo))).toBe('deny');
  });

  it('refuses a commit after a command that names a .claude path, since the commit may carry that file', () => {
    const result = callBash('touch .claude/settings.json && git commit --allow-empty -m y && gh pr create --fill', tidyRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('separate call');
  });

  it('counts sandbox.enabled true as a restriction and disableAllHooks true as a grant', () => {
    expect(decisionOf(callBash('gh pr create --fill', sandboxRepo))).toBe('deny');
    expect(decisionOf(callBash('gh pr create --fill', tightenRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create --fill', hooksOffRepo))).toBe('deny');
  });

  it('compares with origin/main, not the unpushed local main, when --base names main', () => {
    expect(decisionOf(callBash('gh pr create --base main --fill', unpushedRepo))).toBe('deny');
  });

  it('compares the --head branch, not the current branch', () => {
    expect(decisionOf(callBash('gh pr create --head feature --fill', headRepo))).toBe('deny');
    expect(decisionOf(callBash('gh pr create -H feature --fill', headRepo))).toBe('deny');
  });

  it('reads the branch of a fork (owner:branch) by its name, locally and on origin', () => {
    expect(decisionOf(callBash('gh pr create --base main --head maciej:feature --fill', tidyRepo))).toBe('allow');
    expect(decisionOf(callBash('gh pr create --head maciej:feature --fill', headRepo))).toBe('deny');
    const result = callBash('gh pr create --head fork:nope --fill', tidyRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('cannot be read');
  });

  it('refuses a gh pr create with a here-document body when the branch widens the settings', () => {
    expect(decisionOf(callBash("gh pr create --fill --body \"$(cat <<'EOF'\nopis\nEOF\n)\"", widenRepo))).toBe('deny');
  });

  it('lets an unreadable plain pull request through when the branch does not widen the settings', () => {
    expect(decisionOf(callBash('gh pr create --fill --body "$(printf opis)"', tidyRepo))).toBe('allow');
  });

  it('compares only the current branch after a commit chained before an unreadable gh pr create', () => {
    expect(decisionOf(callBash('git commit --allow-empty -m x && gh pr create --fill --body "$(printf opis)"', tidyRepo))).toBe('allow');
    expect(decisionOf(callBash('git commit --allow-empty -m x && gh pr create --fill --body "$(printf opis)"', widenRepo))).toBe('deny');
  });

  it('follows a cd before gh pr create into the repository it enters', () => {
    const result = callBash(`cd ${widenRepo} && gh pr create --fill`, tidyRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('adds an allow rule or a hook to .claude/settings.json');
  });

  it('refuses a commit chained before gh pr create when a settings file is untracked in the repository', () => {
    const result = callBash('git add -A && git commit --allow-empty -m x && gh pr create --fill', stagedRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('separate call');
  });

  it('gives no decision for a commit chained before gh pr create when no settings file changes', () => {
    expect(decisionOf(callBash('git commit --allow-empty -m x && gh pr create --fill', tidyRepo))).toBe('allow');
  });

  it('refuses a git -C step into the repository that cd then enters', () => {
    expect(decisionOf(callBash(`git -C ${stagedRepo} add -A && cd ${stagedRepo} && gh pr create --fill`, tidyRepo))).toBe('deny');
  });

  it('gives no decision for a git -C step into another repository', () => {
    expect(decisionOf(callBash(`git -C ${stagedRepo} add -A && gh pr create --fill`, tidyRepo))).toBe('allow');
  });

  it('refuses when the settings blob of the head cannot be read, instead of reading it as absent', () => {
    const result = callBash('gh pr create --fill', blobRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('cannot be read');
  });

  it('refuses a branch that sets a command-running key or turns the sandbox off', () => {
    expect(decisionOf(callBash('gh pr create --fill', keysRepo))).toBe('deny');
  });

  it('refuses an allow entry in a settings file below the root of the repository', () => {
    const result = callBash('gh pr create --fill', pkgRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('packages/x/.claude/settings.json');
  });

  it('reads a redirect that writes a settings file as a write, but not a .claude path in a git message', () => {
    expect(decisionOf(callBash("echo '{}' > .claude/settings.json && git commit -a -m x && gh pr create --fill", tidyRepo))).toBe('deny');
    expect(decisionOf(callBash('git commit -m "docs: update .claude/agents" && gh pr create --fill', tidyRepo))).toBe('allow');
  });

  // The commands named in the review. Each one is refused on a branch that widens the settings and allowed on a branch that does not.
  const REVIEWED_CREATES = [
    'GH_TOKEN=$(gh auth token) gh pr create --fill',
    'GH_TOKEN="$(cat ~/.tok)" gh pr create --fill',
    'url=`gh pr create`',
    'time gh pr create --fill',
    '! gh pr create --fill',
    '{ gh pr create --fill; }',
    'git ls-files | xargs gh pr create',
    'gh -Rowner/repo pr create --fill',
    "grep -B2 fix log\ncurl -H 'X: y'\ngh pr create --fill",
    "eval \"$(cat <<'EOF'\ngh pr create --fill\nEOF\n)\"",
    "bash -c \"$(cat <<'EOF'\ngh pr create --fill\nEOF\n)\"",
    'git push -u origin x\ngh pr create --base main --fill',
    "gh pr create --base main --title t --body-file - <<'EOF'\nopis\nEOF",
    'gh pr create --fill --body "$(printf opis)"',
    'gh pr create --head feature --fill',
  ];

  it.each(REVIEWED_CREATES)('refuses %j on a branch that widens the settings', (command) => {
    const result = callBash(command, widenRepo);
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('.claude/settings.json');
  });

  it.each(REVIEWED_CREATES)('allows %j on a branch that does not widen the settings', (command) => {
    expect(decisionOf(callBash(command, tidyRepo))).toBe('allow');
  });

  it.each([
    'gh issue create --title x --body "gh pr create"',
    'OMC_PR_AUTHORITY_ACK=1 gh pr create --fill --body "$(printf x)"',
  ])('does not check %j on a branch that widens the settings', (command) => {
    expect(decisionOf(callBash(command, widenRepo))).toBe('allow');
  });

  it.each([
    'git commit -m "fix: gh pr create gate"',
    'grep -rn "gh pr create" docs',
    'gh issue create --title x --body "Bramka (gh pr create) odmawia"',
    'gh pr list --search "pr new"',
    'grep -B2 "gh pr create" plik',
    'git commit -m "gate: read --base in gh pr create"',
    "git commit -F - <<'EOF'\nfix: gh pr create\nEOF",
  ])('allows ordinary work that only names gh pr create, %j, on a branch that widens and on a clean one', (command) => {
    expect(decisionOf(callBash(command, widenRepo))).toBe('allow');
    expect(decisionOf(callBash(command, tidyRepo))).toBe('allow');
  });

  it.each([
    "gh pr create --title \"fix(gate): a; b | c\" --body-file - <<'EOF'\nopis\nEOF",
    "gh pr create --fill \\\n--body-file - <<'EOF'\nuse --base to choose\ncd pkg\ngit commit -m y\nEOF",
  ])('reads a here-document on the stdin of gh pr create, %j, and compares its branch', (command) => {
    expect(decisionOf(callBash(command, widenRepo))).toBe('deny');
    expect(decisionOf(callBash(command, tidyRepo))).toBe('allow');
  });

  it('refuses a redirect into .claude that a commit after it carries, on a clean branch and on a widening one', () => {
    const command = 'git show origin/dev:.claude/settings.json > .claude/settings.json && git commit -am x && gh pr create --fill';
    for (const cwd of [widenRepo, tidyRepo]) {
      const result = callBash(command, cwd);
      expect(decisionOf(result)).toBe('deny');
      expect(reasonOf(result)).toContain('separate call');
    }
  });

  it.each([
    ['a line of its own before gh', 'gh auth status\nOMC_PR_AUTHORITY_ACK=1 gh pr create --fill'],
    ['a substitution before gh', 'OMC_PR_AUTHORITY_ACK=1 GH_TOKEN=$(gh auth token) gh pr create --fill'],
    ['an earlier gh in the same command', 'gh auth status && OMC_PR_AUTHORITY_ACK=1 gh pr create --fill'],
  ])('lets gh pr create through when the ACK is in front of it: %s', (_label, command) => {
    expect(decisionOf(callBash(command, widenRepo))).toBe('allow');
  });

  it.each([
    "gh pr create --base \"main\" --body-file - <<'EOF'\nopis\nEOF",
    'gh pr create --base "main" --head "feature" --fill',
  ])('reads a --base or --head in double quotes as its literal branch name, %j', (command) => {
    expect(decisionOf(callBash(command, widenRepo))).toBe('deny');
    expect(decisionOf(callBash(command, tidyRepo))).toBe('allow');
  });

  it('compares the default branches when --base or --head is not a literal name', () => {
    expect(decisionOf(callBash('gh pr create --base "$BASE" --fill', widenRepo))).toBe('deny');
    expect(decisionOf(callBash('gh pr create --head "$BRANCH" --fill', headRepo))).toBe('allow');
  });

  it('reads gh pr create inside bash -c and xargs, and compares the current branch', () => {
    expect(decisionOf(callBash('bash -c "gh pr create --fill"', widenRepo))).toBe('deny');
    expect(decisionOf(callBash('bash -c "gh pr create --fill"', tidyRepo))).toBe('allow');
    expect(decisionOf(callBash('git ls-files | xargs gh pr create', widenRepo))).toBe('deny');
  });
});
