/**
 * Tests for the leader's mailbox readers: unread reports and open questions. Each case is read twice, by the TS reader and by
 * scripts/lib/team-mail.mjs (used by the hooks without the runtime), and both must agree.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { listOpenLeaderQuestions, messageKind } from '../mailbox-unread.js';
import { absPath, TeamPaths, teamOmcRoot } from '../state-paths.js';
import * as teamMail from '../../../scripts/lib/team-mail.mjs';

const TEAM = 'alpha';

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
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
});
