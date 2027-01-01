import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// The hooks run as processes, as Claude Code starts them. A `claude` stand-in first on PATH prints the rows of `claude agents --json` and logs
// each call. The checkouts are real temporary repositories.
const REPO_ROOT = resolve(__dirname, '..', '..');
const RUN_CJS = resolve(REPO_ROOT, 'scripts', 'run.cjs');
const GUARD = resolve(REPO_ROOT, 'scripts', 'git-guardrails.mjs');
const ENFORCER = resolve(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');
const SLOW_MS = 60_000;
const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const OTHER_PID = 4242;
const OTHER_LABEL = `"api-fix" (busy, pid ${OTHER_PID})`;
const OTHER_TWO = '33333333-3333-4333-8333-333333333333';
const OTHER_TWO_PID = 4343;
const OTHER_TWO_LABEL = `"web-fix" (busy, pid ${OTHER_TWO_PID})`;
const REMOVE_LINE = 'Removing this worktree would delete the directory that session works in.';

type Env = Record<string, string | undefined>;

interface Sandbox {
  root: string;
  home: string;
  bin: string;
  claudeConfig: string;
  repo: string;
  agentsFile: string;
  claudeLog: string;
}

interface Call {
  command: string;
  cwd?: string;
  /** The session id of the payload; null leaves it out. */
  session?: string | null;
  env?: Env;
}

interface Outcome {
  status: number | null;
  stderr: string;
  ms: number;
}

const sandboxes: string[] = [];

afterEach(() => {
  for (const root of sandboxes.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
  }).trim();
}

/** A repository on main with one commit and a branch named other; a sub directory for cd cases. */
function createRepo(dir: string): void {
  mkdirSync(join(dir, 'sub'), { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  writeFileSync(join(dir, 'note.md'), 'hello\n');
  git(dir, 'add', 'note.md');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'branch', 'other');
}

function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'shared-checkout-hook-'));
  sandboxes.push(root);
  const s: Sandbox = {
    root,
    home: join(root, 'home'),
    bin: join(root, 'bin'),
    claudeConfig: join(root, 'claude-config'),
    repo: join(root, 'app'),
    agentsFile: join(root, 'agents.json'),
    claudeLog: join(root, 'claude.log'),
  };
  for (const dir of [s.home, s.bin, s.claudeConfig]) mkdirSync(dir, { recursive: true });
  createRepo(s.repo);
  return s;
}

/** A claude stand-in with the given body, executed as `sh`. */
function fakeClaude(s: Sandbox, body: string): void {
  const file = join(s.bin, 'claude');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** A claude stand-in that lists the rows as `claude agents --json` and logs each call. */
function listSessions(s: Sandbox, rows: unknown[]): void {
  writeFileSync(s.agentsFile, JSON.stringify(rows));
  fakeClaude(s, `echo "$@" >> "${s.claudeLog}"\ncat "${s.agentsFile}"\nexit 0`);
}

function row(sessionId: string, cwd: string, name = 'api-fix', pid = OTHER_PID) {
  return { sessionId, name, status: 'busy', pid, cwd };
}

function claudeCalls(s: Sandbox): string[] {
  return existsSync(s.claudeLog) ? readFileSync(s.claudeLog, 'utf8').split('\n').filter((line) => line !== '') : [];
}

/** The names of every file and directory under dir, so a test can check that a run wrote nothing. */
function listTree(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const entry = relative(base, path);
    return statSync(path).isDirectory() ? [entry, ...listTree(path, base)] : [entry];
  });
}

