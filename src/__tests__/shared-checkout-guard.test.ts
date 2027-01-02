import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHeadlessClaude, readClaudeAgents } from '../../scripts/lib/jev-pool.mjs';
import {
  checkoutRoot,
  otherSessions,
  recordSessionCheckout,
  sharedCheckoutGuardOn,
  sharedCheckoutRefusal,
} from '../../scripts/lib/shared-checkout-guard.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import type { CheckoutChange } from '../../scripts/lib/shared-checkout-guard.mjs';

// Stand-ins for `claude` and `tmux` put first on PATH: each prints a file the test writes. The claude stand-in logs its calls.
const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const THIRD = '33333333-3333-4333-8333-333333333333';

let root: string;
let bin: string;
let repo: string;
let agentsFile: string;
let panesFile: string;
let claudeLog: string;
const children: ChildProcess[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
  }).trim();
}

function makeRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  writeFileSync(join(dir, 'note.md'), 'hello\n');
  git(dir, 'add', 'note.md');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'branch', 'other');
}

function fakeBin(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

/** A claude that logs its call and lists the given rows as `claude agents --json`. */
function setAgents(rows: unknown[]): void {
  writeFileSync(agentsFile, JSON.stringify(rows));
  fakeBin('claude', `echo "$@" >> "${claudeLog}"\ncat "${agentsFile}"\nexit 0`);
}

/** The pid of the tmux server the team config records: the fake tmux answers for this server. */
const TMUX_SERVER_PID = 4242;

/** A tmux that lists the given panes of the recorded server as `list-panes -a -F '#{pid} #{pane_id} #{pane_dead}'`; text holds `pane_id pane_dead` lines. */
function setPanes(text: string): void {
  const rows = text.split('\n').filter((line) => line !== '').map((line) => `${TMUX_SERVER_PID} ${line}`);
  writeFileSync(panesFile, `${rows.join('\n')}\n`);
  fakeBin('tmux', `cat "${panesFile}"\nexit 0`);
}

function cmdlineHas(pid: number, arg: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(arg);
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The environment of a guard call: the guard on, the fake binaries first on PATH, no team or Claude process variables. */
function guardEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, OMC_SHARED_CHECKOUT_GUARD: '1' };
  delete env.OMC_TEAM_WORKER;
  delete env.CLAUDE_PID;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function switchTo(ref: string | null, dir: string = repo): CheckoutChange[] {
  return [{ kind: 'switch', dir, ref, path: null }];
}

function switchText(real: string, labels: string, branch: string): string {
  return [
    `Git guardrail: this command was not run. Another session works in the same checkout (${real}): ${labels}.`,
    "Changing the branch here would put that session's next commits on the wrong branch.",
    `Use a separate copy: git worktree add ../${basename(real)}-${branch} ${branch}`,
    'If the user wants the change in this directory, run the same command again. It is refused only once for these sessions.',
  ].join('\n');
}

function row(sessionId: string, name: string, pid: number, cwd: string, status = 'busy') {
  return { sessionId, name, status, pid, cwd };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shared-checkout-guard-'));
  bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  repo = join(root, 'app');
  makeRepo(repo);
  agentsFile = join(root, 'agents.json');
  panesFile = join(root, 'panes.txt');
  claudeLog = join(root, 'claude-calls.log');
  setAgents([]);
  fakeBin('tmux', 'exit 1');
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude-config'));
  vi.stubEnv('CLAUDE_PLUGIN_ROOT', undefined);
  vi.stubEnv('OMC_STATE_DIR', undefined);
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('the guard switch', () => {
  it('is on only for OMC_SHARED_CHECKOUT_GUARD set to exactly 1', () => {
    expect(sharedCheckoutGuardOn({ OMC_SHARED_CHECKOUT_GUARD: '1' })).toBe(true);
    expect(sharedCheckoutGuardOn({ OMC_SHARED_CHECKOUT_GUARD: ' 1 ' })).toBe(false);
    expect(sharedCheckoutGuardOn({ OMC_SHARED_CHECKOUT_GUARD: '1 ' })).toBe(false);
    expect(sharedCheckoutGuardOn({ OMC_SHARED_CHECKOUT_GUARD: '0' })).toBe(false);
    expect(sharedCheckoutGuardOn({ OMC_SHARED_CHECKOUT_GUARD: 'true' })).toBe(false);
    expect(sharedCheckoutGuardOn({})).toBe(false);
  });
});

describe('checkoutRoot', () => {
  it('returns the realpath of the top of the checkout, from a subdirectory too, and null outside a repository', () => {
    const sub = join(repo, 'deep', 'er');
    mkdirSync(sub, { recursive: true });
    expect(checkoutRoot(sub)).toBe(realpathSync(repo));
    expect(checkoutRoot(repo)).toBe(realpathSync(repo));
    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(checkoutRoot(plain)).toBeNull();
    expect(checkoutRoot(undefined)).toBeNull();
  });

  it('counts the .git file of a linked worktree as a checkout of its own', () => {
    const wt = join(root, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
    expect(checkoutRoot(wt)).toBe(realpathSync(wt));
    expect(checkoutRoot(wt)).not.toBe(realpathSync(repo));
  });
});

describe('isHeadlessClaude and the reader timeout', () => {
  // Both fail on the code before this change: the functions and the timeoutMs option did not exist.
  it('is true for an exact -p or --print argument and false for a substring or an unreadable cmdline', () => {
    const cmdline = (args: string[]) => () => args.join('\0');
    expect(isHeadlessClaude(10, cmdline(['claude', '-p', 'x']))).toBe(true);
    expect(isHeadlessClaude(10, cmdline(['claude', '--print']))).toBe(true);
    expect(isHeadlessClaude(10, cmdline(['claude', '-print-x']))).toBe(false);
    expect(isHeadlessClaude(10, cmdline(['claude', '--resume']))).toBe(false);
    expect(
      isHeadlessClaude(10, () => {
        throw new Error('ENOENT');
      }),
    ).toBe(false);
  });

  it('gives up on a slow claude after timeoutMs and returns a read error', () => {
    const slow = join(bin, 'slow-claude');
    writeFileSync(slow, '#!/bin/sh\nexec sleep 10\n');
    chmodSync(slow, 0o755);
    const started = Date.now();
    const read = readClaudeAgents({ argv: [slow, 'agents', '--json'], env: process.env, timeoutMs: 300 });
    expect(read).toHaveProperty('error');
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);
});
function refuseAs(sessionId: string, changes: CheckoutChange[], env: NodeJS.ProcessEnv = guardEnv()) {
  return sharedCheckoutRefusal({ changes, sessionId, directory: repo, env });
}

function refuse(changes: CheckoutChange[], env: NodeJS.ProcessEnv = guardEnv()) {
  return refuseAs(OWN, changes, env);
}

describe('sharedCheckoutRefusal: sessions in the checkout', () => {
  // Each test fails on the code before this change: the module did not exist, so every import of it failed.
  it('refuses a branch change while another session works in the checkout, and the same command passes the second time', async () => {
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    const first = await refuse(switchTo('other'));
    expect(first).toBe(switchText(realpathSync(repo), '"api-fix" (busy, pid 4242)', 'other'));
    expect(await refuse(switchTo('other'))).toBeNull();
  });

  it('refuses again when a session that was not named yet appears, and passes while the named ones are present', async () => {
    const real = realpathSync(repo);
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('other'))).toBe(switchText(real, '"api-fix" (busy, pid 4242)', 'other'));
    expect(await refuse(switchTo('other'))).toBeNull();
    setAgents([row(OTHER, 'api-fix', 4242, repo), row(THIRD, 'docs', 4300, repo, 'idle')]);
    expect(await refuse(switchTo('other'))).toBe(
      switchText(real, '"api-fix" (busy, pid 4242), "docs" (idle, pid 4300)', 'other'),
    );
    expect(await refuse(switchTo('other'))).toBeNull();
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('other'))).toBeNull();
    setAgents([row(OTHER, 'api-fix', 4242, repo), row(THIRD, 'docs', 4300, repo, 'idle')]);
    expect(await refuse(switchTo('other'))).toBeNull();
  });

  it('does not count the own session or the process named by CLAUDE_PID', async () => {
    setAgents([row(OWN, 'mine', 5000, repo), row(THIRD, 'self-process', 5001, repo)]);
    expect(await refuse(switchTo('other'), guardEnv({ CLAUDE_PID: '5001' }))).toBeNull();
    setAgents([row(OTHER, 'api-fix', 5000, repo)]);
    expect(await refuse(switchTo('other'), guardEnv({ CLAUDE_PID: '5001' }))).not.toBeNull();
  });

  it.runIf(process.platform === 'linux')('does not count a headless claude -p process', async () => {
    const headless = spawn('sh', ['-c', 'while :; do sleep 1; done', 'claude', '-p'], { stdio: 'ignore' });
    children.push(headless);
    const pid = headless.pid;
    if (pid === undefined) throw new Error('spawn gave no pid');
    await waitUntil(() => cmdlineHas(pid, '-p'));
    setAgents([row(OTHER, 'print-job', pid, repo)]);
    expect(await refuse(switchTo('other'))).toBeNull();
  });

  it('does not count a session whose checkout is another worktree of the same repository', async () => {
    const wt = join(root, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
    setAgents([row(OTHER, 'api-fix', 4242, wt)]);
    expect(await refuse(switchTo('other'))).toBeNull();
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('other'))).not.toBeNull();
  });
  it('counts a session by the checkout recorded for it, not by its cwd', async () => {
    const wt = join(root, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
    recordSessionCheckout({ sessionId: OTHER, cwd: wt, env: guardEnv() });
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('other'))).toBeNull();
    const removal = [{ kind: 'remove' as const, dir: repo, ref: null, path: wt }];
    const text = await refuse(removal);
    expect(text).toBe(
      [
        `Git guardrail: this command was not run. Another session works in the same checkout (${realpathSync(wt)}): "api-fix" (busy, pid 4242).`,
        'Removing this worktree would delete the directory that session works in.',
        'If the user wants the change in this directory, run the same command again. It is refused only once for these sessions.',
      ].join('\n'),
    );
    expect(text).not.toContain('git worktree add');
  });

  it('lets through a change that does nothing: a switch to the current branch, a file restore, a removal of a missing path', async () => {
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('main'))).toBeNull();
    expect(await refuse(switchTo('note.md'))).toBeNull();
    expect(await refuse([{ kind: 'remove', dir: repo, ref: null, path: join(root, 'missing') }])).toBeNull();
    expect(await refuse(switchTo('other'))).not.toBeNull();
  });

  it('lets the command through when claude fails, prints an unknown shape or runs past the 3 s limit', async () => {
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('other'))).not.toBeNull();
    fakeBin('claude', 'exit 1');
    expect(await refuse(switchTo('other'))).toBeNull();
    fakeBin('claude', `echo '{"other":1}'`);
    expect(await refuse(switchTo('other'))).toBeNull();
    fakeBin('claude', 'exec sleep 10');
    const started = Date.now();
    expect(await refuse(switchTo('other'))).toBeNull();
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 15_000);

  it('does nothing with the guard off: no claude process runs and no session entry is written', async () => {
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    const off = guardEnv({ OMC_SHARED_CHECKOUT_GUARD: undefined });
    expect(await refuse(switchTo('other'), off)).toBeNull();
    recordSessionCheckout({ sessionId: OWN, cwd: repo, env: off });
    expect(existsSync(claudeLog)).toBe(false);
    expect(existsSync(join(root, 'claude-config', '.omc', 'session-checkouts'))).toBe(false);
  });

  it('passes a command without a session id', async () => {
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await sharedCheckoutRefusal({ changes: switchTo('other'), directory: repo, env: guardEnv() })).toBeNull();
    expect(existsSync(claudeLog)).toBe(false);
  });

  it('keeps a name that is absent in a later refusal, so it is not named again when it returns', async () => {
    const real = realpathSync(repo);
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('other'))).toBe(switchText(real, '"api-fix" (busy, pid 4242)', 'other'));
    setAgents([row(THIRD, 'docs', 4300, repo, 'idle')]);
    expect(await refuse(switchTo('other'))).toBe(switchText(real, '"docs" (idle, pid 4300)', 'other'));
    setAgents([]);
    expect(await refuse(switchTo('other'))).toBeNull();
    setAgents([row(OTHER, 'api-fix', 4242, repo), row(THIRD, 'docs', 4300, repo, 'idle')]);
    expect(await refuse(switchTo('other'))).toBeNull();
  });

  it('keeps every session named by an earlier refusal, so an absent one that returns is not named again and a later one passes', async () => {
    const real = realpathSync(repo);
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('other'))).toBe(switchText(real, '"api-fix" (busy, pid 4242)', 'other'));
    setAgents([row(THIRD, 'docs', 4300, repo, 'idle')]);
    expect(await refuse(switchTo('other'))).toBe(switchText(real, '"docs" (idle, pid 4300)', 'other'));
    setAgents([row(THIRD, 'docs', 4300, repo, 'idle')]);
    expect(await refuse(switchTo('other'))).toBeNull();
    setAgents([row(OTHER, 'api-fix', 4242, repo), row(THIRD, 'docs', 4300, repo, 'idle')]);
    expect(await refuse(switchTo('other'))).toBeNull();
  });

  it('lets the command through when the hook deadline leaves no time for the call', async () => {
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    // The hook runner kills the hook at OMC_HOOK_DEADLINE_MS: a call with no time left before it passes the command.
    expect(await refuse(switchTo('other'), guardEnv({ OMC_HOOK_DEADLINE_MS: String(Date.now() + 400) }))).toBeNull();
    expect(await refuse(switchTo('other'))).not.toBeNull();
  });

  it('treats a name that is neither a commit nor a remote branch as a path, and HEAD as no change', async () => {
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('gone.md'))).toBeNull();
    expect(await refuse(switchTo('HEAD'))).toBeNull();
  });

  it('a remote branch that git checks out by its name is a branch change', async () => {
    git(repo, 'update-ref', 'refs/remotes/origin/remote-only', 'main');
    setAgents([row(OTHER, 'api-fix', 4242, repo)]);
    expect(await refuse(switchTo('remote-only'))).not.toBeNull();
  });
});

