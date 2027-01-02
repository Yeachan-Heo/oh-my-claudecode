import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LeaderBlockReason } from '../leader-wait-alert.js';
import type { MailboxNotificationTarget } from '../mailbox-notification-guard.js';
import { readPaneInputRecord } from '../pane-input-lock.js';
import {
  invokeDirectMailboxEffect,
  type DirectMailboxEffectDependencies,
  type DirectMailboxEffectOptions,
  type DirectMailboxEffectResult,
  type TmuxServerIdentityDependencies,
} from '../tmux-session.js';
import type { TmuxServerIdentity } from '../types.js';

// A fake pane answers the pane reads and the guarded send-keys commands. The leader draft guard is decided by the
// field the fake pane shows. Time is the fake clock: the 1 000 ms waits and the 10 minute notice cost no real time.

const supportsStrictTmuxFixture = process.platform === 'darwin' || process.platform === 'linux';
const itOnFixture = supportsStrictTmuxFixture ? it : it.skip;
const identity: TmuxServerIdentity = {
  socket_path: '/tmp/omc-leader-draft.sock',
  server_pid: 4242,
  process_started_at: process.platform === 'darwin' ? 'darwin:4242:123456' : 'linux:fixture:4242',
};
const PANE = '%9';
const MESSAGE = 'mailbox trigger';
const PREFIXED = `[OMC_TMUX_INJECT] ${MESSAGE}`;
const DRAFT = 'my draft';
const MINUTE_MS = 60_000;
const RULE = '─'.repeat(40);
/** The grey hint a Claude field shows while it is empty: a styled cursor, then faint text. */
const PLACEHOLDER = '\x1b[7mT\x1b[0m\x1b[2mry a test\x1b[0m';

const DRAFT_PENDING: DirectMailboxEffectResult = { kind: 'not_attempted', reason: 'leader_draft_pending' };
const COPY_MODE: DirectMailboxEffectResult = { kind: 'not_attempted', reason: 'pane_in_copy_mode' };
const NOT_SUBMITTED: DirectMailboxEffectResult = {
  kind: 'not_submitted',
  transport: 'tmux_send_keys',
  reason: 'notification_not_submitted',
};
const CONFIRMED_LEADER: DirectMailboxEffectResult = {
  kind: 'confirmed',
  transport: 'tmux_send_keys',
  reason: 'leader_pane_notified',
};
const CONFIRMED_WORKER: DirectMailboxEffectResult = {
  kind: 'confirmed',
  transport: 'tmux_send_keys',
  reason: 'worker_pane_notified',
};

/** How the fake pane shows its field. */
interface Scenario {
  /** Text in the field before the call. */
  field?: string;
  /** The capture carries SGR codes, as a Claude field with a cursor does. */
  styled?: boolean;
  /** The field is empty and shows the grey placeholder. */
  placeholder?: boolean;
  /** A Codex composer instead of the Claude field. */
  codex?: boolean;
  /** Text a person types right after ours, before Enter. */
  appendAfterLiteral?: string;
  /** Fake-clock ms after the pane is set up when the draft leaves the field. */
  clearDraftAtMs?: number;
}

interface PaneState {
  scenario: Scenario;
  startedAt: number;
  text: string;
  copyMode: boolean;
  enters: number;
  literals: string[];
  /** The draft has left the field; it is cleared once, not again on every screen read. */
  draftGone: boolean;
  /** Lines the pane shows above the field. A text that Enter sent stays there, as the agent shows it. */
  history: string[];
}

const pane = vi.hoisted(() => ({ state: undefined as PaneState | undefined }));

const alert = vi.hoisted(() => ({
  notify: vi.fn(async (_reason: string): Promise<void> => {}),
}));

// The notice itself is checked in leader-wait-alert.test.ts. Here the alert is counted, except in the test that runs
// the real one with no notification config.
vi.mock('../leader-wait-alert.js', () => ({
  alertBlockedLeader: (reason: string) => alert.notify(reason),
}));

