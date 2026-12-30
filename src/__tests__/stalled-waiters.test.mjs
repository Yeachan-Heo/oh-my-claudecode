/**
 * Stalled waiters of the team loop (OMC_BG_JOBS_GATE=1): an undelivered message to the leader lists its sender, a delivered one
 * does not, the legacy mailbox shapes are read as mailbox-outstanding.ts reads them, and the notice names the command that
 * clears the entry.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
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

    expect(waiters).toEqual([expect.objectContaining({ id: 'worker-1', ageMs: 5 * 60_000, team: 'alpha', messageIds: ['m1'] })]);
    expect(stalledWaitersNotice(waiters, {})).toContain(
      `omc team api mailbox-mark-delivered --input '{"team_name":"alpha","worker":"leader-fixed","message_id":"m1"}' --json`,
    );
  });

  it('names the plugin bridge when omc is not on PATH and CLAUDE_PLUGIN_ROOT is set', () => {
    writeFileSync(
      join(mailbox, 'leader-fixed.json'),
      JSON.stringify({ messages: [{ message_id: 'm1', from_worker: 'worker-1', to_worker: 'leader-fixed', created_at: MINUTES_AGO }] }),
    );
    const env = { PATH: join(omcRoot, 'empty-bin'), CLAUDE_PLUGIN_ROOT: '/cache/plugin' };

    const notice = stalledWaitersNotice(stalledWaiters(omcRoot, SESSION, NOW), env);

    expect(notice).toContain(
      `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api mailbox-mark-delivered --input '{"team_name":"alpha","worker":"leader-fixed","message_id":"m1"}' --json`,
    );
    expect(notice).not.toContain('`omc team api');
  });

  it.skipIf(process.platform === 'win32')('names omc when it is on PATH, even with CLAUDE_PLUGIN_ROOT set', () => {
    writeFileSync(
      join(mailbox, 'leader-fixed.json'),
      JSON.stringify({ messages: [{ message_id: 'm1', from_worker: 'worker-1', to_worker: 'leader-fixed', created_at: MINUTES_AGO }] }),
    );
    const binDir = join(omcRoot, 'bin');
    mkdirSync(binDir);
    writeFileSync(join(binDir, 'omc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const env = { PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`, CLAUDE_PLUGIN_ROOT: '/cache/plugin' };

    const notice = stalledWaitersNotice(stalledWaiters(omcRoot, SESSION, NOW), env);

    expect(notice).toContain('`omc team api mailbox-mark-delivered');
  });

  it('lists every undelivered message of a sender in one entry, so each can be cleared', () => {
    writeFileSync(
      join(mailbox, 'leader-fixed.json'),
      JSON.stringify({
        messages: [
          { message_id: 'm2', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'second', created_at: new Date(NOW - 2 * 60_000).toISOString() },
          { message_id: 'm1', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'first', created_at: MINUTES_AGO },
        ],
      }),
    );

    const waiters = stalledWaiters(omcRoot, SESSION, NOW);
    const notice = stalledWaitersNotice(waiters, {});

    expect(waiters).toEqual([expect.objectContaining({ id: 'worker-1', messageIds: ['m1', 'm2'], ask: 'first' })]);
    expect(notice).toContain('it has 2 undelivered messages (ids: m1, m2)');
    expect(notice).toContain('"message_id":"<message_id>"');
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

  it('treats boolean delivered: true and empty-string alias fallbacks as delivered', () => {
    writeFileSync(
      join(mailbox, 'leader-fixed.json'),
      JSON.stringify({
        messages: [
          { message_id: 'b1', from_worker: 'worker-1', to_worker: 'leader-fixed', created_at: MINUTES_AGO, delivered: true },
          { message_id: 'b2', from_worker: 'worker-2', to_worker: 'leader-fixed', created_at: MINUTES_AGO, delivered_at: '', deliveredAt: MINUTES_AGO },
          { message_id: 'b3', from_worker: 'worker-3', to_worker: 'leader-fixed', created_at: MINUTES_AGO, delivered_at: '   ', delivered: true },
          { message_id: 'u1', from_worker: 'worker-4', to_worker: 'leader-fixed', created_at: MINUTES_AGO, delivered: false },
        ],
      }),
    );

    const waiters = stalledWaiters(omcRoot, SESSION, NOW);
    expect(waiters).toEqual([expect.objectContaining({ id: 'worker-4', messageIds: ['u1'] })]);
  });

  it('keeps only the last legacy jsonl row per message id', () => {
    const lines = [
      JSON.stringify({ message_id: 'j1', from_worker: 'worker-1', to_worker: 'leader-fixed', created_at: MINUTES_AGO }),
      JSON.stringify({ message_id: 'j1', from_worker: 'worker-1', to_worker: 'leader-fixed', created_at: MINUTES_AGO, delivered_at: new Date(NOW).toISOString() }),
      JSON.stringify({ id: 'j2', from: 'worker-2', to: 'leader-fixed', created_at: MINUTES_AGO }),
      JSON.stringify({ id: 'j2', from: 'worker-2', to: 'leader-fixed', created_at: MINUTES_AGO, delivered: true }),
      JSON.stringify({ message_id: 'j3', from_worker: 'worker-3', to_worker: 'leader-fixed', created_at: MINUTES_AGO }),
    ];
    writeFileSync(join(mailbox, 'leader-fixed.jsonl'), `${lines.join('\n')}\n`);

    const waiters = stalledWaiters(omcRoot, SESSION, NOW);
    expect(waiters).toEqual([expect.objectContaining({ id: 'worker-3', messageIds: ['j3'] })]);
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

describe('stalled waiters: who is named', () => {
  let omcRoot;
  let teamDir;

  beforeEach(() => {
    omcRoot = mkdtempSync(join(tmpdir(), 'stalled-waiters-filter-'));
    teamDir = join(omcRoot, 'state', 'team', 'alpha');
    mkdirSync(join(teamDir, 'mailbox'), { recursive: true });
    writeFileSync(join(teamDir, 'manifest.json'), JSON.stringify({ leader: { session_id: SESSION } }));
  });

  afterEach(() => {
    rmSync(omcRoot, { recursive: true, force: true });
  });

  const request = (to) => ({ message_id: 'm1', from_worker: 'worker-1', to_worker: to, body: 'ACK', created_at: MINUTES_AGO });

  it('names nobody for a team led by another session', () => {
    writeFileSync(join(teamDir, 'manifest.json'), JSON.stringify({ leader: { session_id: 'sess-other' } }));
    writeFileSync(join(teamDir, 'mailbox', 'leader-fixed.json'), JSON.stringify({ messages: [request('leader-fixed')] }));

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([]);
  });

  it('names nobody for a message addressed to a worker other than the leader', () => {
    writeFileSync(join(teamDir, 'mailbox', 'leader-fixed.json'), JSON.stringify({ messages: [request('worker-2')] }));

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([]);
  });

  it('reads an undelivered message from the legacy jsonl mailbox', () => {
    writeFileSync(join(teamDir, 'mailbox', 'leader-fixed.jsonl'), `${JSON.stringify(request('leader-fixed'))}\n`);

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([expect.objectContaining({ id: 'worker-1', messageIds: ['m1'] })]);
  });
});
