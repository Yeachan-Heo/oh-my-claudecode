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
// a coordinated session runs them. The test answers through the tools, as a controller would.
const GATE = join(process.cwd(), 'scripts', 'coordinator-gate.mjs');
const KEY = 'gate-test-key';
const CALL = { mutations: true };
let omcHome: string;
const saved: Record<string, string | undefined> = {};

interface GateRun {
  code: number | null;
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
  const run: GateRun = { code: null, stdout: '', done: new Promise((resolve) => child.on('exit', (code) => resolve(code))) };
  void run.done.then((code) => { run.code = code; run.stdout = stdout; });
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

beforeAll(() => {
  omcHome = mkdtempSync(join(tmpdir(), 'coordinator-gates-'));
  saved.OMC_HOME = process.env.OMC_HOME;
  process.env.OMC_HOME = omcHome;
});

beforeEach(() => {
  rmSync(coordinatorStateDir(), { recursive: true, force: true });
});

afterAll(() => {
  if (saved.OMC_HOME === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = saved.OMC_HOME;
  rmSync(omcHome, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('question gate (AskUserQuestion)', () => {
  it('records the question, then allows it with the answer the controller submits', async () => {
    const run = runGate('question', questionInput());
    await wait(150);
    const asked = latest('question');
    expect(asked).toMatchObject({ type: 'question' });
    const id = String(asked?.id);
    const answered = await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Which?': 'A' } }, CALL);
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
    await wait(150);
    const id = String(latest('question')?.id);
    expect(await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Pick one?': 'Z' } }, CALL)).toMatchObject({ error: { code: 'invalid_option' } });
    expect(await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Pick one?': 'B' } }, CALL)).toMatchObject({ ok: true });
    expect(await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Pick one?': 'A' } }, CALL)).toMatchObject({ error: { code: 'already_resolved' } });
    await run.done;
  });

  it('with no answer before its deadline the gate exits 0 without a decision, and a late answer is question_expired', async () => {
    const run = runGate('question', questionInput('Late?'), { OMC_COORDINATOR_GATE_DEADLINE_MS: '300' });
    const code = await run.done;
    expect(code).toBe(0);
    expect(run.stdout).toBe('');
    const id = String(latest('question_expired')?.id ?? latest('question')?.id);
    expect(latest('question_expired')).toBeDefined();
    expect(await callCoordinatorTool('submit_answer', { question_id: id, answers: { 'Late?': 'A' } }, CALL)).toMatchObject({ error: { code: 'question_expired' } });
  });

  it('list_questions shows only the open questions', async () => {
    const run = runGate('question', questionInput('Open?'));
    await wait(150);
    const listed = await callCoordinatorTool('list_questions', { session: KEY }, CALL);
    expect(listed).toMatchObject({ ok: true });
    const questions = (listed as { data: { questions: Array<{ question_id: string }> } }).data.questions;
    expect(questions.length).toBeGreaterThan(0);
    await callCoordinatorTool('submit_answer', { question_id: questions[0].question_id, answers: { 'Open?': 'A' } }, CALL);
    await run.done;
    const after = await callCoordinatorTool('list_questions', { session: KEY }, CALL);
    expect((after as { data: { questions: unknown[] } }).data.questions.length).toBe(questions.length - 1);
  });
});

describe('permission gate (PermissionRequest)', () => {
  it('allows the request when the controller decides allow, and writes the masked tool input to the log', async () => {
    const run = runGate('permission', permissionInput());
    await wait(150);
    const asked = latest('permission_request');
    expect(asked).toMatchObject({ type: 'permission_request', tool_name: 'Bash' });
    expect(JSON.stringify(asked)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
    expect(latest('action_needed')).toBeDefined();
    const decided = await callCoordinatorTool('decide_permission', { request_id: String(asked?.id), decision: 'allow' }, CALL);
    expect(decided).toMatchObject({ ok: true });
    await run.done;
    expect(JSON.parse(run.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  });

  it('a deny carries its message to the host', async () => {
    const run = runGate('permission', permissionInput());
    await wait(150);
    const id = String(latest('permission_request')?.id);
    await callCoordinatorTool('decide_permission', { request_id: id, decision: 'deny', message: 'not today' }, CALL);
    await run.done;
    expect(JSON.parse(run.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'not today' } } });
  });

  it('with no decision before the deadline it writes permission_expired and no decision', async () => {
    const run = runGate('permission', permissionInput(), { OMC_COORDINATOR_GATE_DEADLINE_MS: '300' });
    expect(await run.done).toBe(0);
    expect(run.stdout).toBe('');
    expect(latest('permission_expired')).toBeDefined();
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
