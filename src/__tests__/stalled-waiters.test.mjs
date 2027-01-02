/**
 * Worker questions the team leader has not answered (persistent-mode's leader Stop): an open question names its worker and the
 * answer command, an answered or non-question message does not, and the leader's Stop is held once per question, with the null
 * cases released.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { currentProcessStartIdentity } from '../team/team-owner-epoch.js';
import { stalledWaiters, stalledWaitersNotice, teamQuestionStopReminder } from '../../scripts/lib/stalled-waiters.mjs';

// The spawned probes are observed; calls pass through to the real process.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const SESSION = 'sess-1';
const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const MINUTES_AGO = new Date(NOW - 5 * 60_000).toISOString();
const ENV_KEYS = ['OMC_TEAM_WORKER', 'OMC_TEAM_MAIL_REMINDERS'];
// A start identity of the current platform that no live process has (the runtime records the real one, team-owner-epoch.ts).
const OTHER_START_IDENTITY = process.platform === 'darwin' ? 'darwin:1:0' : `${process.platform}:1`;

function makeRoot() {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'stalled-waiters-')));
}

/** A team directory with its manifest, its config (workers) and, when given, the leader's mailbox. */
function writeTeam(omcRoot, team, { leader = SESSION, workers = ['worker-1'], messages, configExtra = {} } = {}) {
  const dir = join(omcRoot, 'state', 'team', team);
  mkdirSync(join(dir, 'mailbox'), { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ leader: { session_id: leader } }));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ workers: workers.map((name) => ({ name })), ...configExtra }));
  if (messages) writeFileSync(join(dir, 'mailbox', 'leader-fixed.json'), JSON.stringify({ messages }));
  return dir;
}

const question = (id, from, extra = {}) => ({
  message_id: id,
  from_worker: from,
  to_worker: 'leader-fixed',
  kind: 'question',
  body: `question ${id}`,
  created_at: MINUTES_AGO,
  ...extra,
});