describe('sharedCheckoutRefusal: team workers', () => {
  // Each test fails on the code before this change: the module did not exist.
  const codexLabel = 'worker-2 of team api (codex)';
  const worker = (extra: Record<string, unknown> = {}) => ({ name: 'worker-2', worker_cli: 'codex', working_dir: repo, pane_id: '%9', ...extra });

  async function writeConfig(workers: unknown[]): Promise<string> {
    const dir = join(await resolveOmcStateRoot(repo), 'state', 'team', 'api');
    mkdirSync(dir, { recursive: true });
    const tmux_server_identity = { socket_path: join(root, 'tmux.sock'), server_pid: TMUX_SERVER_PID, process_started_at: 'fixture-start' };
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ name: 'api', workers, tmux_server_identity }));
    return dir;
  }

  function writeHeartbeat(dir: string, at: Date): void {
    mkdirSync(join(dir, 'workers', 'worker-2'), { recursive: true });
    writeFileSync(join(dir, 'workers', 'worker-2', 'heartbeat.json'), JSON.stringify({ pid: 1, last_turn_at: at.toISOString(), turn_count: 3, alive: true }));
  }

  it('does not count a parked worker, and counts a live worker of another provider', async () => {
    setAgents([]);
    setPanes('%9 0\n');
    await writeConfig([worker({ parked: { pane_id: '%9', reason: 'test', interrupted: false, parked_at: '2026-12-31T08:00:00.000Z' } })]);
    expect(await refuse(switchTo('other'))).toBeNull();
    await writeConfig([worker()]);
    expect(await refuse(switchTo('other'))).toBe(switchText(realpathSync(repo), codexLabel, 'other'));
  });

  it('does not name the worker that runs the guard itself (OMC_TEAM_WORKER)', async () => {
    setAgents([]);
    setPanes('%9 0\n');
    await writeConfig([worker()]);
    expect(await refuse(switchTo('other'), guardEnv({ OMC_TEAM_WORKER: 'api/worker-2' }))).toBeNull();
    expect(await refuse(switchTo('other'))).toBe(switchText(realpathSync(repo), codexLabel, 'other'));
  });

  it('takes the pane as the answer: a dead pane does not count even with a fresh heartbeat, a live pane counts with an old one', async () => {
    setAgents([]);
    const dir = await writeConfig([worker()]);
    writeHeartbeat(dir, new Date());
    setPanes('%9 1\n');
    expect(await refuse(switchTo('other'))).toBeNull();
    writeHeartbeat(dir, new Date(Date.now() - 20 * 60_000));
    setPanes('%9 0\n');
    expect(await refuse(switchTo('other'))).toBe(switchText(realpathSync(repo), codexLabel, 'other'));
  });

  it('falls back to the process, then to the heartbeat, when tmux cannot list the pane', async () => {
    setAgents([]);
    fakeBin('tmux', 'exit 1');
    const dir = await writeConfig([worker({ pid: process.pid })]);
    expect(await refuse(switchTo('other'))).toBe(switchText(realpathSync(repo), codexLabel, 'other'));
    await writeConfig([worker({ pid: 2_147_483_000 })]);
    expect(await refuseAs(THIRD, switchTo('other'))).toBeNull();
    await writeConfig([worker({ pane_id: undefined, pid: undefined })]);
    expect(await refuseAs(THIRD, switchTo('other'))).toBeNull();
    writeHeartbeat(dir, new Date());
    expect(await refuseAs(THIRD, switchTo('other'))).toBe(switchText(realpathSync(repo), codexLabel, 'other'));
  });

  it('reads the panes only from the tmux server the team recorded: another server with the same pane id is not trusted', async () => {
    setAgents([]);
    await writeConfig([worker({ pid: process.pid })]);
    // Pane %9 is dead on another server (pid 9999). The recorded server does not answer, so the live process decides.
    fakeBin('tmux', 'echo "9999 %9 1"\nexit 0');
    expect(await refuseAs(THIRD, switchTo('other'))).toBe(switchText(realpathSync(repo), codexLabel, 'other'));
  });
});