const notifications = vi.hoisted(() => ({
  config: vi.fn((): null => null),
  dispatch: vi.fn(async (..._args: unknown[]) => ({ results: [] as unknown[] })),
}));

vi.mock('../../notifications/config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../notifications/config.js')>(),
  getNotificationConfig: () => notifications.config(),
}));

vi.mock('../../notifications/dispatcher.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../notifications/dispatcher.js')>(),
  dispatchNotifications: (...args: unknown[]) => notifications.dispatch(...args),
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../cli/tmux-utils.js')>(),
  tmuxExecAsync: vi.fn(async (args: string[]) => {
    if (args.includes('list-panes')) return { stdout: '%9\n', stderr: '' };
    if (args.includes('capture-pane')) return { stdout: captureScreen(), stderr: '' };
    return { stdout: '', stderr: '' };
  }),
  tmuxCmdAsync: vi.fn(async (args: string[]) => {
    if (args.includes('if-shell')) return { stdout: applyGuardedInput(args), stderr: '' };
    if (args.includes('capture-pane')) return { stdout: captureScreen(), stderr: '' };
    if (args.includes('#{pane_in_mode}')) return { stdout: `${requireState().copyMode ? '1' : '0'}\n`, stderr: '' };
    return { stdout: '4242\n', stderr: '' };
  }),
}));

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>(),
  providerRunningInPaneAsync: async () => true,
}));

function requireState(): PaneState {
  if (!pane.state) throw new Error('fake pane is not set up');
  return pane.state;
}

/** The visible screen: a Claude field between two rules, or a Codex composer. */
function captureScreen(): string {
  const state = requireState();
  if (!state.draftGone && state.scenario.clearDraftAtMs !== undefined && Date.now() - state.startedAt >= state.scenario.clearDraftAtMs) {
    state.text = '';
    state.draftGone = true;
  }
  const style = state.scenario.styled ? '\x1b[0m' : '';
  if (state.scenario.codex) return [...state.history, `› ${style}${state.text}`, ''].join('\n');
  const shown = state.text === '' && state.scenario.placeholder ? PLACEHOLDER : `${style}${state.text}`;
  return [...state.history, RULE, `❯ ${shown}`, RULE, ''].join('\n');
}

