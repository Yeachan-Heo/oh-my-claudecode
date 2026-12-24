/**
 * The sandbox guard of scripts/pre-tool-enforcer.mjs for sandbox_run and sandbox_batch: the import deny list of python and
 * node, the Bash intercept rules for bash runs, and the role profile of the calling agent (OMC_ROLE_BASH_GUARD=deny).
 * Every hook run gets its own temporary home, state and log directories.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { resolveSessionStatePathsForHook } from '../../scripts/lib/state-root.mjs';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const EXPLORE = 'oh-my-claudecode:explore';
const SESSION_ID = 'ses-sandbox-guard';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'sandbox-guard-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  for (const dir of [join(homeDir, '.claude'), projectDir, stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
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

function callTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  agentType: string | null = null,
  extraEnv: Record<string, string | undefined> = {},
  cwd: string = projectDir,
) {
  const payload: Record<string, unknown> = {
    hook_event_name: 'PreToolUse',
    session_id: SESSION_ID,
    cwd,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
  };
  if (agentType !== null) {
    payload.agent_id = 'agent-1';
    payload.agent_type = agentType;
  }
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(payload),
    env: hookEnv({ OMC_ROLE_BASH_GUARD: 'deny', OMC_ENABLE_TOOLS: 'sandbox-run', ...extraEnv }),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function reasonOf(result: ReturnType<typeof callTool>): string | null {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  const output = JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  return output?.hookSpecificOutput?.permissionDecision === 'deny' ? String(output.hookSpecificOutput.permissionDecisionReason) : null;
}

const SANDBOX_RUN = 'mcp__t__sandbox_run';
const SANDBOX_BATCH = 'mcp__t__sandbox_batch';
const RUNNER = join(process.cwd(), 'scripts', 'run.cjs');
const GIT_HOOK = join(process.cwd(), 'scripts', 'git-guardrails.mjs');

// The git guardrails hook as hooks/hooks.json starts it (run.cjs with git-guardrails.mjs), for a Bash call or a sandbox call.
function callGitHook(
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string = projectDir,
  extraEnv: Record<string, string | undefined> = {},
) {
  const payload = {
    hook_event_name: 'PreToolUse',
    session_id: SESSION_ID,
    cwd,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
  };
  return spawnSync(process.execPath, [RUNNER, GIT_HOOK], {
    input: JSON.stringify(payload),
    env: hookEnv({ OMC_ENABLE_TOOLS: 'sandbox-run', ...extraEnv }),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

// The reason the hook refuses the call with (exit 2, the reason on stderr), or null when it lets the call pass.
function gitRefusalOf(result: ReturnType<typeof callGitHook>): string | null {
  if (result.status === 0) return null;
  expect(result.status, result.stderr).toBe(2);
  return result.stderr;
}

// The permission decision the hook gives the call ('deny', 'ask'), or null when it says nothing.
function decisionOf(result: ReturnType<typeof callTool>): string | null {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  const output = JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  return output?.hookSpecificOutput?.permissionDecision ?? null;
}

describe('sandbox guard (pre-tool-enforcer.mjs)', () => {
  it('refuses a python program that imports subprocess, and allows one that imports os', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import subprocess\nprint(1)' }))).toContain('subprocess');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import os, socket\n' }))).toContain('socket');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import os\nprint(os.sep)' }))).toBeNull();
  });

  it('refuses a node program that loads child_process, with or without the node: prefix', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'node', code: "require('child_process').exec('ls')" }))).toContain('child_process');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'node', code: "import c from 'node:child_process';" }))).toContain('child_process');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'node', code: "console.log(require('path').sep)" }))).toBeNull();
  });

  it('refuses python that starts a process through os, or imports it indirectly, and allows os.sep', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: "import os\nos.system('ls')" }))).not.toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: "import os\nos.popen('ls')" }))).not.toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'from os import system\nsystem("ls")' }))).not.toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import os\nprint(os.sep)' }))).toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'from subprocess import run\nrun(["ls"])' }))).toContain('subprocess');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: "__import__('subprocess').run(['ls'])" }))).toContain('subprocess');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: "importlib.import_module('socket')" }))).toContain('socket');
  });

  it('refuses a python import that shares its line with another statement, or ends a CRLF line', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import sys; import subprocess' }))).toContain('subprocess');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import sys\r\nimport subprocess\r\n' }))).toContain('subprocess');
  });

  it('refuses a sandbox_batch command that the role guard refuses, and allows a read-only one', () => {
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['ls', 'rm -rf src'] }, EXPLORE))).toContain('ROLE BASH');
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['ls'] }, EXPLORE))).toBeNull();
  });

  it('refuses a bash run that the Bash intercept refuses, only with OMC_BASH_INTERCEPT on', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'cat notes.txt' }, null, { OMC_BASH_INTERCEPT: 'cat' }))).toContain('BASH INTERCEPT');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'cat notes.txt' }))).toBeNull();
  });

  it('refuses rm -rf / for an explore agent (read-only profile) with the role guard on', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'rm -rf /' }, EXPLORE))).toContain('ROLE BASH');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'echo ok' }, EXPLORE))).toBeNull();
  });

  it('judges every bash command of sandbox_batch', () => {
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok', 'rm -rf /'], queries: [] }, EXPLORE))).toContain('ROLE BASH');
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok'], queries: [] }, EXPLORE))).toBeNull();
  });

  it('judges only the sandbox tools of this server, and only while the sandbox-run group is enabled', () => {
    expect(reasonOf(callTool('mcp__inny__sandbox_run', { language: 'python', code: 'import subprocess' }))).toBeNull();
    expect(reasonOf(callTool('mcp__inny__sandbox_run', { language: 'bash', code: 'rm -rf /' }, EXPLORE))).toBeNull();
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'python', code: 'import subprocess' }, null, { OMC_ENABLE_TOOLS: undefined }))).toBeNull();
  });
});

describe('sandbox tools under an active unattended mode (git guardrails hook)', () => {
  let modeRoot = '';
  let modeDir = '';

  beforeAll(async () => {
    // The project is a git repository under the home directory: its state root is its own .omc, whatever HOME the hook runs with.
    modeRoot = mkdtempSync(join(homedir(), 'omc-sandbox-guard-'));
    modeDir = join(modeRoot, 'project');
    mkdirSync(modeDir, { recursive: true });
    expect(spawnSync('git', ['init', '-q'], { cwd: modeDir, stdio: 'ignore', windowsHide: true }).status).toBe(0);
    const { writePath } = await resolveSessionStatePathsForHook(modeDir, 'ralph', SESSION_ID);
    mkdirSync(dirname(writePath), { recursive: true });
    writeFileSync(writePath, JSON.stringify({ active: true, session_id: SESSION_ID }));
  });

  afterAll(() => {
    rmSync(modeRoot, { recursive: true, force: true });
  });

  it('refuses git reset --hard and git push --force in a bash run, and allows a read-only command', () => {
    const run = (code: string) => gitRefusalOf(callGitHook(SANDBOX_RUN, { language: 'bash', code }, modeDir, { OMC_STATE_DIR: undefined }));
    expect(run('git reset --hard')).toContain('unattended ralph run is active');
    expect(run('git push --force origin main')).toContain('unattended ralph run is active');
    expect(run('git status')).toBeNull();
  });

  it('refuses a destructive command in a sandbox_batch', () => {
    const reason = gitRefusalOf(callGitHook(SANDBOX_BATCH, { commands: ['git status', 'git reset --hard'] }, modeDir, { OMC_STATE_DIR: undefined }));
    expect(reason).toContain('unattended ralph run is active');
  });
});

describe('sandbox tools under the git guardrails hook, with the other hooks off', () => {
  it('judges each bash run of a sandbox call like a Bash call, under DISABLE_OMC=1 and OMC_SKIP_HOOKS=pre-tool-use', () => {
    const explicit = { OMC_GIT_GUARDRAILS: '1' };
    for (const env of [
      { ...explicit, DISABLE_OMC: '1' },
      { ...explicit, OMC_SKIP_HOOKS: 'pre-tool-use' },
      { ...explicit, DISABLE_OMC: '1', OMC_SKIP_HOOKS: 'pre-tool-use' },
    ]) {
      const bash = callGitHook('Bash', { command: 'git reset --hard' }, projectDir, env);
      expect(bash.status, JSON.stringify(env)).toBe(2);
      expect(gitRefusalOf(callGitHook(SANDBOX_RUN, { language: 'bash', code: 'git reset --hard' }, projectDir, env)), JSON.stringify(env)).toBe(gitRefusalOf(bash));
      expect(gitRefusalOf(callGitHook(SANDBOX_BATCH, { commands: ['git status', 'git reset --hard'] }, projectDir, env)), JSON.stringify(env)).toBe(gitRefusalOf(bash));
    }
  });

  it('gives no git verdict to a python run, a sandbox tool of another server, or a sandbox-run group that is off', () => {
    const explicit = { OMC_GIT_GUARDRAILS: '1' };
    expect(gitRefusalOf(callGitHook(SANDBOX_RUN, { language: 'python', code: 'print("git reset --hard")' }, projectDir, explicit))).toBeNull();
    expect(gitRefusalOf(callGitHook('mcp__inny__sandbox_run', { language: 'bash', code: 'git reset --hard' }, projectDir, explicit))).toBeNull();
    expect(gitRefusalOf(callGitHook(SANDBOX_RUN, { language: 'bash', code: 'git reset --hard' }, projectDir, { ...explicit, OMC_ENABLE_TOOLS: undefined }))).toBeNull();
  });
});

describe('sandbox guard in the careful mode, after the refusals of the other guards', () => {
  let ultraRoot = '';
  let ultraDir = '';
  const careful = { OMC_SESSION_GUARD: '1', ALLOW_ULTRAGOAL_WITHOUT_GOAL: undefined, OMC_STATE_DIR: undefined };

  beforeAll(async () => {
    ultraRoot = mkdtempSync(join(homedir(), 'omc-sandbox-careful-'));
    ultraDir = join(ultraRoot, 'project');
    mkdirSync(ultraDir, { recursive: true });
    expect(spawnSync('git', ['init', '-q'], { cwd: ultraDir, stdio: 'ignore', windowsHide: true }).status).toBe(0);
    // An active ultragoal without a /goal: the guard refuses every tool call of the session in this project.
    const { writePath } = await resolveSessionStatePathsForHook(ultraDir, 'ultragoal', SESSION_ID);
    mkdirSync(dirname(writePath), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(writePath, JSON.stringify({ active: true, session_id: SESSION_ID, project_path: ultraDir, objective: 'Ship the release', current_phase: 'executing', started_at: now, updated_at: now }));
    // The careful state of the session. The hook has no OMC_STATE_DIR here, so its state root is HOME/.omc.
    const guardFile = join(homeDir, '.omc', 'state', 'sessions', SESSION_ID, 'guard-state.json');
    mkdirSync(dirname(guardFile), { recursive: true });
    writeFileSync(guardFile, JSON.stringify({ careful: true, freeze: null, since: now }));
  });

  afterAll(() => {
    rmSync(ultraRoot, { recursive: true, force: true });
  });

  it('refuses a destructive sandbox bash run with the ultragoal refusal, as a Bash call is refused, and does not ask', () => {
    expect(reasonOf(callTool('Bash', { command: 'rm -rf build' }, null, careful, ultraDir))).toContain('[ULTRAGOAL /GOAL REQUIRED]');
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'rm -rf build' }, null, careful, ultraDir))).toContain('[ULTRAGOAL /GOAL REQUIRED]');
  });

  it('asks before a destructive sandbox bash run when no other guard refuses it', () => {
    expect(decisionOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'rm -rf build' }, null, { ...careful, OMC_STATE_DIR: undefined }, projectDir))).toBe('ask');
  });
});

describe('sandbox guard and the secrets group', () => {
  const SECRETS = { OMC_ENABLE_TOOLS: 'sandbox-run,secrets' };

  it('refuses a run that names the secret store, reads a secret or holds a marker, and only with the group on', () => {
    const runs = [
      { language: 'bash', code: 'cat ~/.omc/secrets/store.json' },
      { language: 'python', code: "print(open('.omc/secrets/store.json').read())" },
      { language: 'bash', code: 'omc secret get STRIPE_KEY --nonce abc' },
      { language: 'bash', code: 'echo "{{omc-secret:STRIPE_KEY}}"' },
    ];
    for (const run of runs) {
      expect(reasonOf(callTool(SANDBOX_RUN, run, null, SECRETS)), run.code).toContain('[SECRETS]');
      expect(reasonOf(callTool(SANDBOX_RUN, run)), run.code).toBeNull();
    }
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok', 'cat ~/.omc/secrets/store.json'] }, null, SECRETS))).toContain('[SECRETS]');
  });
});

describe('sandbox guard and the PR authority gate (OMC_PR_AUTHORITY_GATE=1)', () => {
  const PR_GATE = { OMC_PR_AUTHORITY_GATE: '1' };
  const WIDENING_SETTINGS = '{\n  "permissions": {\n    "allow": ["Bash(*)"]\n  }\n}\n';
  let gateTmp = '';
  let widenedDir = '';
  let cleanDir = '';

  function gitIn(cwd: string, ...args: string[]): void {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
    });
    expect(result.status, result.stderr).toBe(0);
  }

  // A repository whose origin/HEAD is main; the feature branch adds the given files on top of main.
  function gateRepo(name: string, files: Record<string, string>): string {
    const dir = join(gateTmp, name);
    mkdirSync(dir, { recursive: true });
    gitIn(dir, 'init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'README.md'), 'base\n');
    gitIn(dir, 'add', 'README.md');
    gitIn(dir, 'commit', '-q', '-m', 'base');
    gitIn(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    gitIn(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    gitIn(dir, 'checkout', '-q', '-b', 'feature');
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
      gitIn(dir, 'add', path);
    }
    gitIn(dir, 'commit', '-q', '-m', 'feature');
    return dir;
  }

  beforeAll(() => {
    gateTmp = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-pr-gate-')));
    widenedDir = gateRepo('widened', { '.claude/settings.json': WIDENING_SETTINGS });
    cleanDir = gateRepo('clean', { 'src/a.ts': 'export const a = 1;\n' });
  });

  afterAll(() => {
    rmSync(gateTmp, { recursive: true, force: true });
  });

  it('refuses a sandbox_run gh pr create on a branch that widens the settings, and only with the gate on', () => {
    const run = { language: 'bash', code: 'gh pr create --fill' };
    expect(reasonOf(callTool(SANDBOX_RUN, run, null, PR_GATE, widenedDir))).toContain('[PR AUTHORITY]');
    expect(reasonOf(callTool(SANDBOX_RUN, run, null, {}, widenedDir))).toBeNull();
  });

  it('allows a sandbox_run gh pr create on a branch that does not widen the settings', () => {
    expect(reasonOf(callTool(SANDBOX_RUN, { language: 'bash', code: 'gh pr create --fill' }, null, PR_GATE, cleanDir))).toBeNull();
  });

  it('refuses a batch whose gh pr create follows a command that writes and commits the settings', () => {
    const commands = ['printf "{}" > .claude/settings.json && git add .claude/settings.json && git commit -qm allow', 'gh pr create --fill'];
    const reason = reasonOf(callTool(SANDBOX_BATCH, { commands }, null, PR_GATE, cleanDir));
    expect(reason).toContain('[PR AUTHORITY]');
    expect(reason).toContain('in a separate call');
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands }, null, {}, cleanDir))).toBeNull();
  });

  it('refuses a batch of two commands whose second is gh pr create, even without a settings change', () => {
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok', 'gh pr create --fill'] }, null, PR_GATE, cleanDir))).toContain('in a separate call');
  });

  it('allows a batch without gh pr create, on a branch that widens the settings', () => {
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok', 'git status --short'] }, null, PR_GATE, widenedDir))).toBeNull();
  });

  it('lets the ACK confirm only the gh pr create command that carries it', () => {
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok', 'OMC_PR_AUTHORITY_ACK=1 gh pr create --fill'] }, null, PR_GATE, widenedDir))).toBeNull();
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['OMC_PR_AUTHORITY_ACK=1 echo ok', 'gh pr create --fill'] }, null, PR_GATE, cleanDir))).toContain('in a separate call');
  });

  it('allows batches whose later command names gh pr create only in an argument', () => {
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['git status', "grep -rn 'gh pr create' docs"] }, null, PR_GATE, cleanDir))).toBeNull();
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['git add src/a.ts', "git commit -m 'describe gh pr create'"] }, null, PR_GATE, cleanDir))).toBeNull();
    expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['ls', "echo 'gh pr create'"] }, null, PR_GATE, cleanDir))).toBeNull();
  });

  it('refuses a batch whose later command runs gh pr create in a form the regular gate also reads', () => {
    for (const second of ['gh pr "create" --fill', 'gh pr cre\\ate --fill', "bash -c 'gh pr create'"]) {
      expect(reasonOf(callTool(SANDBOX_BATCH, { commands: ['echo ok', second] }, null, PR_GATE, cleanDir))).toContain('in a separate call');
    }
  });
});
