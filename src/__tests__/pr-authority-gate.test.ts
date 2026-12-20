/**
 * PR authority gate of scripts/pre-tool-enforcer.mjs (OMC_PR_AUTHORITY_GATE=1): gh pr create is refused while the branch adds an
 * allow rule or a hook to the Claude Code settings. Each hook run gets its own temporary home and state; the repositories are real git repos.
 */

import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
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

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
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

function callBash(command: string, cwd: string, gate: string | null = '1') {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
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
});
