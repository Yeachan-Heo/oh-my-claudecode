import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMessage, peekMessages } from '../features/event-rules/inbox.js';
import { addWatch, mutateRecord, readRecord } from '../features/pr-watch/store.js';

// The hook scripts import the compiled store from dist/, so this suite needs `npm run build` first.
// Every hook runs through scripts/run.cjs, as hooks.json registers it, so the exit code, stdout and stderr are the hook's own.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_STORE = join(REPO_ROOT, 'dist', 'features', 'pr-watch', 'store.js');
const RUN_CJS = join(REPO_ROOT, 'scripts', 'run.cjs');
const hook = (name: string): string => join(REPO_ROOT, 'scripts', name);
const PR = { host: 'github.com', owner: 'acme', repo: 'app', number: 12 };
const PR_URL = 'https://github.com/acme/app/pull/12';
const ENVELOPE_END = '[end of untrusted data]';
const RULE_PROMPT = 'Check the failing build now.';

interface Run { code: number | null; stdout: string; stderr: string; ms: number }

function run(script: string, env: NodeJS.ProcessEnv, stdin: string, timeoutMs = 60_000): Promise<Run> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUN_CJS, script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
    // A hook that exits before reading its payload closes the pipe: that is not a failure of the run.
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('pr-watch hooks, through run.cjs', () => {
  let base: string;
  let proj: string;
  let root: string;
  let inboxDir: string;
  let env: NodeJS.ProcessEnv;
  let wakePayload: string;

  beforeAll(() => {
    if (!existsSync(DIST_STORE)) throw new Error('dist/ is missing; build first: npm run build');
  });

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'pr-watch-hooks-')));
    proj = join(base, 'proj');
    wakePayload = JSON.stringify({ session_id: 's1', cwd: proj });
    const home = join(base, 'home');
    root = join(home, 'state', 'pr-watch');
    inboxDir = join(home, 'state', 'event-watch');
    mkdirSync(proj, { recursive: true });
    // A real workspace anchor: SessionStart takes its no-workspace path (validateCwd in session-start.mjs) for a directory
    // without a .git or .omc-workspace marker, and that path never peeks the watch events.
    execFileSync('git', ['init', '-q', proj]);
    mkdirSync(home, { recursive: true });
    env = {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      OMC_HOME: home,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      OMC_PR_WATCH: '1',
      LANG: 'C.UTF-8',
      // Keep session-start from starting the detached tool-failure stabilizer, which writes and locks
      // proj/.omc/state for 30 seconds after the hook returns and races the cleanup below.
      NODE_ENV: 'test',
      OMC_TEST_TOOL_FAILURE_STABILIZATION_MS: '0',
    };
    addWatch({ ...PR, url: PR_URL, cwd: proj, sessionId: 's1', nowMs: 1 }, root);
    setPending([{ key: 'ci_failure:abc', summary: 'PR #12 ci_failure on abc: failing checks: build' }]);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function record() {
    return readRecord(PR, root);
  }

  function setPending(events: Array<{ key: string; summary: string }>): void {
    mutateRecord(PR, (rec) => {
      rec.pending = events.map((event) => ({ kind: 'ci_failure' as const, ...event }));
    }, root);
  }

  const bash = (command: string, stdout: string, extra: Record<string, unknown> = {}): string => JSON.stringify({
    session_id: 's1',
    cwd: proj,
    tool_name: 'Bash',
    tool_input: { command },
    tool_response: { stdout, stderr: '', interrupted: false, isImage: false },
    ...extra,
  });

  it('PostToolUse adds the pending PR event as additionalContext once', async () => {
    const payload = bash('ls', 'a');
    const first = await run(hook('post-tool-verifier.mjs'), env, payload);
    expect(first.code).toBe(0);
    const context = String(JSON.parse(first.stdout).hookSpecificOutput?.additionalContext ?? '');
    expect(context).toContain('ci_failure');
    expect(context).toContain('#12');
    const second = await run(hook('post-tool-verifier.mjs'), env, payload);
    expect(second.stdout).not.toContain('ci_failure');
    expect(record()?.delivered).toHaveLength(1);
  });

  it('a PostToolUse inside a subagent leaves the event pending for the parent session', async () => {
    const inside = await run(hook('post-tool-verifier.mjs'), env, bash('ls', 'a', { agent_id: 'agent-1' }));
    expect(inside.code).toBe(0);
    expect(inside.stdout).not.toContain('ci_failure');
    expect(record()?.pending).toHaveLength(1);
    const parent = await run(hook('post-tool-verifier.mjs'), env, bash('ls', 'a'));
    expect(parent.stdout).toContain('ci_failure');
  });

  it('a team worker or a headless run leaves the PR events for the user session, at SessionStart and PostToolUse', async () => {
    const scopes = [{ ...env, OMC_TEAM_WORKER: 'worker-1' }, { ...env, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }];
    const startPayload = JSON.stringify({ session_id: 's1', cwd: proj, hook_event_name: 'SessionStart', source: 'startup' });
    for (const scoped of scopes) {
      const tool = await run(hook('post-tool-verifier.mjs'), scoped, bash('ls', 'a'));
      expect(tool.stdout).not.toContain('ci_failure');
      const start = await run(hook('session-start.mjs'), scoped, startPayload, 60_000);
      expect(start.stdout).not.toContain('ci_failure');
    }
    expect(record()?.pending).toHaveLength(1);
    expect(record()?.delivered).toHaveLength(0);
  }, 120_000);

  it('UserPromptSubmit leaves the PR events pending for a headless run (sdk-cli, session-summary)', async () => {
    const payload = JSON.stringify({ session_id: 's1', cwd: proj, prompt: 'tell me about the README' });
    for (const entrypoint of ['sdk-cli', 'session-summary']) {
      const result = await run(hook('keyword-detector.mjs'), { ...env, CLAUDE_CODE_ENTRYPOINT: entrypoint }, payload, 60_000);
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain('ci_failure');
    }
    expect(record()?.pending).toHaveLength(1);
    expect(record()?.delivered).toHaveLength(0);
  }, 120_000);

  it('the wake hook leaves the events pending and exits 0 at once for a team worker or a headless run', async () => {
    const scopes = [{ OMC_TEAM_WORKER: 'worker-1' }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, { CLAUDE_CODE_ENTRYPOINT: 'session-summary' }];
    for (const scope of scopes) {
      const result = await run(hook('pr-watch-wake.mjs'), { ...env, ...scope, OMC_PR_WATCH_WAKE_MAX_MS: '20000' }, wakePayload, 30_000);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.ms).toBeLessThan(10_000);
    }
    expect(record()?.pending).toHaveLength(1);
    expect(record()?.delivered).toHaveLength(0);
  }, 120_000);

  it('records the session own comment links only from commands that create a comment', async () => {
    const script = hook('post-tool-verifier.mjs');
    await run(script, env, bash('gh pr view 12 --json comments', `${PR_URL}#issuecomment-77\n`));
    expect(record()?.postedCommentIds).not.toContain('issuecomment-77');
    await run(script, env, bash('gh pr comment 12 --body ok', `${PR_URL}#issuecomment-78\n`));
    expect(record()?.postedCommentIds).toContain('issuecomment-78');
    await run(script, env, bash('gh api repos/acme/app/issues/12/comments -f body=ok', `${PR_URL}#issuecomment-79\n`));
    expect(record()?.postedCommentIds).toContain('issuecomment-79');
    await run(script, env, bash('gh api repos/acme/app/pulls/12/comments', `${PR_URL}#issuecomment-80\n`));
    expect(record()?.postedCommentIds).not.toContain('issuecomment-80');
    await run(script, env, bash("gh api graphql -f query='query { pullRequest(number: 12) { url } }'", `${PR_URL}#issuecomment-81\n`));
    expect(record()?.postedCommentIds).not.toContain('issuecomment-81');
    await run(script, env, bash("gh api graphql -f query='mutation { addComment(input: {subjectId: \"x\", body: \"ok\"}) { commentEdge { node { url } } } }'", `${PR_URL}#issuecomment-82\n`));
    expect(record()?.postedCommentIds).toContain('issuecomment-82');
    // A REST comment whose body contains the word graphql is still the session's own comment.
    await run(script, env, bash("gh api repos/acme/app/issues/12/comments -f body='fix graphql query'", `${PR_URL}#issuecomment-83\n`));
    expect(record()?.postedCommentIds).toContain('issuecomment-83');
  });

  it('PostToolUse wraps the event in the untrusted-data envelope when the envelope switch is on', async () => {
    const result = await run(hook('post-tool-verifier.mjs'), { ...env, OMC_UNTRUSTED_ENVELOPE: '1' }, bash('ls', 'a'));
    const context = String(JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '');
    expect(context).toContain('ci_failure');
    expect(context).toContain(ENVELOPE_END);
    expect(context.indexOf(ENVELOPE_END)).toBeGreaterThan(context.indexOf('ci_failure'));
  });

  it('UserPromptSubmit with no keyword still shows the pending PR event, once', async () => {
    const payload = JSON.stringify({ session_id: 's1', cwd: proj, prompt: 'tell me about the README' });
    const first = await run(hook('keyword-detector.mjs'), env, payload, 60_000);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('ci_failure');
    expect(record()?.delivered).toHaveLength(1);
    const second = await run(hook('keyword-detector.mjs'), env, payload, 60_000);
    expect(second.stdout).not.toContain('ci_failure');
  });

  it('SessionStart shows the pending PR event and confirms it', async () => {
    const payload = JSON.stringify({ session_id: 's1', cwd: proj, hook_event_name: 'SessionStart', source: 'startup' });
    const first = await run(hook('session-start.mjs'), env, payload, 60_000);
    expect(first.stdout).toContain('ci_failure');
    expect(record()?.pending).toHaveLength(0);
    expect(record()?.delivered).toHaveLength(1);
  }, 60_000);

  it('SessionStart shows an event larger than the inbox limit shortened, and confirms it', async () => {
    setPending([{ key: 'ci_failure:big', summary: `PR #12 big ${'z'.repeat(4500)}` }]);
    const payload = JSON.stringify({ session_id: 's1', cwd: proj, hook_event_name: 'SessionStart', source: 'startup' });
    const shown = await run(hook('session-start.mjs'), { ...env, OMC_SESSION_START_CONTEXT_BUDGET: '20000' }, payload, 60_000);
    expect(shown.stdout).toContain('event shortened to fit the delivery limit');
    expect(record()?.pending).toHaveLength(0);
    expect(record()?.delivered).toHaveLength(1);
  }, 60_000);

  it('SessionStart leaves the event pending when the context budget cannot carry it', async () => {
    const payload = JSON.stringify({ session_id: 's1', cwd: proj, hook_event_name: 'SessionStart', source: 'startup' });
    const shown = await run(hook('session-start.mjs'), { ...env, OMC_SESSION_START_CONTEXT_BUDGET: '10' }, payload, 60_000);
    expect(shown.stdout).not.toContain('ci_failure');
    expect(record()?.pending).toHaveLength(1);
    expect(record()?.delivered).toHaveLength(0);
  }, 60_000);

  it('SessionStart keeps a rule message that fits when the PR events do not, and confirms only the rule message', async () => {
    setPending([{ key: 'ci_failure:big', summary: `PR #12 big ${'z'.repeat(3000)}` }]);
    addMessage('s1', { id: 'ci-failed-big', rule: 'nudge', prompt: RULE_PROMPT, event: 'PR #12 ci-failed' }, inboxDir);
    const payload = JSON.stringify({ session_id: 's1', cwd: proj, hook_event_name: 'SessionStart', source: 'startup' });
    const shown = await run(hook('session-start.mjs'), { ...env, OMC_EVENT_WATCH: '1', OMC_SESSION_START_CONTEXT_BUDGET: '2000' }, payload, 60_000);
    expect(shown.stdout).toContain(RULE_PROMPT);
    expect(shown.stdout).not.toContain('PR #12 big');
    expect(peekMessages('s1', inboxDir)).toEqual([]);
    expect(record()?.pending).toHaveLength(1);
    expect(record()?.delivered).toHaveLength(0);
  }, 60_000);

  it('SessionStart keeps the PR events that fit when the rule message does not, and leaves the rule message queued', async () => {
    setPending([{ key: 'ci_failure:small', summary: 'PR #12 small' }]);
    addMessage('s1', { id: 'ci-failed-long', rule: 'nudge', prompt: 'p'.repeat(2500), event: 'PR #12 ci-failed' }, inboxDir);
    const payload = JSON.stringify({ session_id: 's1', cwd: proj, hook_event_name: 'SessionStart', source: 'startup' });
    const shown = await run(hook('session-start.mjs'), { ...env, OMC_EVENT_WATCH: '1', OMC_SESSION_START_CONTEXT_BUDGET: '1500' }, payload, 60_000);
    expect(shown.stdout).toContain('PR #12 small');
    expect(record()?.pending).toHaveLength(0);
    expect(record()?.delivered).toHaveLength(1);
    expect(peekMessages('s1', inboxDir)).toHaveLength(1);
  }, 60_000);

  it('the wake hook exits 2 with the event on stderr and marks it delivered', async () => {
    const result = await run(hook('pr-watch-wake.mjs'), { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '20000', OMC_UNTRUSTED_ENVELOPE: '1' }, wakePayload, 30_000);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(ENVELOPE_END);
    expect(result.stderr).toContain('[omc pr-watch]');
    expect(result.stderr).toContain('ci_failure');
    expect(result.stderr).toContain('#12');
    expect(record()?.delivered).toHaveLength(1);
  }, 40_000);

  it('the wake hook writes the events that fit in 600 bytes and leaves the rest pending in order', async () => {
    const summaries = ['A', 'B', 'C'].map((tag) => `${tag}: ${'x'.repeat(250)}`);
    setPending(summaries.map((summary, index) => ({ key: `comments:${index}`, summary })));
    const result = await run(hook('pr-watch-wake.mjs'), { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '20000' }, wakePayload, 30_000);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(summaries[1]);
    expect(result.stderr).not.toContain('C: ');
    expect(record()?.delivered.map((event) => event.summary)).toEqual(summaries.slice(0, 2));
    expect(record()?.pending.map((event) => event.summary)).toEqual([summaries[2]]);
  }, 40_000);

  it('the wake hook cuts one event longer than 600 bytes and delivers it, so the queue moves on', async () => {
    setPending([{ key: 'comments:long', summary: `L: ${'y'.repeat(900)}` }]);
    const result = await run(hook('pr-watch-wake.mjs'), { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '20000' }, wakePayload, 30_000);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('L: ');
    expect(result.stderr).not.toContain('y'.repeat(900));
    expect(result.stderr).toContain('event shortened to fit the delivery limit');
    expect(record()?.pending).toEqual([]);
    expect(record()?.delivered).toHaveLength(1);
  }, 40_000);

  it('the wake hook exits 0 at once without the switch, and at its limit with nothing pending', async () => {
    const off = await run(hook('pr-watch-wake.mjs'), { ...env, OMC_PR_WATCH: '' }, wakePayload);
    expect(off.code).toBe(0);
    expect(off.ms).toBeLessThan(5_000);
    setPending([]);
    const idle = await run(hook('pr-watch-wake.mjs'), { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '2000' }, wakePayload);
    expect(idle.code).toBe(0);
  }, 40_000);

  it('a newer waiter of the same session replaces the older one, which exits well before its own limit', async () => {
    setPending([]);
    const older = run(hook('pr-watch-wake.mjs'), { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '30000' }, wakePayload, 40_000);
    await sleep(500);
    const newer = run(hook('pr-watch-wake.mjs'), { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '4000' }, wakePayload, 40_000);
    const [first, second] = await Promise.all([older, newer]);
    expect(first.code).toBe(0);
    // Its own limit is 30 s: a waiter that is still running at 15 s was not replaced.
    expect(first.ms).toBeLessThan(15_000);
    expect(second.code).toBe(0);
  }, 60_000);
});