/** The environment of a hook run: the switch on, the stand-ins first on PATH, a sandbox home and config directory. */
function hookEnv(s: Sandbox, extra: Env): NodeJS.ProcessEnv {
  const env: Env = {
    ...process.env,
    HOME: s.home,
    CLAUDE_CONFIG_DIR: s.claudeConfig,
    PATH: `${s.bin}${delimiter}${process.env.PATH ?? ''}`,
    OMC_SHARED_CHECKOUT_GUARD: '1',
  };
  for (const key of ['OMC_GIT_GUARDRAILS', 'OMC_PRESERVE_DIRTY', 'OMC_TEAM_WORKER', 'OMC_TEAM_PR_FLOW', 'OMC_STATE_DIR', 'OMC_CLAUDE_CONFIG_DIR', 'CLAUDE_PID', 'CLAUDE_PLUGIN_ROOT', 'DISABLE_OMC']) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env as NodeJS.ProcessEnv;
}

/** Runs the git guard as Claude Code runs it for a Bash call. */
function runGuard(s: Sandbox, call: Call): Outcome {
  const payload: Record<string, unknown> = { tool_name: 'Bash', tool_input: { command: call.command }, cwd: call.cwd ?? s.repo };
  if (call.session !== null) payload.session_id = call.session ?? OWN;
  const started = Date.now();
  const result = spawnSync(process.execPath, [GUARD], {
    input: JSON.stringify(payload),
    env: hookEnv(s, call.env ?? {}),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 30_000,
  });
  return { status: result.status, stderr: String(result.stderr), ms: Date.now() - started };
}

/** Runs the git guard through run.cjs, the entry Claude Code starts, with the plugin root set so run.cjs trusts it. */
function runThroughRunCjs(s: Sandbox, command: string, env: Env): Outcome {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: s.repo, session_id: OWN });
  const started = Date.now();
  const result = spawnSync(process.execPath, [RUN_CJS, GUARD], {
    input: payload,
    env: hookEnv(s, { CLAUDE_PLUGIN_ROOT: REPO_ROOT, ...env }),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 30_000,
  });
  return { status: result.status, stderr: String(result.stderr), ms: Date.now() - started };
}

function refusalText(s: Sandbox, branch: string): string {
  return [
    `Git guardrail: this command was not run. Another session works in the same checkout (${realpathSync(s.repo)}): ${OTHER_LABEL}.`,
    "Changing the branch here would put that session's next commits on the wrong branch.",
    `Use a separate copy: git worktree add ../app-${branch} ${branch}`,
    'If the user wants the change in this directory, run the same command again. It is refused only once for these sessions.',
  ].join('\n');
}

