import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readEvents } from '../events.js';
import { updateRegistry } from '../registry.js';
import { callCoordinatorTool } from '../tools.js';
import { coordinatorStateDir } from '../paths.js';

// The approval gates run as real processes (scripts/coordinator-gate.mjs question|permission), as the --settings hook of
// a coordinated session runs them. The test answers through the tools, as a controller would. A gate process starts
// slower on a loaded machine, so the test waits for the gate's event instead of a fixed time.
const GATE = join(process.cwd(), 'scripts', 'coordinator-gate.mjs');
const KEY = 'gate-test-key';
const CALL = { mutations: true };
let omcHome: string;
let savedOmcHome: string | undefined;

interface GateRun {
  stdout: string;
  done: Promise<number | null>;
}

function runGate(mode: 'question' | 'permission', input: unknown, env: Record<string, string> = {}): GateRun {
  const child = spawn(process.execPath, [GATE, mode], {
    env: { ...process.env, OMC_COORDINATOR_SESSION_KEY: KEY, OMC_COORDINATOR_GATE_DEADLINE_MS: '5000', ...env },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  const run: GateRun = {
    get stdout() { return stdout; },
    // 'close' comes after the last stdout chunk; 'exit' can come before it.
    done: new Promise((resolve) => child.on('close', (code) => resolve(code))),
  };
  return run;
}

const questionInput = (question = 'Which?') => ({
  session_id: 'sess-gate',
  hook_event_name: 'PreToolUse',
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question, header: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] },
});

const permissionInput = () => ({
  session_id: 'sess-gate',
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'deploy --token sk-abcdefghijklmnopqrstuvwxyz123456' },
});

function latest(type: string): Record<string, unknown> | undefined {
  return readEvents(KEY, 0, 500).reverse().find((event) => event.type === type) as Record<string, unknown> | undefined;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The event of the type, once the gate process has written it (up to 15 s). */
async function until(type: string): Promise<Record<string, unknown>> {
  const end = Date.now() + 15_000;
  for (;;) {
    const found = latest(type);
    if (found) return found;
    if (Date.now() >= end) throw new Error(`no ${type} event within 15 s`);
    await wait(50);
  }
}

beforeAll(() => {
  omcHome = mkdtempSync(join(tmpdir(), 'coordinator-gates-'));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = omcHome;
});

beforeEach(() => {
  rmSync(coordinatorStateDir(), { recursive: true, force: true });
});

afterAll(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(omcHome, { recursive: true, force: true });
});

describe('question gate (AskUserQuestion)', () => {
  it('records the question, then allows it with the answer the controller submits', async () => {
    const run = runGate('question', questionInput());
    const asked = await until('question');
    expect(asked).toMatchObject({ type: 'question' });
    const answered = await callCoordinatorTool('submit_answer', { question_id: String(asked.id), answers: { 'Which?': 'A' } }, CALL);
    expect(answered).toMatchObject({ ok: true, data: { accepted: true } });
    await run.done;
    const output = JSON.parse(run.stdout) as { hookSpecificOutput: Record<string, unknown> };
    expect(output.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { questions: [expect.objectContaining({ question: 'Which?' })], answers: { 'Which?': 'A' } },
    });
  });

  it('refuses a label that is not an option, and a second answer to the same question', async () => {
    const run = runGate('question', questionInput('Pick one?'));
    const id = String((await until('question')).id);
    expect(await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Pick one?': 'Z' } }, CALL)).toMatchObject({ error: { code: 'invalid_option' } });
    expect(await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Pick one?': 'B' } }, CALL)).toMatchObject({ ok: true });
    expect(await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Pick one?': 'A' } }, CALL)).toMatchObject({ error: { code: 'already_resolved' } });
    await run.done;
  });

  it('with no answer before its deadline the gate exits 0 without a decision, and a late answer is question_expired', async () => {
    const run = runGate('question', questionInput('Late?'), { OMC_COORDINATOR_GATE_DEADLINE_MS: '300' });
    expect(await run.done).toBe(0);
    expect(run.stdout).toBe('');
    const expired = await until('question_expired');
    const id = String(expired.id);
    expect(await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Late?': 'A' } }, CALL)).toMatchObject({ error: { code: 'question_expired' } });
  });

  it('list_questions shows only the open questions', async () => {
    const run = runGate('question', questionInput('Open?'));
    await until('question');
    const listed = await callCoordinatorTool('list_questions', { session: KEY }, CALL);
    expect(listed).toMatchObject({ ok: true });
    const questions = (listed as { data: { questions: Array<{ question_id: string }> } }).data.questions;
    expect(questions).toHaveLength(1);
    await callCoordinatorTool('submit_answer', { question_id: questions[0].question_id, answers: { 'Open?': 'A' } }, CALL);
    await run.done;
    const after = await callCoordinatorTool('list_questions', { session: KEY }, CALL);
    expect((after as { data: { questions: unknown[] } }).data.questions).toHaveLength(0);
  });
});

describe('permission gate (PermissionRequest)', () => {
  it('allows the request when the controller decides allow, and writes the masked tool input to the log', async () => {
    const run = runGate('permission', permissionInput());
    const asked = await until('permission_request');
    expect(asked).toMatchObject({ type: 'permission_request', tool_name: 'Bash' });
    expect(JSON.stringify(asked)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
    await until('action_needed');
    const decided = await callCoordinatorTool('decide_permission', { request_id: String(asked.id), decision: 'allow' }, CALL);
    expect(decided).toMatchObject({ ok: true });
    await run.done;
    expect(JSON.parse(run.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  });

  it('a deny carries its message to the host', async () => {
    const run = runGate('permission', permissionInput());
    const id = String((await until('permission_request')).id);
    await callCoordinatorTool('decide_permission', { request_id: id, decision: 'deny', message: 'not today' }, CALL);
    await run.done;
    expect(JSON.parse(run.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'not today' } } });
  });

  it('with no decision before the deadline it writes permission_expired and no decision', async () => {
    const run = runGate('permission', permissionInput(), { OMC_COORDINATOR_GATE_DEADLINE_MS: '300' });
    expect(await run.done).toBe(0);
    expect(run.stdout).toBe('');
    expect(await until('permission_expired')).toBeDefined();
    expect(await callCoordinatorTool('list_permission_requests', { session: KEY }, CALL)).toMatchObject({ ok: true, data: { requests: [] } });
  });

  it('an empty input exits 0 and writes nothing', async () => {
    const run = runGate('permission', '', {});
    expect(await run.done).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('decide_permission is a change tool; without mutations it is refused', async () => {
    const refused = await callCoordinatorTool('decide_permission', { request_id: 'x', decision: 'allow' }, { mutations: false });
    expect(refused).toMatchObject({ ok: false, error: { code: 'mutations_disabled' } });
  });

  it('a registered session has no gates: its question and permission lists are empty with gates false', async () => {
    updateRegistry((entries) => ({
      entries: [...entries, { key: 'registered-gate-key', id: 'dddddddd', sessionId: 'registered-gate-key', settingsPath: null, cwd: '', idempotencyKey: null, name: 'r', profile: null, registered: true, forked: false, createdAt: '', updatedAt: '' }],
      value: undefined,
    }));
    const questions = await callCoordinatorTool('list_questions', { session: 'registered-gate-key' }, CALL);
    expect(questions).toMatchObject({ ok: true, data: { questions: [], gates: false } });
    const requests = await callCoordinatorTool('list_permission_requests', { session: 'registered-gate-key' }, CALL);
    expect(requests).toMatchObject({ ok: true, data: { requests: [], gates: false } });
  });
});
