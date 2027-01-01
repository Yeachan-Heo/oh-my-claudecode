/**
 * Tests for the leader's mailbox readers: unread reports and open questions. Each case is read twice, by the TS reader and by
 * scripts/lib/team-mail.mjs (used by the hooks without the runtime), and both must agree.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import {
  describeUnreadMail,
  leaderAnswerCommand,
  leaderMailboxListCommand,
  leaderMarkDeliveredCommand,
  listOpenLeaderQuestions,
  messageKind,
} from '../mailbox-unread.js';
import { enqueueDispatchRequest, transitionDispatchRequest } from '../dispatch-queue.js';
import { MAILBOX_REASON_TEXT, RETRYABLE_REASONS } from '../mailbox-reasons.js';
import { absPath, TeamPaths, teamOmcRoot } from '../state-paths.js';
import * as teamMail from '../../../scripts/lib/team-mail.mjs';

const TEAM = 'alpha';
const NOW = Date.parse('2026-12-31T12:00:00.000Z');

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

/** The ISO time that is `minutes` before NOW. */
function minutesBefore(minutes: number): string {
  return new Date(NOW - minutes * 60_000).toISOString();
}

describe('mailbox readers for the leader', () => {
  let cwd: string;
  let leaderMailbox: string;
  let leaderJsonl: string;
  let omcRoot: string;
  let home: string;
  let savedHome: { HOME: string | undefined; USERPROFILE: string | undefined };

  const writeLeaderMessages = (messages: Record<string, unknown>[]): void => {
    writeJson(leaderMailbox, { worker: 'leader-fixed', messages });
  };

  const writeWorkerMessages = (worker: string, messages: Record<string, unknown>[]): void => {
    writeJson(absPath(cwd, TeamPaths.mailbox(TEAM, worker)), { worker, messages });
  };

  beforeEach(() => {
    // A temporary working directory is not a repository, so its team state lives under the home directory: give each case its own.
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-mailbox-home-')));
    savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-mailbox-unread-')));
    omcRoot = teamOmcRoot(cwd);
    leaderMailbox = absPath(cwd, TeamPaths.mailbox(TEAM, 'leader-fixed'));
    leaderJsonl = leaderMailbox.replace(/\.json$/, '.jsonl');
    writeJson(absPath(cwd, TeamPaths.config(TEAM)), {
      name: TEAM,
      workers: [{ name: 'worker-1' }, { name: 'worker-2' }, { name: 'worker-3' }],
    });
    const tasksDir = absPath(cwd, TeamPaths.tasks(TEAM));
    writeJson(join(tasksDir, 'task-1.json'), { id: '1', owner: 'worker-1', status: 'in_progress' });
    writeJson(join(tasksDir, 'task-2.json'), { id: '2', owner: 'worker-2', status: 'in_progress' });
    writeJson(join(tasksDir, 'task-3.json'), { id: '3', owner: 'worker-3', status: 'completed', result: 'ok', completed_at: '2026-12-31T08:00:00.000Z' });
    writeJson(join(tasksDir, 'task-4.json'), { id: '4', owner: 'worker-3', status: 'failed' });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedHome)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps the kind of a message: a valid kind, else ACK in the body makes an ack, else a report', () => {
    expect(messageKind({ kind: 'question', body: 'ACK? which branch' })).toBe('question');
    expect(messageKind({ kind: 'x', body: 'ACK received' })).toBe('ack');
    expect(messageKind({ body: 'ACKNOWLEDGED late' })).toBe('report');
    expect(messageKind({ body: 'ACK received' })).toBe('ack');
    expect(teamMail.messageKind({ kind: 'x', body: 'ACK received' })).toBe('ack');
    expect(teamMail.messageKind({ body: 'ACKNOWLEDGED late' })).toBe('report');
  });

  it('lists the one open question; the ack, the answered question and the question of a gone worker stay out', async () => {
    writeLeaderMessages([
      { message_id: 'm-ack', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'ACK: task 1 started', created_at: '2026-12-31T10:00:00.000Z' },
      { message_id: 'm-report', from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'report', body: 'Partial results', created_at: '2026-12-31T10:01:00.000Z' },
      { message_id: 'q-open', from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'question', body: 'Which branch?', created_at: '2026-12-31T10:02:00.000Z' },
      { message_id: 'q-answered', from_worker: 'worker-2', to_worker: 'leader-fixed', kind: 'question', body: 'Keep the cache?', created_at: '2026-12-31T10:03:00.000Z', answered_at: '2026-12-31T10:04:00.000Z' },
      { message_id: 'q-removed', from_worker: 'worker-9', to_worker: 'leader-fixed', kind: 'question', body: 'Hello?', created_at: '2026-12-31T10:05:00.000Z' },
      { message_id: 'q-finished', from_worker: 'worker-3', to_worker: 'leader-fixed', kind: 'question', body: 'Done, now what?', created_at: '2026-12-31T10:06:00.000Z' },
    ]);

    const open = await listOpenLeaderQuestions(TEAM, cwd);
    expect(open).toEqual([
      { messageId: 'q-open', fromWorker: 'worker-1', body: 'Which branch?', createdAt: '2026-12-31T10:02:00.000Z' },
    ]);
    expect(teamMail.openLeaderQuestions(omcRoot, TEAM)).toEqual(open);
  });

  it('lists as unread reports the report, the question of a gone worker and the question of a finished worker, oldest first', () => {
    writeLeaderMessages([
      { message_id: 'm-ack', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'ACK: task 1 started', created_at: '2026-12-31T10:00:00.000Z' },
      { message_id: 'm-report', from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'report', body: 'Partial results', created_at: '2026-12-31T10:01:00.000Z' },
      { message_id: 'q-open', from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'question', body: 'Which branch?', created_at: '2026-12-31T10:02:00.000Z' },
      { message_id: 'q-answered', from_worker: 'worker-2', to_worker: 'leader-fixed', kind: 'question', body: 'Keep the cache?', created_at: '2026-12-31T10:03:00.000Z', answered_at: '2026-12-31T10:04:00.000Z' },
      { message_id: 'q-removed', from_worker: 'worker-9', to_worker: 'leader-fixed', kind: 'question', body: 'Hello?', created_at: '2026-12-31T10:05:00.000Z' },
      { message_id: 'q-finished', from_worker: 'worker-3', to_worker: 'leader-fixed', kind: 'question', body: 'Done, now what?', created_at: '2026-12-31T10:06:00.000Z' },
    ]);

    expect(teamMail.unreadLeaderReports(omcRoot, TEAM).map((message) => message.messageId)).toEqual([
      'm-report',
      'q-removed',
      'q-finished',
    ]);
  });

  it('a delivery receipt does not close a question; only answered_at or a direct reply does', async () => {
    writeLeaderMessages([
      { message_id: 'q-receipt', from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'question', body: 'Which branch?', created_at: '2026-12-31T10:02:00.000Z', delivered_at: '2026-12-31T10:03:00.000Z' },
    ]);

    expect((await listOpenLeaderQuestions(TEAM, cwd)).map((question) => question.messageId)).toEqual(['q-receipt']);
    expect(teamMail.openLeaderQuestions(omcRoot, TEAM).map((question) => question.messageId)).toEqual(['q-receipt']);
    expect(teamMail.unreadLeaderReports(omcRoot, TEAM)).toEqual([]);
  });

  it('reads the legacy JSONL leader mailbox when there is no canonical JSON', async () => {
    const question = { message_id: 'q-legacy', from_worker: 'worker-2', to_worker: 'leader-fixed', kind: 'question', body: 'Keep the cache?', created_at: '2026-12-31T10:02:00.000Z' };
    mkdirSync(dirname(leaderJsonl), { recursive: true });
    writeFileSync(leaderJsonl, `${JSON.stringify(question)}\n`);

    expect((await listOpenLeaderQuestions(TEAM, cwd)).map((item) => item.messageId)).toEqual(['q-legacy']);
    expect(teamMail.openLeaderQuestions(omcRoot, TEAM).map((item) => item.messageId)).toEqual(['q-legacy']);
  });

  it('an unreadable leader mailbox gives an empty list, not an error', async () => {
    mkdirSync(dirname(leaderMailbox), { recursive: true });
    writeFileSync(leaderMailbox, '{not json');

    expect(await listOpenLeaderQuestions(TEAM, cwd)).toEqual([]);
    expect(teamMail.openLeaderQuestions(omcRoot, TEAM)).toEqual([]);
    expect(teamMail.unreadLeaderReports(omcRoot, TEAM)).toEqual([]);
  });

  it('lists a worker message older than five minutes with the reason its notification was refused', async () => {
    writeWorkerMessages('worker-1', [
      { message_id: 'm-1', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Run the tests', created_at: minutesBefore(12) },
    ]);
    await enqueueDispatchRequest(TEAM, {
      kind: 'mailbox',
      to_worker: 'worker-1',
      trigger_message: 'New message',
      message_id: 'm-1',
      last_reason: 'choice_dialog_open',
    }, cwd);

    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([
      'unread worker=worker-1 age=12m from=leader-fixed message_id=m-1 reason="a choice dialog is open in the pane (choice_dialog_open)" text="Run the tests"',
    ]);
  });

  it('leaves out a worker message younger than five minutes', async () => {
    writeWorkerMessages('worker-1', [
      { message_id: 'm-1', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Run the tests', created_at: minutesBefore(4) },
    ]);

    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([]);
  });

  it('lists the three oldest unread messages of a worker, oldest first, and counts the rest as more', async () => {
    writeWorkerMessages('worker-1', [
      { message_id: 'm-0', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Task 0', created_at: minutesBefore(16) },
      { message_id: 'm-1', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Task 1', created_at: minutesBefore(20) },
      { message_id: 'm-2', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Task 2', created_at: minutesBefore(18) },
      { message_id: 'm-3', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Task 3', created_at: minutesBefore(6) },
      { message_id: 'm-4', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Task 4', created_at: minutesBefore(14) },
    ]);

    const reason = 'reason="no notification was recorded"';
    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([
      `unread worker=worker-1 age=20m from=leader-fixed message_id=m-1 ${reason} text="Task 1"`,
      `unread worker=worker-1 age=18m from=leader-fixed message_id=m-2 ${reason} text="Task 2"`,
      `unread worker=worker-1 age=16m from=leader-fixed message_id=m-0 ${reason} text="Task 0"`,
      'unread worker=worker-1 more=2',
    ]);
  });

  it('shows age=unknown for a worker message whose created_at is not a date', async () => {
    writeWorkerMessages('worker-1', [
      { message_id: 'm-1', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Run', created_at: 'soon' },
    ]);

    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([
      'unread worker=worker-1 age=unknown from=leader-fixed message_id=m-1 reason="no notification was recorded" text="Run"',
    ]);
  });

  it('reads a notified request as notified, not marked read yet', async () => {
    writeWorkerMessages('worker-1', [
      { message_id: 'm-1', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Run', created_at: minutesBefore(12) },
    ]);
    const { request } = await enqueueDispatchRequest(TEAM, {
      kind: 'mailbox',
      to_worker: 'worker-1',
      trigger_message: 'New message',
      message_id: 'm-1',
      last_reason: 'choice_dialog_open',
    }, cwd);
    await transitionDispatchRequest(TEAM, request.request_id, 'pending', 'notified', {}, cwd);

    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([
      'unread worker=worker-1 age=12m from=leader-fixed message_id=m-1 reason="notified, not marked read yet" text="Run"',
    ]);
  });

  it('shows an unknown reason code alone, without a sentence', async () => {
    writeWorkerMessages('worker-1', [
      { message_id: 'm-1', from_worker: 'leader-fixed', to_worker: 'worker-1', body: 'Run', created_at: minutesBefore(12) },
    ]);
    await enqueueDispatchRequest(TEAM, {
      kind: 'mailbox',
      to_worker: 'worker-1',
      trigger_message: 'New message',
      message_id: 'm-1',
      last_reason: 'made_up_reason',
    }, cwd);

    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([
      'unread worker=worker-1 age=12m from=leader-fixed message_id=m-1 reason="made_up_reason" text="Run"',
    ]);
  });

  it('shows the body as one line of at most 60 characters without control characters', async () => {
    const body = `line one\n\tline\u0007 two ${'x'.repeat(80)}`;
    writeWorkerMessages('worker-1', [
      { message_id: 'm-1', from_worker: 'leader-fixed', to_worker: 'worker-1', body, created_at: minutesBefore(12) },
    ]);

    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([
      `unread worker=worker-1 age=12m from=leader-fixed message_id=m-1 reason="no notification was recorded" text="line one line two ${'x'.repeat(42)}"`,
    ]);
  });

  it('gives a leader its counts, the read and mark commands, and one line per open question, answered or not', async () => {
    writeLeaderMessages([
      { message_id: 'm-ack', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'ACK: task 1 started', created_at: minutesBefore(30) },
      { message_id: 'm-report', from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'report', body: 'Partial results', created_at: minutesBefore(120) },
      { message_id: 'q-open', from_worker: 'worker-2', to_worker: 'leader-fixed', kind: 'question', body: 'Keep the cache?', created_at: minutesBefore(60), delivered_at: minutesBefore(59) },
    ]);

    const lines = await describeUnreadMail(TEAM, cwd, NOW);
    expect(lines).toEqual([
      'leader_unread reports=1 questions=1 oldest=2h',
      `read: ${leaderMailboxListCommand(TEAM)}`,
      `mark handled: ${leaderMarkDeliveredCommand(TEAM, '<message_id>')}`,
      'question worker=worker-2 age=1h text="Keep the cache?"',
      ...leaderAnswerCommand(TEAM, 'worker-2').split('\n'),
    ]);
    expect(lines[1]).toMatch(/^read: (omc|node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs) team api mailbox-list --input '\{"team_name":"alpha","worker":"leader-fixed","include_delivered":false\}' --json$/);
    expect(lines[2]).toMatch(/ team api mailbox-mark-delivered --input '\{"team_name":"alpha","worker":"leader-fixed","message_id":"<message_id>"\}' --json$/);
    expect(leaderAnswerCommand(TEAM, 'worker-2')).toMatch(
      /^(omc|node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs) team api send-message --input '\{"team_name":"alpha","from_worker":"leader-fixed","to_worker":"worker-2"\}' --text-stdin body --json <<'OMC_TEXT'\n<answer>\nOMC_TEXT$/,
    );
  });

  it('gives no leader line for an ack alone or for an answered question', async () => {
    writeLeaderMessages([
      { message_id: 'm-ack', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'ACK: task 1 started', created_at: minutesBefore(30) },
      { message_id: 'q-answered', from_worker: 'worker-2', to_worker: 'leader-fixed', kind: 'question', body: 'Keep the cache?', created_at: minutesBefore(60), answered_at: minutesBefore(50) },
    ]);

    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([]);
  });

  it('drops a report with delivered_at from the status, and keeps an undelivered report', async () => {
    writeLeaderMessages([
      { message_id: 'm-delivered', from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'report', body: 'Read already', created_at: minutesBefore(120), delivered_at: minutesBefore(100) },
      { message_id: 'm-open', from_worker: 'worker-2', to_worker: 'leader-fixed', kind: 'report', body: 'Still unread', created_at: minutesBefore(45) },
    ]);

    expect(teamMail.unreadLeaderReports(omcRoot, TEAM).map((message) => message.messageId)).toEqual(['m-open']);
    expect(await describeUnreadMail(TEAM, cwd, NOW)).toEqual([
      'leader_unread reports=1 questions=0 oldest=45m',
      `read: ${leaderMailboxListCommand(TEAM)}`,
      `mark handled: ${leaderMarkDeliveredCommand(TEAM, '<message_id>')}`,
    ]);
  });

  it('retries exactly the reasons that have a sentence, except the one whose text may already be typed', () => {
    const withSentence = Object.keys(MAILBOX_REASON_TEXT)
      .filter((reason) => reason !== 'notification_delivery_uncertain')
      .sort();
    expect([...RETRYABLE_REASONS].sort()).toEqual(withSentence);
  });
});