describe('a branch change in a checkout another session works in', () => {
  it(
    'refuses the first git switch, naming the other session, and passes the same command the second time',
    () => {
      const s = sandbox();
      listSessions(s, [row(OTHER, s.repo)]);
      const first = runGuard(s, { command: 'git switch other' });
      expect(first.status).toBe(2);
      expect(first.stderr).toContain(refusalText(s, 'other'));
      const second = runGuard(s, { command: 'git switch other' });
      expect(second.status).toBe(0);
    },
    SLOW_MS,
  );

  it(
    'reads the checkout that git -C names, not the directory the hook runs in',
    () => {
      const s = sandbox();
      listSessions(s, [row(OTHER, s.repo)]);
      const outcome = runGuard(s, { command: `git -C ${s.repo} switch other`, cwd: s.root });
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain(OTHER_LABEL);
    },
    SLOW_MS,
  );

  it(
    'reads the checkout after a cd into a subdirectory of it',
    () => {
      const s = sandbox();
      listSessions(s, [row(OTHER, s.repo)]);
      const outcome = runGuard(s, { command: 'cd sub && git switch other' });
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain(OTHER_LABEL);
    },
    SLOW_MS,
  );

  it.each([
    ['git checkout -b feature', 'a new branch'],
    ['git switch -c feature', 'a new branch with switch'],
    ['git checkout other', 'an existing branch'],
    ['gh pr checkout 7', 'a pull request checkout'],
    ['cd sub && git checkout -b x 2>&1 | tail -5', 'a piped command after a cd'],
    ['git status && git switch other', 'a second command of a chain'],
  ])('refuses %s (%s)', (command) => {
    const s = sandbox();
    listSessions(s, [row(OTHER, s.repo)]);
    const outcome = runGuard(s, { command });
    expect(outcome.status).toBe(2);
    expect(outcome.stderr).toContain(OTHER_LABEL);
  }, SLOW_MS);

  it(
    'reads a git alias that the repository config defines for checkout',
    () => {
      const s = sandbox();
      git(s.repo, 'config', 'alias.co', 'checkout');
      listSessions(s, [row(OTHER, s.repo)]);
      const outcome = runGuard(s, { command: 'git co other' });
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain(OTHER_LABEL);
    },
    SLOW_MS,
  );

  it(
    'refuses the removal of a worktree that another session works in, without the copy hint',
    () => {
      const s = sandbox();
      const wt = join(s.root, 'wt');
      git(s.repo, 'worktree', 'add', wt, 'other');
      listSessions(s, [row(OTHER, wt)]);
      const outcome = runGuard(s, { command: 'git worktree remove ../wt' });
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain(OTHER_LABEL);
      expect(outcome.stderr).toContain(REMOVE_LINE);
      expect(outcome.stderr).not.toContain('git worktree add');
    },
    SLOW_MS,
  );

  it(
    'counts only the sessions whose checkout is the one the command changes',
    () => {
      const s = sandbox();
      const elsewhere = join(s.root, 'elsewhere');
      createRepo(elsewhere);
      listSessions(s, [row(OTHER, elsewhere)]);
      expect(runGuard(s, { command: 'git switch other' }).status).toBe(0);
      listSessions(s, [row(OTHER, s.repo)]);
      const outcome = runGuard(s, { command: 'git switch other' });
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain(OTHER_LABEL);
    },
    SLOW_MS,
  );
});

describe('commands that move no branch and do not call claude', () => {
  it(
    'lets git status, a file restore, a switch to the current branch and a heredoc that mentions checkout pass without a session list',
    () => {
      const s = sandbox();
      listSessions(s, [row(OTHER, s.repo)]);
      // The control: a branch change in the same checkout is refused, so the rest of the test runs against a working guard.
      expect(runGuard(s, { command: 'git switch other' }).status).toBe(2);
      rmSync(s.claudeLog, { force: true });
      for (const command of ['git status', 'git checkout -- note.md', 'git checkout HEAD note.md', 'git switch main', "cat > n.md <<'EOF'\ngit checkout main\nEOF"]) {
        expect(runGuard(s, { command }).status, command).toBe(0);
      }
      expect(claudeCalls(s)).toEqual([]);
    },
    SLOW_MS,
  );
});

