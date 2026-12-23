/* global process, setTimeout */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writePage } from '../hooks/wiki/storage.js';

const PACKAGE_ROOT = process.cwd();
const NODE = process.execPath;
const RECALL_SCRIPT = join(PACKAGE_ROOT, 'scripts', 'memory-recall.mjs');
const POST_SCRIPT = join(PACKAGE_ROOT, 'scripts', 'post-tool-verifier.mjs');
const PAST_PROMPT = 'jak ustaliliśmy wcześniej, jak cofnąć deploy?';
const requireBridge = createRequire(import.meta.url);
const tempDirs = [];
const children = [];
let bridge;

// A git repository of its own: the state root of a project is its .omc, so each test directory has a state root of its own.
function tempDir(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  tempDirs.push(dir);
  return dir;
}

// A page the owner approved for recall. Its summary shares no word with PAST_PROMPT, so only the selector can pick it.
function writeRollbackPage(cwd) {
  writePage(cwd, {
    filename: 'deploy-rollback.md',
    content: 'Rollback notes.',
    frontmatter: {
      title: 'Rollback', tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
      sources: [], links: [], category: 'decision', confidence: 'high', schemaVersion: 1,
      recall: true, recall_summary: 'Procedura cofnięcia wdrożenia po błędzie',
    },
  });
}

// A fake `claude` binary on the OMC_CLAUDE_CHILD_BIN seam: waits (sleeps, or until the gate file exists), then prints one JSON
// answer line, or exits with a code.
function fakeClaude(dir, { seconds = 2, ids, exitCode = 0, gate }) {
  const file = join(dir, `fake-claude-${Math.random().toString(36).slice(2)}.sh`);
  const answer = ids === undefined ? '' : `printf '%s\\n' '${JSON.stringify({ result: JSON.stringify({ ids }), is_error: false })}'`;
  const wait = gate === undefined ? `sleep ${seconds}` : `while [ ! -e '${gate}' ]; do sleep 0.05; done`;
  writeFileSync(file, `#!/bin/sh\n${wait}\n${answer}\nexit ${exitCode}\n`);
  chmodSync(file, 0o755);
  return file;
}

function asyncEnv(claudeBin) {
  return {
    OMC_MEMORY_RECALL: 'on',
    OMC_MEMORY_RECALL_DELIVERY: 'async',
    OMC_MEMORY_SELECTOR: 'model',
    OMC_CLAUDE_CHILD_BIN: claudeBin,
    OMC_RECALL_WAIT_MS: '100',
  };
}

function recallPayload(cwd, sessionId, prompt) {
  return { hook_event_name: 'UserPromptSubmit', session_id: sessionId, cwd, prompt };
}

function runHook(payload, env) {
  const started = Date.now();
  const result = spawnSync(NODE, [RECALL_SCRIPT], {
    cwd: payload.cwd,
    encoding: 'utf-8',
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
    timeout: 20_000,
  });
  return { status: result.status, stdout: result.stdout ?? '', ms: Date.now() - started };
}