describe('session checkout entries and otherSessions', () => {
  const entries = () => join(root, 'claude-config', '.omc', 'session-checkouts');

  it('records the checkout root and rewrites the entry only when the root changes', () => {
    const env = guardEnv();
    recordSessionCheckout({ sessionId: OWN, cwd: repo, env });
    const [file] = readdirSync(entries());
    const path = join(entries(), file);
    expect(JSON.parse(readFileSync(path, 'utf8')).root).toBe(realpathSync(repo));
    writeFileSync(path, JSON.stringify({ root: realpathSync(repo), updated_at: '2000-01-01T00:00:00.000Z' }));
    recordSessionCheckout({ sessionId: OWN, cwd: join(repo, '.'), env });
    expect(JSON.parse(readFileSync(path, 'utf8')).updated_at).toBe('2000-01-01T00:00:00.000Z');
    recordSessionCheckout({ sessionId: OWN, cwd: root, env });
    expect(JSON.parse(readFileSync(path, 'utf8')).root).toBeNull();
  });

  it('removes checkout entries older than 30 days on a refusal', async () => {
    mkdirSync(entries(), { recursive: true });
    writeFileSync(join(entries(), 'old.json'), JSON.stringify({ root: repo, updated_at: '2000-01-01T00:00:00.000Z' }));
    writeFileSync(join(entries(), 'new.json'), JSON.stringify({ root: repo, updated_at: new Date().toISOString() }));
    setAgents([]);
    expect(await refuse(switchTo('other'))).toBeNull();
    expect(existsSync(join(entries(), 'old.json'))).toBe(false);
    expect(existsSync(join(entries(), 'new.json'))).toBe(true);
  });

  it('returns the other sessions and workers of a checkout as ids and labels', async () => {
    setAgents([row(OTHER, 'api-fix', 4242, repo), row(OWN, 'mine', 5000, repo), row(THIRD, 'elsewhere', 4400, join(root, 'x'))]);
    const omcRoot = await resolveOmcStateRoot(repo);
    const found = otherSessions({ root: realpathSync(repo), sessionId: OWN, env: guardEnv(), omcRoot });
    expect(found).toEqual([{ id: OTHER, label: '"api-fix" (busy, pid 4242)' }]);
  });

  it('throws when claude cannot be read, so the caller lets the command through', () => {
    fakeBin('claude', 'exit 1');
    expect(() => otherSessions({ root: realpathSync(repo), sessionId: OWN, env: guardEnv() })).toThrow();
  });
});