function shellWords(command: string): string[] {
  return [...command.matchAll(/'((?:[^']|'"'"')*)'/gu)]
    .map(match => (match[1] ?? '').replace(/'"'"'/gu, "'"));
}

function typeLiteral(text: string): void {
  const state = requireState();
  state.literals.push(text);
  state.text += text + (state.scenario.appendAfterLiteral ?? '');
}

function pressEnter(): void {
  const state = requireState();
  state.enters += 1;
  if (state.text !== '') state.history.push(state.text);
  state.text = '';
}

/** Plays a guarded `if-shell` command: its success branch sends the keys, then prints the marker. */
function applyGuardedInput(args: string[]): string {
  const success = args[args.indexOf('if-shell') + 2] ?? '';
  const words = shellWords(success.split('; display-message')[0] ?? '');
  if (words[0] === 'send-keys') {
    if (words.includes('-l')) typeLiteral(words.at(-1) ?? '');
    else if (words.at(-1) === 'Enter') pressEnter();
  }
  const marker = success.match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/u)?.[0];
  return marker ? `${marker}\n` : '';
}

function setupPane(scenario: Scenario = {}): PaneState {
  pane.state = {
    scenario,
    startedAt: Date.now(),
    text: scenario.field ?? '',
    copyMode: false,
    enters: 0,
    literals: [],
    draftGone: false,
    history: [],
  };
  return pane.state;
}

/** Hash of text as the pane input record stores it: whitespace removed. */
function squeezedSha256(text: string): string {
  return createHash('sha256').update(text.replace(/\s+/gu, '')).digest('hex');
}

function matchingServerIdentityDependencies(): TmuxServerIdentityDependencies {
  return {
    tmuxQuery: vi.fn(async () => ({ stdout: `${identity.server_pid}\n`, stderr: '' })),
    processIdentity: vi.fn(() => identity.process_started_at),
    processObservation: vi.fn(() => 'matching' as const),
  };
}

function dependencies(): DirectMailboxEffectDependencies & {
  sendWorker: ReturnType<typeof vi.fn>;
  sendLeader: ReturnType<typeof vi.fn>;
} {
  return {
    sendWorker: vi.fn(async () => true),
    sendLeader: vi.fn(async () => true),
    serverIdentityDependencies: matchingServerIdentityDependencies(),
  };
}

function workerTarget(): MailboxNotificationTarget {
  return {
    provider: 'tmux',
    providerTarget: 'dispatch-session:workers',
    recipient: 'worker-1',
    recipientRole: 'worker',
    paneId: PANE,
    workerIndex: 1,
    tmuxServerIdentity: identity,
  };
}

function leaderTarget(): MailboxNotificationTarget {
  return { ...workerTarget(), recipient: 'leader-fixed', recipientRole: 'leader', workerIndex: undefined };
}

/** One direct mailbox attempt on the fake clock. The transport that must stay unused is asserted here. */
async function attempt(
  message: string,
  options: DirectMailboxEffectOptions = {},
  target: MailboxNotificationTarget = leaderTarget(),
): Promise<{ result: DirectMailboxEffectResult; elapsedMs: number }> {
  const deps = dependencies();
  const started = Date.now();
  const result = await settleOnFakeClock(invokeDirectMailboxEffect(target, message, deps, options));
  expect(deps.sendWorker).not.toHaveBeenCalled();
  expect(deps.sendLeader).not.toHaveBeenCalled();
  return { result, elapsedMs: Date.now() - started };
}

/** Advances the fake clock until `work` settles. Real I/O (the lock file) gets a turn between steps. */
async function settleOnFakeClock<T>(work: Promise<T>): Promise<T> {
  let settled = false;
  void work.then(() => { settled = true; }, () => { settled = true; });
  while (!settled) {
    if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
    else await new Promise(resolve => setImmediate(resolve));
  }
  return work;
}

let omcHome = '';
let clockBase = 0;
const ENV_KEYS = ['OMC_HOME', 'OMC_NOTIFY', 'OMC_TEAM_MAIL_RETRY', 'OMC_TEAM_LEADER_DRAFT_GUARD'] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

/** Moves the fake clock to `minute` after the start of the test. */
function atMinute(minute: number): void {
  vi.setSystemTime(clockBase + minute * MINUTE_MS);
}

function leaderAlertCount(): number {
  return alert.notify.mock.calls.length;
}

beforeEach(async () => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  omcHome = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-leader-draft-')));
  process.env.OMC_HOME = omcHome;
  process.env.OMC_TEAM_MAIL_RETRY = '1';
  delete process.env.OMC_NOTIFY;
  delete process.env.OMC_TEAM_LEADER_DRAFT_GUARD;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  clockBase = Date.now();
});

afterEach(async () => {
  vi.useRealTimers();
  pane.state = undefined;
  alert.notify.mockReset();
  notifications.config.mockClear();
  notifications.dispatch.mockClear();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(omcHome, { recursive: true, force: true });
});

describe('leader panel draft guard with OMC_TEAM_MAIL_RETRY=1', () => {
  itOnFixture('holds a leader send for five runs while a draft stays in the field, with no keys', async () => {
    const state = setupPane({ field: DRAFT, styled: true });

    const { result, elapsedMs } = await attempt(MESSAGE);

    expect(result).toEqual(DRAFT_PENDING);
    expect(elapsedMs).toBe(4_000);
    expect(state.literals).toEqual([]);
    expect(state.enters).toBe(0);
    expect(readPaneInputRecord(identity, PANE)?.wait).toMatchObject({
      reason: 'leader_draft_pending',
      draft_sha256: squeezedSha256(DRAFT),
    });
  });

  itOnFixture('with retry, a draft holds a leader send after one read and does not wait', async () => {
    const state = setupPane({ field: DRAFT, styled: true });

    const { result, elapsedMs } = await attempt(MESSAGE, { retry: true });

    expect(result).toEqual(DRAFT_PENDING);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(state.literals).toEqual([]);
    expect(state.enters).toBe(0);
  });

  itOnFixture('types and submits the text once the draft leaves the field on the third run, and drops the wait', async () => {
    const state = setupPane({ field: DRAFT, styled: true, clearDraftAtMs: 1_500 });

    const { result } = await attempt(MESSAGE);

    expect(result).toEqual(CONFIRMED_LEADER);
    expect(state.literals).toEqual([PREFIXED]);
    expect(state.enters).toBe(1);
    expect(readPaneInputRecord(identity, PANE)?.wait).toBeUndefined();
  });

  itOnFixture('two leader sends that wait on the same draft each type and submit once', async () => {
    const state = setupPane({ field: DRAFT, styled: true, clearDraftAtMs: 1_500 });
    const deps = dependencies();

    const [first, second] = await settleOnFakeClock(Promise.all([
      invokeDirectMailboxEffect(leaderTarget(), MESSAGE, deps),
      invokeDirectMailboxEffect(leaderTarget(), MESSAGE, deps),
    ]));

    expect(first).toEqual(CONFIRMED_LEADER);
    expect(second).toEqual(CONFIRMED_LEADER);
    expect(state.literals).toEqual([PREFIXED, PREFIXED]);
    expect(state.enters).toBe(2);
    expect(deps.sendLeader).not.toHaveBeenCalled();
  });

  itOnFixture('sends at once when the field shows only the placeholder', async () => {
    const state = setupPane({ placeholder: true, styled: true });

    const { result } = await attempt(MESSAGE);

    expect(result).toEqual(CONFIRMED_LEADER);
    expect(state.literals).toEqual([PREFIXED]);
    expect(state.enters).toBe(1);
  });

  itOnFixture('sends at once when the draft is not styled, as in a capture without escape codes', async () => {
    const state = setupPane({ field: DRAFT });

    const { result } = await attempt(MESSAGE);

    expect(result).toEqual(CONFIRMED_LEADER);
    expect(state.literals).toEqual([PREFIXED]);
    expect(state.enters).toBe(1);
  });

  itOnFixture('a draft "1. fix tests" holds the send and is not read as a choice dialog', async () => {
    const state = setupPane({ field: '1. fix tests', styled: true });

    const { result } = await attempt(MESSAGE, { retry: true });

    expect(result).toEqual(DRAFT_PENDING);
    expect(state.literals).toEqual([]);
  });

  itOnFixture('a worker send ignores a draft in the field and types at once, as before', async () => {
    const state = setupPane({ field: DRAFT, styled: true });

    const { result } = await attempt(MESSAGE, {}, workerTarget());

    expect(result).toEqual(CONFIRMED_WORKER);
    expect(state.literals).toHaveLength(1);
    expect(state.enters).toBe(1);
  });

  itOnFixture('a person text added to ours after typing holds the send with no Enter', async () => {
    const state = setupPane({ appendAfterLiteral: ' and more', styled: true });

    const { result } = await attempt(MESSAGE);

    expect(result).toEqual(NOT_SUBMITTED);
    expect(state.literals).toHaveLength(1);
    expect(state.enters).toBe(0);
    expect(readPaneInputRecord(identity, PANE)?.wait).toMatchObject({ reason: 'leader_draft_pending' });
  });

  itOnFixture('submit_only: our text with more in the field keeps the keys off, and one notice comes at minute 11', async () => {
    const state = setupPane({ field: `${PREFIXED} and more`, styled: true });

    expect((await attempt(MESSAGE, { mode: 'submit_only' })).result).toEqual(NOT_SUBMITTED);
    expect(leaderAlertCount()).toBe(0);

    atMinute(11);
    expect((await attempt(MESSAGE, { mode: 'submit_only' })).result).toEqual(NOT_SUBMITTED);

    expect(state.literals).toEqual([]);
    expect(state.enters).toBe(0);
    expect(alert.notify.mock.calls).toEqual([['leader_draft_pending']]);
  });

  itOnFixture('a Codex draft: one notice at minute 11, none at 9 or 12', async () => {
    setupPane({ field: DRAFT, styled: true, codex: true });
    const options: DirectMailboxEffectOptions = { retry: true };

    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);
    atMinute(9);
    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);
    expect(leaderAlertCount()).toBe(0);

    atMinute(11);
    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);
    expect(alert.notify.mock.calls).toEqual([['leader_draft_pending']]);

    atMinute(12);
    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);
    expect(leaderAlertCount()).toBe(1);
  });

  itOnFixture('a draft that changes at minute 9 starts the wait again, so minute 11 gives no notice', async () => {
    const state = setupPane({ field: DRAFT, styled: true });
    const options: DirectMailboxEffectOptions = { retry: true };

    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);

    atMinute(9);
    state.text = 'another draft';
    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);

    atMinute(11);
    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);

    expect(leaderAlertCount()).toBe(0);
  });

  itOnFixture('a leader pane in copy mode gets one notice at minute 11', async () => {
    const state = setupPane();
    state.copyMode = true;

    expect((await attempt(MESSAGE)).result).toEqual(COPY_MODE);
    expect(leaderAlertCount()).toBe(0);

    atMinute(11);
    expect((await attempt(MESSAGE)).result).toEqual(COPY_MODE);

    expect(state.literals).toEqual([]);
    expect(alert.notify.mock.calls).toEqual([['pane_in_copy_mode']]);
  });

  itOnFixture('with a null notification config, a draft wait at minute 0 and 11 sends nothing and does not throw', async () => {
    const actual = await vi.importActual<typeof import('../leader-wait-alert.js')>('../leader-wait-alert.js');
    alert.notify.mockImplementation(async (reason: string) => {
      await actual.alertBlockedLeader(reason as LeaderBlockReason);
    });
    setupPane({ field: DRAFT, styled: true });
    const options: DirectMailboxEffectOptions = { retry: true };

    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);
    atMinute(11);
    expect((await attempt(MESSAGE, options)).result).toEqual(DRAFT_PENDING);

    expect(notifications.config).toHaveBeenCalled();
    expect(notifications.dispatch).not.toHaveBeenCalled();
  });
});

