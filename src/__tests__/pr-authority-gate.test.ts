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

let tmp = '';
let homeDir = '';
let stateDir = '';
let logDir = '';
let widenRepo = '';
let tidyRepo = '';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
}

// A repo whose origin/HEAD points at main, with one feature commit that adds the given files on top of main.
function makeRepo(name: string, files: Record<string, string>): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'base\n');
  git(dir, 'add', 'README.md');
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
  tidyRepo = makeRepo('tidy', { 'src/a.ts': 'export const a = 1;\n' });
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

  it('gives no decision for a change outside the settings files', () => {
    expect(decisionOf(callBash('gh pr create --fill', tidyRepo))).toBe('allow');
  });

  it('gives no decision for other commands', () => {
    expect(decisionOf(callBash('git status', widenRepo))).toBe('allow');
  });

  it('gives no decision without the switch', () => {
    expect(decisionOf(callBash('gh pr create --fill', widenRepo, null))).toBe('allow');
  });
});