describe('stalled waiters', () => {
  let omcRoot;

  beforeEach(() => {
    omcRoot = makeRoot();
  });

  afterEach(() => {
    rmSync(omcRoot, { recursive: true, force: true });
  });

  it('names a worker with an open question, with the answer command for its team', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });

    const waiters = stalledWaiters(omcRoot, SESSION, NOW);
    const notice = stalledWaitersNotice(waiters, {});

    expect(waiters).toEqual([
      expect.objectContaining({ id: 'worker-1', ageMs: 5 * 60_000, ask: 'question q1', team: 'alpha', messageIds: ['q1'] }),
    ]);
    expect(notice).toContain('`worker-1` in team `alpha`, for 5 min: asked "question q1". Answer with:');
    expect(notice).toContain(
      `omc team api send-message --input '{"team_name":"alpha","from_worker":"leader-fixed","to_worker":"worker-1"}' --text-stdin body --json <<'OMC_TEXT'`,
    );
    expect(notice).toContain('Only an answer closes the question.');
    expect(notice).toContain('Tell the waiter to go on without it.');
    expect(notice).not.toContain('mailbox-mark-delivered');
    expect(notice).not.toContain('mailbox-list');
  });

  it('names the plugin bridge when omc is not on PATH and CLAUDE_PLUGIN_ROOT is set', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    const env = { PATH: join(omcRoot, 'empty-bin'), CLAUDE_PLUGIN_ROOT: '/cache/plugin' };

    const notice = stalledWaitersNotice(stalledWaiters(omcRoot, SESSION, NOW), env);

    expect(notice).toContain(
      `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api send-message --input '{"team_name":"alpha","from_worker":"leader-fixed","to_worker":"worker-1"}' --text-stdin body --json <<'OMC_TEXT'`,
    );
    expect(notice).not.toContain('`omc team api');
  });

  it.skipIf(process.platform === 'win32')('names omc when it is on PATH, even with CLAUDE_PLUGIN_ROOT set', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    const binDir = join(omcRoot, 'bin');
    mkdirSync(binDir);
    writeFileSync(join(binDir, 'omc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const env = { PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`, CLAUDE_PLUGIN_ROOT: '/cache/plugin' };

    const notice = stalledWaitersNotice(stalledWaiters(omcRoot, SESSION, NOW), env);

    expect(notice).toContain('omc team api send-message --input');
  });

  it('lists every open question of a worker in one entry, with the oldest question as the ask', () => {
    writeTeam(omcRoot, 'alpha', {
      messages: [
        question('q2', 'worker-1', { body: 'second', created_at: new Date(NOW - 2 * 60_000).toISOString() }),
        question('q1', 'worker-1', { body: 'first' }),
      ],
    });

    const waiters = stalledWaiters(omcRoot, SESSION, NOW);

    expect(waiters).toEqual([expect.objectContaining({ id: 'worker-1', ask: 'first', messageIds: ['q1', 'q2'] })]);
    expect(stalledWaitersNotice(waiters, {})).toContain('(2 open questions)');
  });

  it('cuts a long question with an ellipsis and names the command that reads it in full', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1', { body: 'a'.repeat(130) })] });

    const waiters = stalledWaiters(omcRoot, SESSION, NOW);

    expect(waiters[0].ask).toBe(`${'a'.repeat(120)}…`);
    expect(stalledWaitersNotice(waiters, {})).toContain(
      `omc team api mailbox-list --input '{"team_name":"alpha","worker":"leader-fixed"}' --json`,
    );
  });

  it('drops a question once the leader has answered it', () => {
    writeTeam(omcRoot, 'alpha', {
      messages: [question('q1', 'worker-1', { answered_at: new Date(NOW).toISOString() })],
    });

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([]);
  });

  it('names nobody for reports, acks, messages to another worker, or a worker outside the team', () => {
    writeTeam(omcRoot, 'alpha', {
      messages: [
        { message_id: 'r1', from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'report', body: 'done', created_at: MINUTES_AGO },
        { message_id: 'a1', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'ACK: worker-1 initialized', created_at: MINUTES_AGO },
        question('q1', 'worker-1', { to_worker: 'worker-2' }),
        question('q2', 'outsider'),
      ],
    });

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([]);
  });

  it('names nobody for a team led by another session', () => {
    writeTeam(omcRoot, 'alpha', { leader: 'sess-other', messages: [question('q1', 'worker-1')] });

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([]);
  });

  it('takes the team leader from config.json before manifest.json', () => {
    writeTeam(omcRoot, 'alpha', { configExtra: { leader_session_id: 'sess-other' }, messages: [question('q1', 'worker-1')] });

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([]);
  });

  it('names nobody without a session id', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });

    expect(stalledWaiters(omcRoot, '', NOW)).toEqual([]);
  });

  it('keeps the open questions of every team this session leads', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    writeTeam(omcRoot, 'beta', { workers: ['worker-2'], messages: [question('q2', 'worker-2')] });

    const teams = stalledWaiters(omcRoot, SESSION, NOW).map((waiter) => waiter.team).sort();

    expect(teams).toEqual(['alpha', 'beta']);
  });

  it('reads an open question from the legacy jsonl mailbox', () => {
    const dir = writeTeam(omcRoot, 'alpha');
    writeFileSync(join(dir, 'mailbox', 'leader-fixed.jsonl'), `${JSON.stringify(question('q1', 'worker-1'))}\n`);

    expect(stalledWaiters(omcRoot, SESSION, NOW)).toEqual([expect.objectContaining({ id: 'worker-1', messageIds: ['q1'] })]);
  });

  it('returns an empty notice when nobody waits', () => {
    expect(stalledWaitersNotice([])).toBe('');
  });
});