describe('leader panel draft guard without its switches', () => {
  itOnFixture('without OMC_TEAM_MAIL_RETRY a draft does not hold the send', async () => {
    delete process.env.OMC_TEAM_MAIL_RETRY;
    const state = setupPane({ field: DRAFT, styled: true });

    const { result } = await attempt(MESSAGE);

    expect(result).toEqual(CONFIRMED_LEADER);
    expect(state.literals).toHaveLength(1);
    expect(state.enters).toBe(1);
  });

  itOnFixture('with OMC_TEAM_LEADER_DRAFT_GUARD=0 a draft does not hold the send', async () => {
    process.env.OMC_TEAM_LEADER_DRAFT_GUARD = '0';
    const state = setupPane({ field: DRAFT, styled: true });

    const { result } = await attempt(MESSAGE);

    expect(result).toEqual(CONFIRMED_LEADER);
    expect(state.literals).toHaveLength(1);
    expect(state.enters).toBe(1);
    expect(leaderAlertCount()).toBe(0);
  });

  itOnFixture('with OMC_TEAM_LEADER_DRAFT_GUARD=0 a person text with ours gets no keys, no wait and no notice', async () => {
    process.env.OMC_TEAM_LEADER_DRAFT_GUARD = '0';
    const state = setupPane({ field: `${PREFIXED} and more`, styled: true });

    expect((await attempt(MESSAGE, { mode: 'submit_only' })).result).toEqual(NOT_SUBMITTED);
    atMinute(11);
    expect((await attempt(MESSAGE, { mode: 'submit_only' })).result).toEqual(NOT_SUBMITTED);

    expect(state.enters).toBe(0);
    expect(readPaneInputRecord(identity, PANE)?.wait).toBeUndefined();
    expect(leaderAlertCount()).toBe(0);
  });
});