describe('the switch', () => {
  it(
    'changes nothing when OMC_SHARED_CHECKOUT_GUARD is unset, 0, true or " 1 " (only exactly 1 turns it on): same exit, same output, no session list, no file',
    () => {
      const control = sandbox();
      listSessions(control, [row(OTHER, control.repo)]);
      expect(runGuard(control, { command: 'git switch other' }).status).toBe(2);
      for (const value of [undefined, '0', 'true', ' 1 ']) {
        const s = sandbox();
        listSessions(s, [row(OTHER, s.repo)]);
        const before = listTree(s.root);
        const outcome = runGuard(s, { command: 'git switch other', env: { OMC_SHARED_CHECKOUT_GUARD: value } });
        expect(outcome.status, String(value)).toBe(0);
        expect(outcome.stderr, String(value)).toBe('');
        expect(claudeCalls(s), String(value)).toEqual([]);
        expect(listTree(s.root), String(value)).toEqual(before);
      }
    },
    SLOW_MS,
  );

  it(
    'stays on with OMC_GIT_GUARDRAILS=0, and that setting does not change the other destructive rules',
    () => {
      const s = sandbox();
      listSessions(s, [row(OTHER, s.repo)]);
      expect(runGuard(s, { command: 'git switch other', env: { OMC_GIT_GUARDRAILS: '0' } }).status).toBe(2);
      expect(runGuard(s, { command: 'git reset --hard', env: { OMC_GIT_GUARDRAILS: '0' } }).status).toBe(0);
    },
    SLOW_MS,
  );

  it(
    'with OMC_GIT_GUARDRAILS=0 and the switch on, run.cjs starts the guard: a branch change is refused, other git rules stay silent',
    () => {
      const s = sandbox();
      listSessions(s, [row(OTHER, s.repo)]);
      const branch = runThroughRunCjs(s, 'git switch other', { OMC_GIT_GUARDRAILS: '0', OMC_SHARED_CHECKOUT_GUARD: '1' });
      expect(branch.status).toBe(2);
      expect(branch.stderr).toContain(OTHER_LABEL);
      const reset = runThroughRunCjs(s, 'git reset --hard', { OMC_GIT_GUARDRAILS: '0', OMC_SHARED_CHECKOUT_GUARD: '1' });
      expect(reset.status).toBe(0);
      expect(reset.stderr).toBe('');
    },
    SLOW_MS,
  );

  it(
    'with OMC_GIT_GUARDRAILS=0 and the switch unset, run.cjs exits before the guard starts: no refusal, no session list, no hook row',
    () => {
      const s = sandbox();
      listSessions(s, [row(OTHER, s.repo)]);
      // With OMC_HOOK_TIMING=1 run.cjs appends a row only when it starts the worker of a hook, so the row tells the two paths apart:
      // the pre-check exit (no row), and the guard that starts and then does nothing (a row).
      const timing = join(s.root, 'timing');
      const rowFile = join(timing, 'hook-timing.jsonl');
      const env: Env = { OMC_GIT_GUARDRAILS: '0', OMC_SHARED_CHECKOUT_GUARD: undefined, OMC_HOOK_TIMING: '1', OMC_JEV_LOG_DIR: timing };
      const outcome = runThroughRunCjs(s, 'git switch other', env);
      expect(outcome.status).toBe(0);
      expect(outcome.stderr).toBe('');
      expect(claudeCalls(s)).toEqual([]);
      expect(existsSync(rowFile)).toBe(false);
      const started = runThroughRunCjs(s, 'git switch other', { ...env, OMC_SHARED_CHECKOUT_GUARD: '1' });
      expect(started.status).toBe(2);
      expect(readFileSync(rowFile, 'utf8')).toContain('git-guardrails.mjs');
    },
    SLOW_MS,
  );

  it(
    'reads the session list once for a command with two targets, and the two targets are both named',
    () => {
      const s = sandbox();
      const wt = join(s.root, 'wt');
      git(s.repo, 'worktree', 'add', '-b', 'wtb', wt);
      listSessions(s, [row(OTHER, s.repo), row(OTHER_TWO, wt, 'web-fix', OTHER_TWO_PID)]);
      const outcome = runGuard(s, { command: `git switch other && git -C ${wt} switch -c fresh` });
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain(OTHER_LABEL);
      expect(outcome.stderr).toContain(OTHER_TWO_LABEL);
      expect(claudeCalls(s)).toEqual(['agents --json']);
    },
    SLOW_MS,
  );

  it(
    'reads the session list once for two targets: a slow list costs one wait, not one per target',
    () => {
      const s = sandbox();
      const wt = join(s.root, 'wt');
      git(s.repo, 'worktree', 'add', '-b', 'wtb', wt);
      writeFileSync(s.agentsFile, JSON.stringify([row(OTHER, s.repo), row(OTHER_TWO, wt, 'web-fix', OTHER_TWO_PID)]));
      fakeClaude(s, `echo "$@" >> "${s.claudeLog}"\nsleep 1\ncat "${s.agentsFile}"\nexit 0`);
      const outcome = runGuard(s, { command: `git switch other && git -C ${wt} switch -c fresh` });
      expect(outcome.status).toBe(2);
      expect(claudeCalls(s)).toHaveLength(1);
      expect(outcome.ms).toBeLessThan(5_000);
    },
    SLOW_MS,
  );

  it(
    'lets the command through when claude exits 1, and when the session list does not come in 3 s',
    () => {
      const working = sandbox();
      listSessions(working, [row(OTHER, working.repo)]);
      expect(runGuard(working, { command: 'git switch other' }).status).toBe(2);

      const failing = sandbox();
      fakeClaude(failing, `echo "$@" >> "${failing.claudeLog}"\nexit 1`);
      expect(runGuard(failing, { command: 'git switch other' }).status).toBe(0);
      expect(claudeCalls(failing).length).toBeGreaterThan(0);

      const hanging = sandbox();
      fakeClaude(hanging, 'exec sleep 10');
      const outcome = runGuard(hanging, { command: 'git switch other' });
      expect(outcome.status).toBe(0);
      expect(outcome.ms).toBeLessThan(6_000);
    },
    SLOW_MS,
  );

  it(
    'lets the command through when the payload has no session id',
    () => {
      const control = sandbox();
      listSessions(control, [row(OTHER, control.repo)]);
      expect(runGuard(control, { command: 'git switch other' }).status).toBe(2);

      const anonymous = sandbox();
      listSessions(anonymous, [row(OTHER, anonymous.repo)]);
      expect(runGuard(anonymous, { command: 'git switch other', session: null }).status).toBe(0);
    },
    SLOW_MS,
  );
});