function runPostTool(cwd, sessionId, env) {
  const result = spawnSync(NODE, [POST_SCRIPT], {
    cwd,
    encoding: 'utf-8',
    input: JSON.stringify({
      hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: join(cwd, 'notes.txt') },
      tool_response: 'hello', session_id: sessionId, cwd,
    }),
    env: { ...process.env, ...env },
    timeout: 20_000,
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

function additionalContextOf(stdout) {
  const text = stdout.trim();
  if (text === '') return '';
  return JSON.parse(text).hookSpecificOutput?.additionalContext ?? '';
}

async function pollUntil(check, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  return null;
}

function readHandle(cwd, sessionId) {
  const path = bridge.recallHandlePath(cwd, sessionId);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('memory recall delivered in the background (OMC_MEMORY_RECALL_DELIVERY=async)', () => {
  beforeAll(() => {
    // The hook loads dist/hooks/memory-recall-bridge.cjs, which is not in the repository: build it from the current source.
    execFileSync(NODE, [join(PACKAGE_ROOT, 'scripts', 'build-memory-recall-bridge.mjs')], {
      cwd: PACKAGE_ROOT,
      stdio: 'ignore',
      timeout: 120_000,
    });
    bridge = requireBridge(join(PACKAGE_ROOT, 'dist', 'hooks', 'memory-recall-bridge.cjs'));
  });

  afterAll(() => {
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('answers the prompt at once with the deterministic result and delivers the selector result at a later PostToolUse, once', async () => {
    const cwd = tempDir('recall-async-');
    writeRollbackPage(cwd);
    const env = asyncEnv(fakeClaude(cwd, { seconds: 2, ids: ['wiki:deploy-rollback'] }));
    const hook = runHook(recallPayload(cwd, 'async-1', PAST_PROMPT), env);
    expect(hook.status).toBe(0);
    // The hook does not wait for the worker: its own answer is the deterministic one (nothing approved shares a word).
    expect(additionalContextOf(hook.stdout)).toBe('');
    expect(hook.ms).toBeLessThan(2000);

    const delivered = await pollUntil(() => {
      const context = additionalContextOf(runPostTool(cwd, 'async-1', env).stdout);
      return context.includes('wiki:deploy-rollback') ? context : null;
    });
    expect(delivered).toContain('<recalled-memory>');
    expect(delivered).toContain('Procedura cofnięcia wdrożenia po błędzie');

    const again = additionalContextOf(runPostTool(cwd, 'async-1', env).stdout);
    expect(again).not.toContain('wiki:deploy-rollback');
  });

  it('stops the worker of the previous prompt when a new prompt starts, and its result is never delivered', async () => {
    const cwd = tempDir('recall-async-restart-');
    writeRollbackPage(cwd);
    // The first worker sleeps 60 s: it can only end early by the signal of the second prompt.
    const env = asyncEnv(fakeClaude(cwd, { seconds: 60, ids: ['wiki:deploy-rollback'] }));
    runHook(recallPayload(cwd, 'async-2', PAST_PROMPT), env);
    const firstPid = readHandle(cwd, 'async-2').pid;
    expect(firstPid).toBeGreaterThan(0);

    const second = runHook(recallPayload(cwd, 'async-2', `${PAST_PROMPT} jeszcze raz`), asyncEnv(fakeClaude(cwd, { seconds: 0, ids: [] })));
    expect(second.status).toBe(0);
    expect(readHandle(cwd, 'async-2').pid).not.toBe(firstPid);
    expect(await pollUntil(() => !alive(firstPid), 5_000)).toBeTruthy();
    // The stopped worker never settles the handle: only the second prompt's worker does.
    expect(await pollUntil(() => readHandle(cwd, 'async-2')?.settledAt)).toBeTruthy();
    expect(additionalContextOf(runPostTool(cwd, 'async-2', env).stdout)).not.toContain('wiki:deploy-rollback');
  });

  it('never signals a live process whose start identity differs from the one in the handle', async () => {
    const cwd = tempDir('recall-async-foreign-');
    writeRollbackPage(cwd);
    const foreign = spawn('sleep', ['30'], { stdio: 'ignore' });
    children.push(foreign);
    const path = bridge.recallHandlePath(cwd, 'async-3');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      runId: 'earlier', pid: foreign.pid, procStart: 'not-the-start-of-this-process',
      startedAt: new Date().toISOString(), settledAt: null, consumed: false, context: null,
    }));
    const hook = runHook(recallPayload(cwd, 'async-3', PAST_PROMPT), asyncEnv(fakeClaude(cwd, { seconds: 1, ids: [] })));
    expect(hook.status).toBe(0);
    // A child that received a signal is reaped in the event loop, and then its signal code is set. Yield the loop first.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(foreign.signalCode).toBeNull();
    expect(foreign.exitCode).toBeNull();
  });

  it.each([
    ['exits with code 1', { exitCode: 1 }],
    ['answers an id that is not in the list', { ids: ['wiki:missing-page'] }],
  ])('writes no block and one recall_failed row when the selector %s', async (_name, options) => {
    const cwd = tempDir('recall-async-failed-');
    writeRollbackPage(cwd);
    const env = asyncEnv(fakeClaude(cwd, { seconds: 0, ...options }));
    const hook = runHook(recallPayload(cwd, 'async-4', PAST_PROMPT), env);
    expect(hook.status).toBe(0);
    expect(await pollUntil(() => readHandle(cwd, 'async-4')?.settledAt)).toBeTruthy();
    expect(readHandle(cwd, 'async-4').items).toEqual([]);
    expect(additionalContextOf(runPostTool(cwd, 'async-4', env).stdout)).not.toContain('recalled-memory');
    expect(readFileSync(bridge.recallFailedLogPath(cwd), 'utf-8')).toContain('"event":"recall_failed"');
  });

  it('has the worker pid recorded before the worker starts: the worker reads its prompt only after that record', async () => {
    const cwd = tempDir('recall-async-pid-');
    const handlePath = bridge.recallHandlePath(cwd, 'pid-1');
    const marker = join(cwd, 'probe.json');
    // A probe worker: at its start it reads the handle and writes the pid it sees next to its own pid.
    const probe = join(cwd, 'probe-worker.mjs');
    writeFileSync(probe, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "let raw = '';",
      'for await (const chunk of process.stdin) raw += chunk;',
      `const handle = JSON.parse(readFileSync(${JSON.stringify(handlePath)}, 'utf-8'));`,
      `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ runId: JSON.parse(raw).runId, seenPid: handle.pid, selfPid: process.pid }));`,
    ].join('\n'));
    const runId = bridge.recallAsyncStart({ cwd, sessionId: 'pid-1', prompt: PAST_PROMPT, workerScript: probe, env: process.env });
    const seen = await pollUntil(() => {
      try {
        return JSON.parse(readFileSync(marker, 'utf-8'));
      } catch {
        return null;
      }
    });
    expect(seen.runId).toBe(runId);
    expect(seen.seenPid).toBe(seen.selfPid);
  });

  it('starts no worker for a prompt the recall does not serve: the no-recall line, a slash command, a host message', () => {
    const cwd = tempDir('recall-async-gate-');
    writeRollbackPage(cwd);
    const env = {
      ...asyncEnv(fakeClaude(cwd, { seconds: 0, ids: ['wiki:deploy-rollback'] })),
      OMC_MEMORY_RECALL_GATE: 'always',
      OMC_OFF_RECORD: '1',
    };
    for (const prompt of [`omc: no-recall ${PAST_PROMPT}`, `/memory ${PAST_PROMPT}`, `<task-notification>${PAST_PROMPT}</task-notification>`]) {
      expect(runHook(recallPayload(cwd, 'gate-1', prompt), env).status).toBe(0);
      expect(readHandle(cwd, 'gate-1')).toBeNull();
    }
  });

  it('does not count a late worker item as injected when no tool call delivers it', async () => {
    const cwd = tempDir('recall-async-late-');
    writeRollbackPage(cwd);
    runHook(recallPayload(cwd, 'late-1', PAST_PROMPT), asyncEnv(fakeClaude(cwd, { seconds: 1, ids: ['wiki:deploy-rollback'] })));
    expect(await pollUntil(() => readHandle(cwd, 'late-1')?.settledAt)).toBeTruthy();
    // The turn had no tool call, so the item was never shown. The next prompt must still receive it.
    const next = runHook(recallPayload(cwd, 'late-1', `${PAST_PROMPT} znowu`), { ...asyncEnv(fakeClaude(cwd, { seconds: 0, ids: ['wiki:deploy-rollback'] })), OMC_RECALL_WAIT_MS: '5000' });
    expect(additionalContextOf(next.stdout)).toContain('Procedura cofnięcia wdrożenia po błędzie');
  });

  it('injects a selected item once: the synchronous part and the worker agree, and PostToolUse does not repeat it', () => {
    const cwd = tempDir('recall-async-once-');
    writePage(cwd, {
      filename: 'deploy-steps.md',
      content: 'Steps.',
      frontmatter: {
        title: 'Steps', tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
        sources: [], links: [], category: 'decision', confidence: 'high', schemaVersion: 1,
        recall: true, recall_summary: 'deploy steps',
      },
    });
    const env = { ...asyncEnv(fakeClaude(cwd, { seconds: 0, ids: ['wiki:deploy-steps'] })), OMC_RECALL_WAIT_MS: '5000' };
    const hook = runHook(recallPayload(cwd, 'once-1', 'jak ustaliliśmy wcześniej, jak zrobić deploy?'), env);
    expect(hook.status).toBe(0);
    expect(additionalContextOf(hook.stdout).split('wiki:deploy-steps').length - 1).toBe(1);
    expect(additionalContextOf(runPostTool(cwd, 'once-1', env).stdout)).not.toContain('wiki:deploy-steps');
  });

  it('does not deliver an item the state already holds as injected, and delivers the other items', () => {
    const cwd = tempDir('recall-async-dedupe-');
    writePage(cwd, {
      filename: 'deploy.md',
      content: 'Deploy stary tekst.',
      frontmatter: {
        title: 'Deploy', tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
        sources: [], links: [], category: 'decision', confidence: 'high', schemaVersion: 1,
        recall: true, recall_summary: 'Deploy tylko w czwartek po 14:00',
      },
    });
    // The synchronous part of this prompt injects the page, and the state records it as injected in this turn.
    const sync = runHook(recallPayload(cwd, 'dedupe-1', 'jak ustaliliśmy wcześniej, kiedy robimy deploy?'), { OMC_MEMORY_RECALL: 'on' });
    expect(additionalContextOf(sync.stdout)).toContain('czwartek');
    // A worker that settled late left a handle with that page and with a new note.
    const handle = bridge.recallHandlePath(cwd, 'dedupe-1');
    mkdirSync(dirname(handle), { recursive: true });
    writeFileSync(handle, JSON.stringify({
      runId: 'run-dedupe', pid: null, procStart: null, startedAt: new Date().toISOString(), settledAt: new Date().toISOString(),
      items: [
        { id: 'wiki:deploy', sha256: 'stary', preview: 'Deploy stary tekst.', text: 'Deploy stary tekst.' },
        { id: 'wiki:kawa', sha256: 'nowy', preview: 'Nowa notatka o kawie.', text: 'Nowa notatka o kawie.' },
      ],
    }));
    const env = asyncEnv(fakeClaude(cwd, { seconds: 0, ids: [] }));
    const delivered = additionalContextOf(runPostTool(cwd, 'dedupe-1', env).stdout);
    expect(delivered).toContain('Nowa notatka o kawie.');
    expect(delivered).not.toContain('Deploy stary tekst.');
  });

  it('answers with the synchronous part and the worker item together when the worker settles in the wait', () => {
    const cwd = tempDir('recall-async-both-');
    writePage(cwd, {
      filename: 'deploy.md',
      content: 'Deploy notes.',
      frontmatter: {
        title: 'Deploy', tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
        sources: [], links: [], category: 'decision', confidence: 'high', schemaVersion: 1,
        recall: true, recall_summary: 'Deploy tylko w czwartek po 14:00',
      },
    });
    writeRollbackPage(cwd);
    // The synchronous part finds the deploy page; the worker, given time by the wait, selects only the rollback page.
    const env = { ...asyncEnv(fakeClaude(cwd, { seconds: 0, ids: ['wiki:deploy-rollback'] })), OMC_RECALL_WAIT_MS: '5000' };
    const hook = runHook(recallPayload(cwd, 'both-1', 'jak ustaliliśmy wcześniej, kiedy robimy deploy?'), env);
    expect(hook.status).toBe(0);
    const context = additionalContextOf(hook.stdout);
    expect(context).toContain('czwartek');
    expect(context).toContain('Procedura cofnięcia wdrożenia po błędzie');
  });

  it('leaves the delivery to the main thread: a PostToolUse of a subagent does not take it', async () => {
    const cwd = tempDir('recall-async-agent-');
    writeRollbackPage(cwd);
    // The worker waits for the gate file, which the test creates only after the prompt hook has returned: the hook never sees
    // the worker settled, whatever the speed of the machine.
    const gate = join(cwd, 'worker.gate');
    const env = asyncEnv(fakeClaude(cwd, { ids: ['wiki:deploy-rollback'], gate }));
    const hook = runHook(recallPayload(cwd, 'agent-1', PAST_PROMPT), env);
    expect(hook.status).toBe(0);
    expect(additionalContextOf(hook.stdout)).not.toContain('wiki:deploy-rollback');
    writeFileSync(gate, '');
    expect(await pollUntil(() => readHandle(cwd, 'agent-1')?.settledAt)).toBeTruthy();
    const inSubagent = spawnSync(NODE, [POST_SCRIPT], {
      cwd,
      encoding: 'utf-8',
      input: JSON.stringify({
        hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: join(cwd, 'notes.txt') },
        tool_response: 'hello', session_id: 'agent-1', agent_id: 'sub-1', cwd,
      }),
      env: { ...process.env, ...env },
      timeout: 20_000,
    });
    expect(additionalContextOf(inSubagent.stdout)).not.toContain('wiki:deploy-rollback');
    expect(additionalContextOf(runPostTool(cwd, 'agent-1', env).stdout)).toContain('wiki:deploy-rollback');
  });

  it('without the delivery switch injects the sync result and writes no handle file', () => {
    const cwd = tempDir('recall-sync-');
    writePage(cwd, {
      filename: 'deploy.md',
      content: 'Deploy notes.',
      frontmatter: {
        title: 'Deploy', tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
        sources: [], links: [], category: 'decision', confidence: 'high', schemaVersion: 1,
        recall: true, recall_summary: 'Deploy tylko w czwartek po 14:00',
      },
    });
    const hook = runHook(recallPayload(cwd, 'sync-1', 'jak ustaliliśmy wcześniej, kiedy robimy deploy?'), { OMC_MEMORY_RECALL: 'on' });
    expect(hook.status).toBe(0);
    expect(additionalContextOf(hook.stdout)).toContain('czwartek');
    expect(existsSync(bridge.recallHandlePath(cwd, 'sync-1'))).toBe(false);
  });
});
