/**
 * Stalled waiters of the team loop (OMC_BG_JOBS_GATE=1): an undelivered message to the leader lists its sender, a delivered one
 * does not, the legacy mailbox shapes are read as mailbox-outstanding.ts reads them, and the notice names the command that
 * clears the entry.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stalledWaiters, stalledWaitersNotice } from '../../scripts/lib/stalled-waiters.mjs';

const SESSION = 'sess-1';
const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const MINUTES_AGO = new Date(NOW - 5 * 60_000).toISOString();

describe('stalled waiters', () => {
  let omcRoot;
  let mailbox;

  beforeEach(() => {
    omcRoot = mkdtempSync(join(tmpdir(), 'stalled-waiters-'));
    const teamDir = join(omcRoot, 'state', 'team', 'alpha');
    mkdirSync(join(teamDir, 'mailbox'), { recursive: true });
    writeFileSync(join(teamDir, 'manifest.json'), JSON.stringify({ leader: { session_id: SESSION } }));
    mailbox = join(teamDir, 'mailbox');
  });

  afterEach(() => {
    rmSync(omcRoot, { recursive: true, force: true });
  });

  it('lists an undelivered message to the leader, with the command that clears it', () => {
    writeFileSync(
      join(mailbox, 'leader-fixed.json'),
      JSON.stringify({ messages: [{ message_id: 'm1', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'ACK: worker-1 initialized', created_at: MINUTES_AGO }] }),
    );

    const waiters = stalledWaiters(omcRoot, SESSION, NOW);

    expect(waiters).toEqual([expect.objectContaining({ id: 'worker-1', ageMs: 5 * 60_000, team: 'alpha', messageId: 'm1' })]);
    expect(stalledWaitersNotice(waiters)).toContain(
      `omc team api mailbox-mark-delivered --input '{"team_name":"alpha","worker":"leader-fixed","message_id":"m1"}' --json`,
    );
  });

  it('does not list a message delivered under any of the runtime delivered fields', () => {
    writeFileSync(
      join(mailbox, 'leader-fixed.json'),
      JSON.stringify({
        messages: [
          { message_id: 'd1', from_worker: 'worker-1', to_worker: 'leader-fixed', created_at: MINUTES_AGO, delivered_at: MINUTES_AGO },
          { message_id: 'd2', from: 'worker-2', to: 'leader-fixed', created_at: MINUTES_AGO, deliveredAt: MINUTES_AGO },
          { message_id: 'd3', from: 'worker-3', to: 'leader-fixed', created_at: MINUTES_AGO, delivered: MINUTES_AGO },
        ],
      }),
    );

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([]);
    expect(stalledWaitersNotice([])).toBe('');
  });

  it('reads an undelivered message in the bare-array and the legacy jsonl mailbox shapes', () => {
    writeFileSync(
      join(mailbox, 'leader-fixed.json'),
      JSON.stringify([{ message_id: 'a1', from: 'worker-1', to: 'leader-fixed', created_at: MINUTES_AGO }]),
    );
    writeFileSync(
      join(mailbox, 'leader-fixed.jsonl'),
      `${JSON.stringify({ message_id: 'j1', from_worker: 'worker-2', to_worker: 'leader-fixed', created_at: MINUTES_AGO })}\n`,
    );

    const ids = stalledWaiters(omcRoot, SESSION, NOW).map((waiter) => waiter.id);

    expect(ids.sort()).toEqual(['worker-1', 'worker-2']);
  });

  it('no longer lists a sender once its message is marked delivered in the mailbox', () => {
    writeFileSync(
      join(mailbox, 'leader-fixed.json'),
      JSON.stringify({ messages: [{ message_id: 'm1', from_worker: 'worker-1', to_worker: 'leader-fixed', created_at: MINUTES_AGO, delivered_at: new Date(NOW).toISOString() }] }),
    );

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([]);
  });
});