describe('team question reminder', () => {
  let omcRoot;
  let savedEnv;

  beforeEach(() => {
    omcRoot = makeRoot();
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(omcRoot, { recursive: true, force: true });
  });

  const reminder = (data = {}, sessionId = SESSION, sessionIdRaw = SESSION) =>
    teamQuestionStopReminder(data, omcRoot, sessionId, sessionIdRaw);
  const gatePath = (sessionId = SESSION) => join(omcRoot, 'state', 'sessions', sessionId, 'team-question-gate.json');
  const waitState = (team, pid, startedAt = currentProcessStartIdentity(pid)) =>
    writeFileSync(
      join(omcRoot, 'state', 'team', team, 'wait-state.json'),
      JSON.stringify({ schema_version: 1, waiter: { token: 't', pid, process_started_at: startedAt }, reported: {} }),
    );

  it('holds the Stop once for an open question, with the answer command, and records the question', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });

    const held = reminder();

    expect(held).not.toBeNull();
    expect(held.text.startsWith('[TEAM QUESTION] These teammates are blocked on you')).toBe(true);
    expect(held.text.split('[TEAM QUESTION]')).toHaveLength(2);
    expect(held.text).toContain('team api send-message');
    expect(held.commit()).toBe(true);
    expect(JSON.parse(readFileSync(gatePath(), 'utf8'))).toEqual({ message_ids: ['q1'] });
    expect(reminder()).toBeNull();
  });

  it('asks about the new question, not the first one, once the first is shown', () => {
    const dir = writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    expect(reminder().commit()).toBe(true);

    writeFileSync(
      join(dir, 'mailbox', 'leader-fixed.json'),
      JSON.stringify({ messages: [question('q1', 'worker-1'), question('q2', 'worker-1', { body: 'second question', created_at: new Date(NOW - 60_000).toISOString() })] }),
    );
    const held = reminder();

    expect(held).not.toBeNull();
    expect(held.text).toContain('asked "second question"');
    expect(held.text).not.toContain('question q1');
  });

  it('holds the Stop again for a new question only', () => {
    const dir = writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    expect(reminder().commit()).toBe(true);

    writeFileSync(join(dir, 'mailbox', 'leader-fixed.json'), JSON.stringify({ messages: [question('q1', 'worker-1'), question('q2', 'worker-1')] }));
    const held = reminder();

    expect(held).not.toBeNull();
    expect(held.commit()).toBe(true);
    expect(JSON.parse(readFileSync(gatePath(), 'utf8'))).toEqual({ message_ids: ['q1', 'q2'] });
    expect(reminder()).toBeNull();
  });

  it('does not probe the wait when every question of the worker is shown', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    expect(reminder().commit()).toBe(true);
    waitState('alpha', process.pid);
    const kill = vi.spyOn(process, 'kill');

    try {
      expect(reminder()).toBeNull();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  it('checks the team wait once per team in one Stop, not once per waiting worker', () => {
    writeTeam(omcRoot, 'alpha', {
      workers: ['worker-1', 'worker-2'],
      messages: [question('q1', 'worker-1'), question('q2', 'worker-2')],
    });
    waitState('alpha', process.pid);
    const kill = vi.spyOn(process, 'kill');

    try {
      expect(reminder()).toBeNull();
      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith(process.pid, 0);
    } finally {
      kill.mockRestore();
    }
  });

  it('starts PowerShell by its full path on Windows when it reads a wait start identity', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    waitState('alpha', process.pid, 'win32:1');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const systemRoot = process.env.SystemRoot;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.SystemRoot = '/fake-windows';
    spawnSync.mockClear();

    try {
      reminder();
      expect(spawnSync).toHaveBeenCalledWith(
        join('/fake-windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        expect.any(Array),
        expect.objectContaining({ windowsHide: true }),
      );
    } finally {
      Object.defineProperty(process, 'platform', platform);
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
    }
  });

  it('releases the Stop when stop_hook_active is set', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });

    expect(reminder({ stop_hook_active: true })).toBeNull();
  });

  it('releases the Stop for a team worker', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    process.env.OMC_TEAM_WORKER = 'alpha/worker-1';

    expect(reminder()).toBeNull();
  });

  it('releases the Stop when OMC_TEAM_MAIL_REMINDERS is 0, and holds it otherwise', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    process.env.OMC_TEAM_MAIL_REMINDERS = '0';
    expect(reminder()).toBeNull();

    process.env.OMC_TEAM_MAIL_REMINDERS = '1';
    expect(reminder()).not.toBeNull();
  });

  it('releases the Stop without a valid session id', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });

    expect(teamQuestionStopReminder({}, omcRoot, '', '')).toBeNull();
    expect(teamQuestionStopReminder({}, omcRoot, '../escape', '../escape')).toBeNull();
    expect(teamQuestionStopReminder({}, omcRoot, '../escape', SESSION)).toBeNull();
  });

  it('holds the Stop for a session id of letters, digits, _ and -, and releases any other', () => {
    for (const id of ['Sess_1-ok', 'a']) {
      writeTeam(omcRoot, 'alpha', { leader: id, messages: [question('q1', 'worker-1')] });
      expect(reminder({}, id, id)).not.toBeNull();
    }
    for (const id of ['_sess', '-sess', '.sess', 'sess.x', 'sess x', 'sess/x']) {
      writeTeam(omcRoot, 'alpha', { leader: id, messages: [question('q1', 'worker-1')] });
      expect(reminder({}, id, id)).toBeNull();
    }
  });

  it('releases the Stop when the leader last wrote a question to the user', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });

    expect(reminder({ last_assistant_message: 'Which file should I change?\n' })).toBeNull();
    expect(reminder({ last_assistant_message: 'Answered the question.' })).not.toBeNull();
  });

  it('releases the Stop when no question is open', () => {
    writeTeam(omcRoot, 'alpha', {
      messages: [question('q1', 'worker-1', { answered_at: new Date(NOW).toISOString() })],
    });

    expect(reminder()).toBeNull();
  });

  it('releases the Stop for the team with a live omc team wait, and holds it for the other team', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    waitState('alpha', process.pid);
    expect(reminder()).toBeNull();

    writeTeam(omcRoot, 'beta', { workers: ['worker-2'], messages: [question('q2', 'worker-2')] });
    const held = reminder();

    expect(held).not.toBeNull();
    expect(held.text).toContain('in team `beta`');
    expect(held.text).not.toContain('in team `alpha`');
  });

  it('holds the Stop when the omc team wait process has exited, and names only the other team when one waits', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    writeTeam(omcRoot, 'beta', { workers: ['worker-2'], messages: [question('q2', 'worker-2')] });
    waitState('alpha', process.pid);

    const held = reminder();

    expect(held).not.toBeNull();
    expect(held.text).toContain('in team `beta`');
    expect(held.text).not.toContain('in team `alpha`');

    const exited = spawnSync(process.execPath, ['-e', '']).pid;
    waitState('alpha', exited);
    const again = reminder();
    expect(again).not.toBeNull();
    expect(again.text).toContain('in team `alpha`');
  });

  it('holds the Stop when the wait pid now belongs to another process', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    waitState('alpha', process.pid, OTHER_START_IDENTITY);

    const held = reminder();

    expect(held).not.toBeNull();
    expect(held.text).toContain('in team `alpha`');
  });

  it('holds the Stop when the wait state records no start identity', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    waitState('alpha', process.pid, null);

    expect(reminder()).not.toBeNull();
  });

  it('releases the Stop when the record of shown questions cannot be read', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    mkdirSync(join(omcRoot, 'state', 'sessions', SESSION), { recursive: true });
    writeFileSync(gatePath(), 'not json');

    expect(reminder()).toBeNull();
  });

  it('reports false from commit when the record cannot be written', () => {
    writeTeam(omcRoot, 'alpha', { messages: [question('q1', 'worker-1')] });
    // A file where the session directory belongs: the record has no directory to be written in.
    mkdirSync(join(omcRoot, 'state', 'sessions'), { recursive: true });
    writeFileSync(join(omcRoot, 'state', 'sessions', SESSION), 'x');

    const held = reminder();

    expect(held).not.toBeNull();
    expect(held.commit()).toBe(false);
  });
});