describe('pre-tool-enforcer records the checkout of the session', () => {
  function entryPath(s: Sandbox, sessionId: string): string {
    const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
    return join(s.claudeConfig, '.omc', 'session-checkouts', `${key}.json`);
  }

  function enforce(s: Sandbox, payload: Record<string, unknown>, env: Env = {}): void {
    const result = spawnSync(process.execPath, [ENFORCER], {
      input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: join(s.repo, 'note.md') }, ...payload }),
      env: hookEnv(s, env),
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30_000,
    });
    expect(result.error).toBeUndefined();
  }

  it(
    'writes the checkout root of the session on its tool call',
    () => {
      const s = sandbox();
      enforce(s, { cwd: s.repo, session_id: OWN });
      expect(JSON.parse(readFileSync(entryPath(s, OWN), 'utf8')).root).toBe(realpathSync(s.repo));
    },
    SLOW_MS,
  );

  it(
    'writes no entry when OMC_SHARED_CHECKOUT_GUARD is " 1 " (only exactly 1 turns it on)',
    () => {
      const s = sandbox();
      enforce(s, { cwd: s.repo, session_id: OWN }, { OMC_SHARED_CHECKOUT_GUARD: ' 1 ' });
      expect(existsSync(entryPath(s, OWN))).toBe(false);
    },
    SLOW_MS,
  );

  it(
    'leaves the entry of the session alone for a subagent call in another checkout',
    () => {
      const s = sandbox();
      enforce(s, { cwd: s.repo, session_id: OWN });
      const elsewhere = join(s.root, 'elsewhere');
      createRepo(elsewhere);
      enforce(s, { cwd: elsewhere, session_id: OWN, agent_id: 'sub-1' });
      expect(JSON.parse(readFileSync(entryPath(s, OWN), 'utf8')).root).toBe(realpathSync(s.repo));
    },
    SLOW_MS,
  );

  it(
    'writes the entry once for two calls in the same checkout',
    () => {
      const s = sandbox();
      enforce(s, { cwd: s.repo, session_id: OWN });
      const first = JSON.parse(readFileSync(entryPath(s, OWN), 'utf8')).updated_at;
      enforce(s, { cwd: s.repo, session_id: OWN });
      expect(JSON.parse(readFileSync(entryPath(s, OWN), 'utf8')).updated_at).toBe(first);
    },
    SLOW_MS,
  );
});
