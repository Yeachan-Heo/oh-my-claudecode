import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendCoordinatorEvent, coordinatorGatePath, writeCoordinatorFile } from '../../../scripts/lib/coordinator-events.mjs';
import { decidePermission, listPermissionRequests, listQuestions, submitAnswer } from '../gates.js';

// The gate lists and the expiry checks read the whole event log. A session with a long log (more than 500 rows) must
// still show its newest open item and must still refuse an answer to an item that expired after row 500.
const KEY = 'gate-long-log';
const FILLER_ROWS = 600;

let root: string;
let savedOmcHome: string | undefined;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-gates-log-'));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
});

afterAll(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(root, { recursive: true, force: true });
});

function fill(): void {
  for (let index = 0; index < FILLER_ROWS; index++) {
    appendCoordinatorEvent(KEY, { type: 'turn_completed', session_id: 'sess-long', last_assistant_message: 'done' });
  }
}

describe('gate lists over a long event log', () => {
  it('lists a permission request written after the 500th row', () => {
    fill();
    appendCoordinatorEvent(KEY, { type: 'permission_request', id: 'req-late', tool_name: 'Bash', tool_input: { command: 'ls' } });
    const listed = listPermissionRequests(KEY) as { requests: Array<{ request_id: string }> };
    expect(listed.requests.map((request) => request.request_id)).toContain('req-late');
  });

  it('lists a question written after the 500th row', () => {
    fill();
    appendCoordinatorEvent(KEY, { type: 'question', id: 'q-late', questions: [{ question: 'Which?', options: [{ label: 'a' }] }] });
    const listed = listQuestions(KEY) as { questions: Array<{ question_id: string }> };
    expect(listed.questions.map((question) => question.question_id)).toContain('q-late');
  });

  it('refuses an answer to a question that expired after the 500th row', () => {
    const key = 'gate-long-expired';
    appendCoordinatorEvent(key, { type: 'question', id: 'q-old', questions: [{ question: 'Which?', options: [{ label: 'a' }] }] });
    writeCoordinatorFile(coordinatorGatePath('q-old'), { id: 'q-old', key, type: 'question', questions: [{ question: 'Which?', options: [{ label: 'a' }] }] });
    for (let index = 0; index < FILLER_ROWS; index++) {
      appendCoordinatorEvent(key, { type: 'turn_completed', session_id: 'sess-long', last_assistant_message: 'done' });
    }
    appendCoordinatorEvent(key, { type: 'question_expired', id: 'q-old' });
    let caught: unknown;
    try {
      submitAnswer({ question_id: 'q-old', answers: { 'Which?': 'a' } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'question_expired' });
  });

  it('refuses a decision on a permission request that expired after the 500th row', () => {
    const key = 'gate-long-perm';
    appendCoordinatorEvent(key, { type: 'permission_request', id: 'perm-old', tool_name: 'Bash', tool_input: {} });
    writeCoordinatorFile(coordinatorGatePath('perm-old'), { id: 'perm-old', key, type: 'permission', tool_name: 'Bash', tool_input: {} });
    for (let index = 0; index < FILLER_ROWS; index++) {
      appendCoordinatorEvent(key, { type: 'turn_completed', session_id: 'sess-long', last_assistant_message: 'done' });
    }
    appendCoordinatorEvent(key, { type: 'permission_expired', id: 'perm-old' });
    let caught: unknown;
    try {
      decidePermission({ request_id: 'perm-old', decision: 'allow' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'permission_expired' });
  });
});
