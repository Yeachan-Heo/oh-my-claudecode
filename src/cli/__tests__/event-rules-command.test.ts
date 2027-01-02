import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ruleRunsFile } from '../../features/event-rules/journal.js';
import { listRules } from '../../features/event-rules/rules.js';
import { isProcessAlive, runningDaemon, startBackground } from '../../features/event-watch/daemon.js';
import { eventWatchDaemonFile } from '../../features/event-watch/paths.js';
import type { GhResult, GhRunner } from '../../features/pr-watch/gh.js';
import { type AddOptions, type EventRulesDeps, eventRulesCommand, runEventRules } from '../commands/event-rules.js';

const ON = { OMC_EVENT_WATCH: '1' };
const CLAUDE_MISSING = 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)';

let root: string;
let state: string;
let file: string;
let child: ChildProcess;
let livePid: number;
let logs: string[];
let errors: string[];
let ghCalls: string[][];
let previousEnv: Record<'HOME' | 'USERPROFILE' | 'OMC_HOME', string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync.native(tmpdir()), 'omc-event-rules-cli-'));
  // A live process stands in for the watcher: the record names it, and a stop signals only this child, never the test runner.
  child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  livePid = child.pid as number;
  state = join(root, 'state');
  file = join(state, 'rules.json');
  logs = [];
  errors = [];
  ghCalls = [];
  // enable and list read the watcher record and the rule runs under OMC_HOME: a test must not touch the user's state.
  previousEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMC_HOME: process.env.OMC_HOME };
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = join(root, 'home');
  process.env.OMC_HOME = join(root, 'omc-home');
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  child.kill();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function ok(body: unknown): GhResult {
  return { code: 0, stdout: JSON.stringify(body), stderr: '' };
}

interface Fixture {
  pulls?: unknown[];
  issues?: unknown[];
  runs?: unknown[];
  /** Combined check state per commit sha; SUCCESS when not listed. */
  rollup?: Record<string, string>;
}

/** A gh that answers the three list endpoints and GraphQL from the fixture, and records every call. */
function fakeGh(fixture: Fixture = {}, failWith?: string): GhRunner {
  return async (args) => {
    ghCalls.push(args);
    if (failWith !== undefined) return { code: 1, stdout: '', stderr: failWith };
    const text = args.join(' ');
    if (text.includes('graphql')) {
      const oid = args.find((arg) => arg.startsWith('oid='))?.slice('oid='.length) ?? '';
      const rollup = fixture.rollup?.[oid] ?? 'SUCCESS';
      return ok({ data: { repository: { object: { statusCheckRollup: { state: rollup } } } } });
    }
    if (text.includes('/pulls?')) return ok(fixture.pulls ?? []);
    if (text.includes('/issues?')) return ok(fixture.issues ?? []);
    if (text.includes('/actions/runs?')) {
      const runs = fixture.runs ?? [];
      return ok({ total_count: runs.length, workflow_runs: runs });
    }
    throw new Error(`unexpected gh call: ${text}`);
  };
}

function deps(extra: Partial<EventRulesDeps> = {}): EventRulesDeps {
  return {
    file,
    env: ON,
    checkGh: () => undefined,
    claude: () => '/usr/bin/claude',
    gh: fakeGh(),
    // enable starts a watcher: the stub detaches no process and answers with the live child. The record is under OMC_HOME.
    spawn: () => livePid,
    ...extra,
  };
}

function addOptions(extra: Partial<AddOptions> = {}): AddOptions {
  return { repo: 'acme/shop', on: 'pr-merged', prompt: 'Review the merged pull request', allowCommand: [], ...extra };
}

function add(name: string, options: AddOptions, extra: Partial<EventRulesDeps> = {}): Promise<number> {
  return runEventRules({ action: 'add', name, options }, deps(extra));
}

/** A git repository in the test root; with a URL it gets a remote of that name. */
function makeRepo(url?: string, remoteName = 'origin'): string {
  const dir = mkdtempSync(join(root, 'repo-'));
  execFileSync('git', ['init', '-q', dir]);
  if (url !== undefined) execFileSync('git', ['-C', dir, 'remote', 'add', remoteName, url]);
  return dir;
}

/** Runs `body` with a git first on PATH whose `--version` answers `version`; the other calls run the real git. POSIX only. */
async function withGitVersion(version: string, body: () => Promise<void>): Promise<void> {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const shimDir = join(root, 'git-shim');
  mkdirSync(shimDir, { recursive: true });
  const shim = join(shimDir, 'git');
  writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version ${version}"; exit 0; fi\nexec '${realGit}' "$@"\n`);
  chmodSync(shim, 0o755);
  const path = process.env.PATH ?? '';
  process.env.PATH = `${shimDir}:${path}`;
  try {
    await body();
  } finally {
    process.env.PATH = path;
  }
}

/** Every file under `dir` with its content, so a test can show that nothing was written. */
function snapshot(dir: string): string {
  if (!existsSync(dir)) return '<missing>';
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => (entry.isDirectory()
      ? `${entry.name}/\n${snapshot(join(dir, entry.name))}`
      : `${entry.name}=${readFileSync(join(dir, entry.name), 'utf8')}`))
    .join('\n');
}

function pull(number: number, title: string, author: string, mergedAt: string): unknown {
  return {
    number,
    title,
    html_url: `https://github.com/acme/shop/pull/${number}`,
    updated_at: mergedAt,
    merged_at: mergedAt,
    merge_commit_sha: 'f'.repeat(40),
    base: { ref: 'main' },
    user: { login: author },
    labels: [],
  };
}

function ciRun(sha: string, actor: string, updatedAt: string): unknown {
  return {
    head_sha: sha,
    head_branch: 'main',
    status: 'completed',
    updated_at: updatedAt,
    html_url: `https://github.com/acme/shop/actions/runs/${sha}`,
    display_title: `CI ${sha}`,
    actor: { login: actor },
    head_repository: { full_name: 'acme/shop' },
  };
}

/** Turns the placeholders of the refusal table into real paths: a repository, a repository without a remote, a missing directory, a prompt file. */
function resolveRefusal(options: AddOptions): AddOptions {
  const resolved: AddOptions = { ...options };
  if (resolved.cwd === 'REPO') resolved.cwd = makeRepo('https://github.com/acme/shop.git');
  if (resolved.cwd === 'NOREMOTE') resolved.cwd = makeRepo();
  if (resolved.cwd === 'MISSING') resolved.cwd = join(root, 'no-such-dir');
  if (resolved.promptFile === 'FILE') {
    resolved.promptFile = join(root, 'long-prompt.md');
    writeFileSync(resolved.promptFile, 'x'.repeat(4001));
  }
  return resolved;
}

describe('omc event-rules command', () => {
  it('is off unless OMC_EVENT_WATCH is exactly 1 for add, test and enable', async () => {
    for (const env of [{}, { OMC_EVENT_WATCH: '0' }, { OMC_EVENT_WATCH: ' 1 ' }]) {
      expect(await runEventRules({ action: 'add', name: 'pr-rule', options: addOptions({ session: 'sess-1' }) }, deps({ env }))).toBe(1);
      expect(errors.at(-1)).toBe('omc event-rules add is off: set OMC_EVENT_WATCH=1 to enable it');
      expect(await runEventRules({ action: 'test', name: 'pr-rule' }, deps({ env }))).toBe(1);
      expect(errors.at(-1)).toBe('omc event-rules test is off: set OMC_EVENT_WATCH=1 to enable it');
      expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps({ env }))).toBe(1);
      expect(errors.at(-1)).toBe('omc event-rules enable is off: set OMC_EVENT_WATCH=1 to enable it');
    }
    expect(existsSync(file)).toBe(false);
  });

  it('runs list, disable and remove without OMC_EVENT_WATCH', async () => {
    expect(await runEventRules({ action: 'list' }, deps({ env: {} }))).toBe(0);
    expect(logs.at(-1)).toMatch(/^No event rules yet\./);
    expect(await runEventRules({ action: 'disable', name: 'missing' }, deps({ env: {} }))).toBe(1);
    expect(errors.at(-1)).toBe('no rule named missing');
    expect(await runEventRules({ action: 'remove', name: 'missing' }, deps({ env: {} }))).toBe(1);
    expect(errors.at(-1)).toBe('no rule named missing');
  });

  it('saves a rule off and names the test command', async () => {
    expect(await add('pr-rule', addOptions({ session: 'sess-1', author: 'alice' }))).toBe(0);
    // A session target also says what the session must do to be woken; no waiter record exists here, so it is not listening.
    expect(logs).toEqual([
      'rule pr-rule added, off. Check it with: omc event-rules test pr-rule',
      'The session must run with OMC_EVENT_WATCH=1. It listens for 12 hours after each turn.',
      'The session is not listening now. It starts listening after its next turn.',
    ]);
    const { rules } = listRules(file);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ name: 'pr-rule', enabled: false, filter: { author: 'alice' }, maxRunsPerDay: 10 });
  });

  it('stores a session target and the prompt read from --prompt-file', async () => {
    const promptFile = join(root, 'prompt.txt');
    writeFileSync(promptFile, 'Check the merge');
    expect(await add('from-file', addOptions({ prompt: undefined, promptFile, session: 'sess-1' }))).toBe(0);
    expect(listRules(file).rules[0]).toMatchObject({
      prompt: 'Check the merge',
      target: { kind: 'session', sessionId: 'sess-1' },
    });
  });

  it('resolves --session current from CLAUDE_CODE_SESSION_ID', async () => {
    expect(await add('current', addOptions({ session: 'current' }), { env: { ...ON, CLAUDE_CODE_SESSION_ID: 'sess-9' } })).toBe(0);
    expect(listRules(file).rules[0].target).toEqual({ kind: 'session', sessionId: 'sess-9' });
  });

  it('stores a new-session target with the claude binary, the limit and the model', async () => {
    const repo = makeRepo();
    expect(await add('fresh', addOptions({ new: true, maxUsd: '0.5', cwd: repo, model: 'm-1', maxRunsPerDay: '3' }))).toBe(0);
    expect(listRules(file).rules[0]).toMatchObject({
      maxRunsPerDay: 3,
      target: { kind: 'new', cwd: repo, access: 'read', commands: [], maxUsd: 0.5, model: 'm-1', claude: '/usr/bin/claude' },
    });
    expect(listRules(file).rules[0].target).not.toHaveProperty('remote');
  });

  it.each([
    ['invalid name', 'Bad_Name', addOptions({ new: true, maxUsd: '1' }), 'invalid rule name "Bad_Name"'],
    ['--prompt over 8000 with --new', 'long-new', addOptions({ new: true, maxUsd: '1', prompt: 'x'.repeat(8001) }), '--prompt: prompt is longer than 8000 characters'],
    ['--prompt over 4000 with --session', 'long-session', addOptions({ session: 'sess-1', prompt: 'x'.repeat(4001) }), '--prompt: prompt is longer than 4000 characters'],
    ['--prompt-file over the limit', 'long-file', addOptions({ session: 'sess-1', prompt: undefined, promptFile: 'FILE' }), '--prompt-file: prompt is longer than 4000 characters'],
    ['--new without --max-usd', 'no-usd', addOptions({ new: true }), '--max-usd is required with --new'],
    ['--max-usd 0', 'zero-usd', addOptions({ new: true, maxUsd: '0' }), '--max-usd: maxUsd must be a positive number'],
    ['--max-usd not a number', 'text-usd', addOptions({ new: true, maxUsd: 'lots' }), '--max-usd must be a number'],
    ['--max-runs-per-day 0', 'runs-zero', addOptions({ session: 'sess-1', maxRunsPerDay: '0' }), '--max-runs-per-day: maxRunsPerDay must be a whole number from 1 to 100'],
    ['--max-runs-per-day 101', 'runs-many', addOptions({ session: 'sess-1', maxRunsPerDay: '101' }), '--max-runs-per-day: maxRunsPerDay must be a whole number from 1 to 100'],
    ['--pr with ci-passed', 'pr-on-ci', addOptions({ on: 'ci-passed', pr: '12', session: 'sess-1' }), '--pr: pr only works with pr-merged, not ci-passed'],
    ['--pr not a number', 'pr-text', addOptions({ session: 'sess-1', pr: 'twelve' }), '--pr must be a whole number'],
    ['--label with ci-failed', 'label-on-ci', addOptions({ on: 'ci-failed', label: 'bug', session: 'sess-1' }), '--label: label does not apply to ci-failed'],
    ['--branch with issue-opened', 'branch-on-issue', addOptions({ on: 'issue-opened', branch: 'main', session: 'sess-1' }), '--branch: branch does not apply to issue-opened'],
    ['edit on issue-opened without --author', 'issue-edit', addOptions({ on: 'issue-opened', new: true, maxUsd: '1', access: 'edit', cwd: 'REPO' }), '--access edit on issue-opened needs --author: anyone can open an issue'],
    ['--allow-command without edit', 'cmd-read', addOptions({ new: true, maxUsd: '1', allowCommand: ['npm test'], cwd: 'REPO' }), '--allow-command: commands need access edit'],
    ['--allow-command with a shell operator', 'cmd-shell', addOptions({ new: true, maxUsd: '1', access: 'edit', allowCommand: ['npm test; rm x'], cwd: 'REPO' }), '--allow-command: command "npm test; rm x" has characters outside the allowed set'],
    ['11 --allow-command values', 'cmd-many', addOptions({ new: true, maxUsd: '1', access: 'edit', allowCommand: Array.from({ length: 11 }, (_, i) => `npm run t${i}`), cwd: 'REPO' }), '--allow-command: at most 10 commands'],
    ['--allow-command over 120 characters', 'cmd-long', addOptions({ new: true, maxUsd: '1', access: 'edit', allowCommand: [`a${'b'.repeat(120)}`], cwd: 'REPO' }), '--allow-command: command is longer than 120 characters'],
    ['--session and --new together', 'both', addOptions({ session: 'sess-1', new: true, maxUsd: '1' }), 'use exactly one of --session or --new'],
    ['neither --session nor --new', 'neither', addOptions({}), 'use exactly one of --session or --new'],
    ['--session current with no session id', 'current-none', addOptions({ session: 'current' }), `--session current needs CLAUDE_CODE_SESSION_ID, which Claude Code sets`],
    ['--session with a path', 'session-path', addOptions({ session: '../x' }), 'Invalid session ID: path traversal not allowed (../x)'],
    ['--session with a space', 'session-space', addOptions({ session: 'sess 1' }), 'Invalid session ID: must be alphanumeric with hyphens/underscores'],
    ['--new flag on a session', 'new-flag', addOptions({ session: 'sess-1', maxUsd: '1' }), '--max-usd only works with --new'],
    ['--allow-command on a session', 'session-cmd', addOptions({ session: 'sess-1', allowCommand: ['npm test'] }), '--allow-command only works with --new and --access edit'],
    ['--prompt and --prompt-file', 'both-prompts', addOptions({ session: 'sess-1', promptFile: 'FILE' }), 'use exactly one of --prompt or --prompt-file'],
    ['--access not read or edit', 'access-bad', addOptions({ new: true, maxUsd: '1', access: 'write', cwd: 'REPO' }), '--access must be read or edit'],
    ['--on not an event', 'on-bad', addOptions({ on: 'push', session: 'sess-1' }), '--on must be one of pr-merged, ci-passed, ci-failed, issue-opened'],
    ['edit with no remote for --repo', 'no-remote', addOptions({ new: true, maxUsd: '1', access: 'edit', cwd: 'NOREMOTE' }), 'has no git remote for acme/shop'],
    ['read with a --cwd that does not exist', 'cwd-missing', addOptions({ new: true, maxUsd: '1', cwd: 'MISSING' }), '--cwd is not a directory'],
  ])('refuses %s with code 1 and saves nothing', async (_label, name, options, message) => {
    expect(await add('seed', addOptions({ session: 'sess-1' }))).toBe(0);
    const before = snapshot(state);
    expect(await add(name, resolveRefusal(options))).toBe(1);
    expect(errors.at(-1)).toContain(message);
    expect(snapshot(state)).toBe(before);
    expect(logs.filter((line) => line.startsWith('rule '))).toEqual(['rule seed added, off. Check it with: omc event-rules test seed']);
  });

  it('refuses a new session when no claude binary is found', async () => {
    expect(await add('no-claude', addOptions({ new: true, maxUsd: '1' }), { claude: () => null })).toBe(1);
    expect(errors.at(-1)).toBe(CLAUDE_MISSING);
    expect(existsSync(file)).toBe(false);
  });

  it.each([
    ['git@github.com:acme/shop.git'],
    ['https://github.com/acme/shop'],
    ['https://github.com/ACME/Shop.git'],
    ['ssh://git@github.com/acme/shop.git'],
  ])('accepts the GitHub remote %s and stores its name', async (url) => {
    const repo = makeRepo(url, 'upstream');
    expect(await add('edit-rule', addOptions({ new: true, maxUsd: '1', access: 'edit', cwd: repo }))).toBe(0);
    expect(listRules(file).rules[0].target).toMatchObject({ kind: 'new', access: 'edit', remote: 'upstream' });
  });

  it('prefers the origin remote when several remotes point at the repository', async () => {
    const repo = makeRepo('https://github.com/acme/shop.git', 'mirror');
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:acme/shop.git']);
    expect(await add('edit-rule', addOptions({ new: true, maxUsd: '1', access: 'edit', cwd: repo }))).toBe(0);
    expect(listRules(file).rules[0].target).toMatchObject({ remote: 'origin' });
  });

  it('refuses an edit copy whose remote is another repository', async () => {
    const repo = makeRepo('https://github.com/acme/other.git');
    expect(await add('edit-rule', addOptions({ new: true, maxUsd: '1', access: 'edit', cwd: repo }))).toBe(1);
    expect(errors.at(-1)).toBe(`${repo} has no git remote for acme/shop`);
    expect(existsSync(file)).toBe(false);
  });

  it('prints the edit notice with the commands, and says what a started script can do', async () => {
    const repo = makeRepo('https://github.com/acme/shop.git');
    const edit = (allowCommand: string[]) => addOptions({ new: true, maxUsd: '1', access: 'edit', cwd: repo, allowCommand });
    const scriptSentence = 'An allowed command can start a script that does anything your account can, including git push and gh pr comment.';

    expect(await add('no-cmd', edit([]))).toBe(0);
    expect(logs.at(-1)).toBe('The agent can read, edit, move and delete files in its own worktree, commit there, and read pull requests, issues and runs with gh.');

    expect(await add('npm-only', edit(['npm test']))).toBe(0);
    expect(logs.at(-1)).toBe(`The agent can read, edit, move and delete files in its own worktree, commit there, read pull requests, issues and runs with gh, and run: npm test. ${scriptSentence}`);

    expect(await add('with-push', edit(['npm test', 'git push -u origin HEAD']))).toBe(0);
    expect(logs.at(-1)).toBe(`The agent can read, edit, move and delete files in its own worktree, commit there, read pull requests, issues and runs with gh, and run: npm test, git push -u origin HEAD. ${scriptSentence}`);

    expect(await add('with-gh', edit(['gh pr create --fill']))).toBe(0);
    expect(logs.at(-1)).toContain(scriptSentence);
  });

  it('prints no edit notice for read access', async () => {
    expect(await add('reader', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    expect(logs.some((line) => line.includes('The agent can'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses an edit rule when git is older than 2.31, with the reason, and saves nothing', async () => {
    const repo = makeRepo('https://github.com/acme/shop.git');
    await withGitVersion('2.30.2', async () => {
      expect(await add('edit-old-git', addOptions({ new: true, maxUsd: '1', access: 'edit', cwd: repo }))).toBe(1);
    });
    expect(errors.at(-1)).toContain('git 2.30.2 is older than 2.31: an edit session cannot turn git hooks off');
    expect(existsSync(file)).toBe(false);
  });

  it('turns a rule on and starts the watcher that runs it', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    const spawnStub = vi.fn((_argv: string[]) => livePid);
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps({ spawn: spawnStub }))).toBe(0);
    expect(logs.at(-1)).toBe('rule pr-rule is on; the background watcher runs it');
    expect(spawnStub).toHaveBeenCalledTimes(1);
    expect(spawnStub.mock.calls[0][0]).toEqual(expect.arrayContaining(['event-watch', '--foreground', '--rules-only']));
    const [rule] = listRules(file).rules;
    expect(rule.enabled).toBe(true);
    expect(rule.enabledAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('enabling a rule that is already on keeps its enabledAt', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-30T10:00:00Z'));
      expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps())).toBe(0);
      vi.setSystemTime(new Date('2026-12-30T11:00:00Z'));
      expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps())).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(listRules(file).rules[0].enabledAt).toBe('2026-12-30T10:00:00.000Z');
  });

  it('enable prints the stop and the rules-only start with their switch when the watcher has no rule support', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    startBackground(['event-watch'], () => livePid);
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(1);
    expect(errors.at(-1)).toBe('event-watch runs without rule support. Restart it: run: OMC_EVENT_WATCH=1 omc event-watch stop, then run: OMC_EVENT_WATCH=1 omc event-watch start --rules-only.');
  });

  it('refuses to enable an unknown rule', async () => {
    expect(await runEventRules({ action: 'enable', name: 'nope' }, deps())).toBe(1);
    expect(errors.at(-1)).toBe('no rule named nope');
  });

  it('lists one line per rule with its state, target and runs today', async () => {
    const repo = makeRepo();
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: repo, pr: '12' }))).toBe(0);
    expect(await add('ci-rule', addOptions({ on: 'ci-passed', new: true, maxUsd: '1', cwd: repo, author: 'alice', branch: 'main' }))).toBe(0);
    expect(await runEventRules({ action: 'enable', name: 'ci-rule' }, deps())).toBe(0);
    logs.length = 0;
    expect(await runEventRules({ action: 'list' }, deps({ env: {} }))).toBe(0);
    expect(logs).toEqual([
      `pr-rule  off  acme/shop  pr-merged  pr #12  new in ${repo}, read  runs today 0`,
      `ci-rule  on  acme/shop  ci-passed  author alice, branch main  new in ${repo}, read  runs today 0`,
    ]);
  });

  it('counts runs today by rule id, including a run that may have started', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    const [rule] = listRules(file).rules;
    const at = new Date().toISOString();
    const rows = [
      { type: 'started', at, run: 'a', ruleId: rule.id, rule: 'renamed', key: 'k1', subject: '#1', title: 't', sessionId: 's1', cwd: root, worktree: null, pid: null, start: null },
      { type: 'spawning', at, run: 'b', ruleId: rule.id, rule: 'pr-rule', key: 'k2', subject: '#2' },
      { type: 'done', at, run: 'b', end: 'not-started', reason: 'cannot start claude' },
      { type: 'started', at, run: 'c', ruleId: 'other-id', rule: 'pr-rule', key: 'k3', subject: '#3', title: 't', sessionId: 's3', cwd: root, worktree: null, pid: null, start: null },
      // Renamed in the file, not closed: it counts by its id, and a count by name would miss it.
      { type: 'spawning', at, run: 'd', ruleId: rule.id, rule: 'renamed', key: 'k4', subject: '#4' },
    ];
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    writeFileSync(ruleRunsFile(), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    logs.length = 0;
    expect(await runEventRules({ action: 'list' }, deps())).toBe(0);
    expect(logs.find((line) => line.startsWith('pr-rule'))).toMatch(/runs today 2$/);
  });

  it.each([
    ['linux', 'run: OMC_EVENT_WATCH=1 omc event-watch start --rules-only'],
    ['win32', `run in cmd: set "OMC_EVENT_WATCH=1" && omc event-watch start --rules-only, or in PowerShell: $env:OMC_EVENT_WATCH='1'; omc event-watch start --rules-only`],
  ] as const)('says how to start the watcher on %s when an enabled rule has none running', async (platform, hint) => {
    const repo = makeRepo();
    expect(await add('ci-rule', addOptions({ on: 'ci-passed', new: true, maxUsd: '1', cwd: repo }))).toBe(0);
    expect(await runEventRules({ action: 'enable', name: 'ci-rule' }, deps())).toBe(0);
    rmSync(eventWatchDaemonFile(), { force: true });
    logs.length = 0;
    expect(await runEventRules({ action: 'list' }, deps({ platform }))).toBe(0);
    expect(logs).toEqual([
      `ci-rule  on  acme/shop  ci-passed  any  new in ${repo}, read  runs today 0`,
      `  watcher: not running, ${hint}`,
    ]);
  });

  it('lists an unreadable entry by name with its reason', async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(file, JSON.stringify({ rules: [{ name: 'broken', repo: 'acme/shop' }] }));
    expect(await runEventRules({ action: 'list' }, deps())).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^unreadable  broken: \S/);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a read error of the rules file as that error, not as invalid JSON', async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(file, JSON.stringify({ rules: [] }));
    chmodSync(file, 0o000);
    try {
      expect(await runEventRules({ action: 'list' }, deps())).toBe(1);
      expect(errors.at(-1)).toContain('EACCES');
      expect(errors.at(-1)).not.toContain('not valid JSON');
    } finally {
      chmodSync(file, 0o600);
    }
  });

  it('lists each rule with its runs today unknown when the run journal cannot be read', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    mkdirSync(ruleRunsFile(), { recursive: true });
    logs.length = 0;
    expect(await runEventRules({ action: 'list' }, deps())).toBe(0);
    expect(logs.find((line) => line.startsWith('pr-rule'))).toMatch(/runs today unknown$/);
    expect(errors).toHaveLength(1);
    expect(errors[0].startsWith(`cannot read ${ruleRunsFile()}: `)).toBe(true);
    expect(errors[0].endsWith('; no rule session starts until it can be read')).toBe(true);
  });

  it('says so when the file holds no rules', async () => {
    expect(await runEventRules({ action: 'list' }, deps())).toBe(0);
    expect(logs).toEqual([
      'No event rules yet. Add one with: omc event-rules add <name> --repo <owner/repo> --on <event> --prompt <text> --new --max-usd <n>',
    ]);
  });

  it('turns a rule off and clears enabledAt', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps())).toBe(0);
    logs.length = 0;
    expect(await runEventRules({ action: 'disable', name: 'pr-rule' }, deps())).toBe(0);
    expect(logs).toEqual(['rule pr-rule is off', `the rules-only watcher (pid ${livePid}) is stopped: no rule is on`]);
    const [rule] = listRules(file).rules;
    expect(rule.enabled).toBe(false);
    expect(rule).not.toHaveProperty('enabledAt');
  });

  it('removes a rule, including an unreadable one by name', async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(file, JSON.stringify({ rules: [{ name: 'broken', repo: 'acme/shop' }] }));
    expect(await runEventRules({ action: 'remove', name: 'broken' }, deps())).toBe(0);
    expect(logs.at(-1)).toBe('rule broken removed');
    expect(listRules(file)).toEqual({ rules: [], unreadable: [] });
  });

  it('registers the seven subcommands', () => {
    expect(eventRulesCommand().commands.map((command) => command.name())).toEqual(['add', 'test', 'enable', 'runs', 'list', 'disable', 'remove']);
  });
});

describe('omc event-rules disable and remove stop the rules-only watcher', () => {
  /** Writes rule-runs.jsonl under OMC_HOME, one row per entry. */
  function writeRuleRows(rows: object[]): void {
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    writeFileSync(ruleRunsFile(), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  }

  /** A started row of pr-rule. Its pid is the live child, so a stop of the session would signal only the child. */
  function startedRow(run: string, at: string): object {
    return { type: 'started', at, run, ruleId: 'pr-rule-id', rule: 'pr-rule', key: `k-${run}`, subject: '#12', title: 'Change 12', sessionId: 'sess-7', cwd: root, worktree: null, pid: livePid, start: null };
  }

  /** Saves pr-rule and turns it on: the enable starts the rules-only watcher on the live child. */
  async function enabledRule(): Promise<void> {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps())).toBe(0);
    logs.length = 0;
  }

  it.each(['disable', 'remove'] as const)('stops the rules-only watcher when %s leaves no rule on', async (action) => {
    await enabledRule();
    expect(await runEventRules({ action, name: 'pr-rule' }, deps())).toBe(0);
    expect(logs).toEqual([
      action === 'disable' ? 'rule pr-rule is off' : 'rule pr-rule removed',
      `the rules-only watcher (pid ${livePid}) is stopped: no rule is on`,
    ]);
    expect(runningDaemon()).toBeNull();
  });

  it.each(['disable', 'remove'] as const)('keeps the rules-only watcher on %s while a session an earlier watcher left runs', async (action) => {
    await enabledRule();
    // Opened before this watcher started: an earlier watcher left it, and this one took it over.
    writeRuleRows([startedRow('taken', new Date(Date.now() - 60_000).toISOString())]);
    expect(await runEventRules({ action, name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(0);
    expect(logs.at(-1)).toBe(`the rules-only watcher (pid ${livePid}) stays while its rule session runs; then run: OMC_EVENT_WATCH=1 omc event-watch stop`);
    expect(runningDaemon()?.pid).toBe(livePid);
    expect(isProcessAlive(livePid)).toBe(true);
  });

  it('stops the watcher when the only session it left has its done row', async () => {
    await enabledRule();
    const at = new Date(Date.now() - 60_000).toISOString();
    writeRuleRows([startedRow('closed', at), { type: 'done', at, run: 'closed', end: 'ok', reason: null }]);
    expect(await runEventRules({ action: 'disable', name: 'pr-rule' }, deps())).toBe(0);
    expect(logs.at(-1)).toBe(`the rules-only watcher (pid ${livePid}) is stopped: no rule is on`);
    expect(runningDaemon()).toBeNull();
  });

  it.each([
    ['linux', 'run: OMC_EVENT_WATCH=1 omc event-watch stop'],
    ['win32', `run in cmd: set "OMC_EVENT_WATCH=1" && omc event-watch stop, or in PowerShell: $env:OMC_EVENT_WATCH='1'; omc event-watch stop`],
  ] as const)('prints the stop command for %s', async (platform, hint) => {
    await enabledRule();
    writeRuleRows([startedRow('taken', new Date(Date.now() - 60_000).toISOString())]);
    expect(await runEventRules({ action: 'disable', name: 'pr-rule' }, deps({ platform }))).toBe(0);
    expect(logs.at(-1)).toBe(`the rules-only watcher (pid ${livePid}) stays while its rule session runs; then ${hint}`);
  });

  it.each(['disable', 'remove'] as const)('keeps the rules-only watcher and says so on %s when the run journal cannot be read', async (action) => {
    await enabledRule();
    mkdirSync(ruleRunsFile(), { recursive: true });
    expect(await runEventRules({ action, name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(0);
    expect(logs).toEqual([action === 'disable' ? 'rule pr-rule is off' : 'rule pr-rule removed']);
    expect(listRules(file).rules.some((rule) => rule.enabled)).toBe(false);
    expect(errors).toHaveLength(2);
    expect(errors[0].startsWith(`the rules-only watcher (pid ${livePid}) stays: cannot read ${ruleRunsFile()} to rule out a running rule session (`)).toBe(true);
    expect(errors[1]).toBe('once no session runs, run: OMC_EVENT_WATCH=1 omc event-watch stop');
    expect(runningDaemon()?.pid).toBe(livePid);
    expect(isProcessAlive(livePid)).toBe(true);
  });

  it('says the watcher still runs when its SIGTERM fails, and prints the stop command', async () => {
    await enabledRule();
    const realKill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (signal === 'SIGTERM') throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      return realKill(pid, signal);
    });
    expect(await runEventRules({ action: 'disable', name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(0);
    expect(errors).toEqual([
      `the rules-only watcher (pid ${livePid}) is still running: kill EPERM`,
      'then run: OMC_EVENT_WATCH=1 omc event-watch stop',
    ]);
    expect(runningDaemon()?.pid).toBe(livePid);
  });

  it.each(['disable', 'remove'] as const)('leaves a watcher that also runs the watchers alone on %s', async (action) => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    startBackground(['event-watch'], () => livePid, { rules: 'with-watch' });
    logs.length = 0;
    expect(await runEventRules({ action, name: 'pr-rule' }, deps())).toBe(0);
    expect(logs).toEqual([action === 'disable' ? 'rule pr-rule is off' : 'rule pr-rule removed']);
    expect(runningDaemon()?.pid).toBe(livePid);
    expect(isProcessAlive(livePid)).toBe(true);
  });
});

describe('omc event-rules runs', () => {
  /** Writes rule-runs.jsonl under OMC_HOME, one row per entry. */
  function writeRows(rows: object[]): void {
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    writeFileSync(ruleRunsFile(), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  }

  /** A started row of a run of pr-rule, whose session is in `worktree`. */
  function runRow(run: string, ruleId: string, worktree: string, at: string): object {
    return { type: 'started', at, run, ruleId, rule: 'pr-rule', key: `k-${run}`, title: 'Change 12', subject: '#12', sessionId: 'sess-9', cwd: root, worktree, pid: null, start: null };
  }

  it('shows one line for each kind of row in time order, and leaves a cancelled run out', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    const [rule] = listRules(file).rules;
    const base = Date.now() - 10 * 60_000;
    const at = (minute: number): string => new Date(base + minute * 60_000).toISOString();
    const ev = { ruleId: rule.id, rule: 'pr-rule' };
    const watcher = { pid: livePid, start: null };
    writeRows([
      { type: 'copying', at: at(0), run: 'copy', watcher, key: 'k11', subject: '#11', ...ev },
      { type: 'expired', at: at(1), key: 'k12', subject: '#12', ...ev },
      { type: 'copying', at: at(2), run: 'cancelled', watcher, key: 'k13', subject: '#13', ...ev },
      { type: 'done', at: at(3), run: 'cancelled', end: 'cancelled', reason: 'stopped' },
      { type: 'copying', at: at(4), run: 'refused', watcher, key: 'k14', subject: '#14', ...ev },
      { type: 'done', at: at(5), run: 'refused', end: 'not-started', reason: 'cannot start claude' },
      { type: 'started', at: at(6), run: 'ok', key: 'k15', subject: '#15', title: 'Change 15', sessionId: 'sess-9', cwd: root, worktree: null, pid: null, start: null, ...ev },
      { type: 'done', at: at(7), run: 'ok', end: 'ok', reason: null, costUsd: 0.12 },
      { type: 'gap', at: at(8), repo: 'acme/shop', from: at(0), to: at(1) },
      { type: 'gap', at: at(8), repo: 'acme/other', from: at(0), to: at(1) },
      { type: 'truncated', at: at(9), repo: 'acme/shop', kind: 'pr-merged' },
    ]);
    logs.length = 0;
    expect(await runEventRules({ action: 'runs' }, deps({ platform: 'linux' }))).toBe(0);
    const gapText = `  Events between ${localStamp(at(0))} and ${localStamp(at(1))} were not read. Matching events of that time start no rule session.`;
    expect(logs).toEqual([
      `${localStamp(at(0))}  pr-rule  #11`,
      '  preparing the copy',
      `${localStamp(at(1))}  pr-rule  #12  expired after 24 h without a session`,
      `${localStamp(at(4))}  pr-rule  #14  failed to start: cannot start claude`,
      `${localStamp(at(6))}  pr-rule  #15  Change 15`,
      '  ok, $0.12',
      `  cd '${root}' && claude --resume sess-9`,
      `${localStamp(at(8))}  acme/shop  events not read`,
      gapText,
      `${localStamp(at(8))}  acme/other  events not read`,
      gapText,
      `${localStamp(at(9))}  acme/shop  pr-merged`,
      '  More events than one read can hold; older ones were skipped.',
    ]);
  });

  it('shows a run left open as unknown after its limit, and a run whose claude is starting', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    const [rule] = listRules(file).rules;
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const at = new Date().toISOString();
    const ev = { ruleId: rule.id, rule: 'pr-rule' };
    writeRows([
      { type: 'started', at: old, run: 'stale', key: 'k20', subject: '#20', title: 'Change 20', sessionId: 'sess-8', cwd: root, worktree: null, pid: null, start: null, ...ev },
      { type: 'spawning', at, run: 'lost', key: 'k21', subject: '#21', ...ev },
      { type: 'done', at, run: 'lost', end: 'unknown', reason: 'may not have started; it is not run again' },
      { type: 'spawning', at, run: 'now', key: 'k22', subject: '#22', ...ev },
    ]);
    logs.length = 0;
    expect(await runEventRules({ action: 'runs', name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(0);
    expect(logs).toEqual([
      `${localStamp(old)}  pr-rule  #20  Change 20`,
      '  unknown: no watcher has closed it',
      `  cd '${root}' && claude --resume sess-8`,
      `${localStamp(at)}  pr-rule  #21`,
      '  unknown: may not have started; it is not run again',
      `${localStamp(at)}  pr-rule  #22`,
      '  starting claude',
    ]);
  });

  it('shows a rule only its own expiries and unwritten messages, and the reads of its own repository', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    const [rule] = listRules(file).rules;
    const at = new Date().toISOString();
    writeRows([
      { type: 'expired', at, ruleId: 'other-id', rule: 'pr-rule', key: 'k1', subject: '#12' },
      { type: 'undelivered', at, ruleId: 'other-id', rule: 'pr-rule', key: 'k2', subject: '#13', reason: 'other inbox is not valid JSON' },
      { type: 'gap', at, repo: 'acme/other', from: at, to: at },
      { type: 'truncated', at, repo: 'acme/other', kind: 'pr-merged' },
      { type: 'gap', at, repo: 'acme/shop', from: at, to: at },
      { type: 'undelivered', at, ruleId: rule.id, rule: 'pr-rule', key: 'k3', subject: '#14', reason: 'inbox is not valid JSON' },
    ]);
    logs.length = 0;
    expect(await runEventRules({ action: 'runs', name: 'pr-rule' }, deps())).toBe(0);
    expect(logs).toEqual([
      `${localStamp(at)}  acme/shop  events not read`,
      `  Events between ${localStamp(at)} and ${localStamp(at)} were not read. Matching events of that time start no rule session.`,
      `${localStamp(at)}  pr-rule  #14  message not written to its session`,
      '  inbox is not valid JSON',
    ]);
  });

  it('gives a directory that cmd or PowerShell expands one complete line per shell', async () => {
    expect(await add('pr-rule', addOptions({ new: true, maxUsd: '1', cwd: makeRepo() }))).toBe(0);
    const [rule] = listRules(file).rules;
    const at = new Date().toISOString();
    writeRows([runRow('plain', rule.id, 'C:\\repo', at), runRow('odd', rule.id, "C:\\it's$b", at)]);
    logs.length = 0;
    expect(await runEventRules({ action: 'runs', name: 'pr-rule' }, deps({ platform: 'win32' }))).toBe(0);
    expect(logs).toEqual([
      `${localStamp(at)}  pr-rule  #12  Change 12`,
      '  running',
      '  pushd "C:\\repo"',
      '  claude --resume sess-9',
      `${localStamp(at)}  pr-rule  #12  Change 12`,
      '  running',
      '  cmd: pushd "C:\\it\'s$b" && claude --resume sess-9',
      "  PowerShell: Push-Location -LiteralPath 'C:\\it''s$b'; claude --resume sess-9",
    ]);
  });
});

describe('omc event-rules test', () => {
  it('lists the events the rule would start, newest first, and writes nothing', async () => {
    expect(await add('alice-merges', addOptions({ session: 'sess-1', author: 'alice' }))).toBe(0);
    const before = snapshot(state);
    logs.length = 0;
    const gh = fakeGh({
      pulls: [
        pull(11, 'Old change', 'carol', '2026-12-28T09:00:00Z'),
        pull(12, 'Fix parser', 'alice', '2026-12-29T09:00:00Z'),
        pull(13, 'Bump deps', 'bob', '2026-12-30T13:02:00Z'),
      ],
    });
    expect(await runEventRules({ action: 'test', name: 'alice-merges' }, deps({ gh }))).toBe(0);
    expect(logs).toEqual([
      `skipped    ${localStamp('2026-12-30T13:02:00Z')}  #13 Bump deps  (bob)  author is bob, not alice`,
      `would run  ${localStamp('2026-12-29T09:00:00Z')}  #12 Fix parser  (alice)`,
      `skipped    ${localStamp('2026-12-28T09:00:00Z')}  #11 Old change  (carol)  author is carol, not alice`,
      '1 of 3 recent events match.',
    ]);
    expect(snapshot(state)).toBe(before);
  });

  it('reads one page per kind with no time bound', async () => {
    expect(await add('alice-merges', addOptions({ session: 'sess-1' }))).toBe(0);
    await runEventRules({ action: 'test', name: 'alice-merges' }, deps({ gh: fakeGh({ pulls: [] }) }));
    expect(ghCalls).toHaveLength(1);
    expect(ghCalls[0][1]).toBe('repos/acme/shop/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1');
  });

  it('shows control characters in a title escaped, not as terminal codes', async () => {
    expect(await add('esc', addOptions({ session: 'sess-1' }))).toBe(0);
    logs.length = 0;
    const gh = fakeGh({ pulls: [pull(12, 'Fix\u001b[31m parser', 'alice', '2026-12-29T09:00:00Z')] });
    expect(await runEventRules({ action: 'test', name: 'esc' }, deps({ gh }))).toBe(0);
    expect(logs[0]).toContain('#12 Fix\\x1b[31m parser');
    expect(logs.join('\n')).not.toContain('\u001b');
  });

  it('says so when no recent event matches', async () => {
    expect(await add('nobody', addOptions({ session: 'sess-1', author: 'nobody' }))).toBe(0);
    logs.length = 0;
    const gh = fakeGh({ pulls: [pull(12, 'Fix parser', 'alice', '2026-12-29T09:00:00Z')] });
    expect(await runEventRules({ action: 'test', name: 'nobody' }, deps({ gh }))).toBe(0);
    expect(logs.at(-1)).toBe('No recent event matches. Check the filter before you turn the rule on.');
  });

  it('counts only the 20 newest completed CI groups and asks GraphQL once for each', async () => {
    expect(await add('ci-alice', addOptions({ session: 'sess-1', on: 'ci-passed', author: 'alice' }))).toBe(0);
    const before = snapshot(state);
    logs.length = 0;
    const runs = Array.from({ length: 25 }, (_, i) => ciRun(
      String(i).padStart(40, 'a'),
      i === 0 ? 'alice' : 'bob',
      new Date(Date.parse('2026-12-28T10:00:00Z') - i * 60_000).toISOString(),
    ));
    expect(await runEventRules({ action: 'test', name: 'ci-alice' }, deps({ gh: fakeGh({ runs }) }))).toBe(0);
    expect(logs).toHaveLength(21);
    expect(logs.at(-1)).toBe('1 of 20 recent events match.');
    expect(ghCalls.filter((args) => args.join(' ').includes('graphql'))).toHaveLength(20);
    expect(snapshot(state)).toBe(before);
  });

  it('does not count a CI group that is still pending', async () => {
    expect(await add('ci-alice', addOptions({ session: 'sess-1', on: 'ci-passed', author: 'alice' }))).toBe(0);
    logs.length = 0;
    const runs = Array.from({ length: 25 }, (_, i) => ciRun(
      String(i).padStart(40, 'a'),
      i === 0 ? 'alice' : 'bob',
      new Date(Date.parse('2026-12-28T10:00:00Z') - i * 60_000).toISOString(),
    ));
    const gh = fakeGh({ runs, rollup: { [String(0).padStart(40, 'a')]: 'PENDING' } });
    expect(await runEventRules({ action: 'test', name: 'ci-alice' }, deps({ gh }))).toBe(0);
    expect(logs.at(-1)).toBe('No recent event matches. Check the filter before you turn the rule on.');
    expect(logs.some((line) => line.startsWith('would run'))).toBe(false);
  });

  it.each([
    ['gh is not logged in: run gh auth login (--gh needs it)', 'gh is not logged in: run gh auth login'],
    ['gh is not installed or not on PATH (--gh needs the gh CLI)', 'gh is not installed or not on PATH'],
  ])('refuses without gh access and calls no gh: %s', async (problem, shown) => {
    expect(await add('pr-rule', addOptions({ session: 'sess-1' }))).toBe(0);
    expect(await runEventRules({ action: 'test', name: 'pr-rule' }, deps({ checkGh: () => problem }))).toBe(1);
    expect(errors.at(-1)).toBe(shown);
    expect(ghCalls).toEqual([]);
  });

  it('reports a failed read with the gh message and writes nothing', async () => {
    expect(await add('pr-rule', addOptions({ session: 'sess-1' }))).toBe(0);
    const before = snapshot(state);
    expect(await runEventRules({ action: 'test', name: 'pr-rule' }, deps({ gh: fakeGh({}, 'HTTP 500') }))).toBe(1);
    expect(errors.at(-1)).toContain('cannot read acme/shop: gh api repos/acme/shop/pulls');
    expect(errors.at(-1)).toContain('HTTP 500');
    expect(snapshot(state)).toBe(before);
  });

  it('explains why an unreadable rule cannot be tested', async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(file, JSON.stringify({ rules: [{ name: 'broken', repo: 'acme/shop' }] }));
    expect(await runEventRules({ action: 'test', name: 'broken' }, deps())).toBe(1);
    expect(errors.at(-1)).toMatch(/^rule broken is unreadable: \S/);
    expect(ghCalls).toEqual([]);
  });
});

function localStamp(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
