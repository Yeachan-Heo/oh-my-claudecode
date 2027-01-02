import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MailboxNotificationTarget } from '../mailbox-notification-guard.js';
import { withPaneInputLock, writePaneInputRecord } from '../pane-input-lock.js';
import {
  invokeDirectMailboxEffect,
  retryStartupInboxSubmit,
  type DirectMailboxEffectDependencies,
  type DirectMailboxEffectOptions,
  type DirectMailboxEffectResult,
  type StartupPaneContext,
  type TmuxServerIdentityDependencies,
  type WorkerPaneOwnership,
} from '../tmux-session.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { awaitWorkerLaunchAcknowledgement, prepareWorkerLaunchAttempt } from '../worker-launch-ack.js';
import type { TmuxServerIdentity } from '../types.js';

// A fake pane answers the pane reads and the guarded send-keys commands, so the input field and the keys
// that reach it are decided here. Time is the fake clock: the 1 000 ms and 1 500 ms waits cost no real time.

const supportsStrictTmuxFixture = process.platform === 'darwin' || process.platform === 'linux';
const identity: TmuxServerIdentity = {
  socket_path: '/tmp/omc-input-submit.sock',
  server_pid: 4242,
  process_started_at: process.platform === 'darwin' ? 'darwin:4242:123456' : 'linux:fixture:4242',
};
const PANE = '%9';
const MESSAGE = 'mailbox trigger';
const PREFIXED = `[OMC_TMUX_INJECT] ${MESSAGE}`;

/** How the fake pane answers. The defaults are an empty Claude field that shows typed text at once. */
interface Scenario {
  /** Text in the Claude field before the call. */
  field?: string;
  /** False: no Claude field is drawn and `plain` is the whole screen. */
  frame?: boolean;
  plain?: string;
  prompt?: '❯' | '!';
  /** Lines drawn above the field, as Claude's history is. */
  history?: string[];
  /** Typed text shows as a paste placeholder instead of the text. */
  pasted?: boolean;
  /** Screen captures after this many throw, so the guard reads the pane and the submit evidence cannot. */
  captureFailsAfter?: number;
  /** Fake-clock ms after typing before the typed text shows; null: never. */
  visibleAfterMs?: number | null;
  dialogAfterLiteral?: boolean;
  dialogAfterEnter?: boolean;
  /** The provider process is gone after the first Enter, while the text still waits in the field. */
  shellAfterEnter?: boolean;
  /** Whether Enter number `attempt` (1-based) clears the field. Default: every Enter clears it. */
  clearOnEnter?: (attempt: number) => boolean;
  /** A text Enter clears leaves no line on the screen: the pane shows no sign that it was sent. */
  sentLeavesNoTrace?: boolean;
}

interface PaneState {
  scenario: Scenario;
  text: string;
  typedAt: number;
  dialog: boolean;
  shellExited: boolean;
  enters: number;
  literals: string[];
  /** Field content seen by each Enter. */
  enterFields: string[];
  /** Screen captures so far. */
  captureReads: number;
  /** Lines above the field: the texts Enter sent, as the agent keeps them. */
  history: string[];
}

const pane = vi.hoisted(() => ({ state: undefined as PaneState | undefined }));

vi.mock('../../cli/tmux-utils.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../cli/tmux-utils.js')>(),
  tmuxExecAsync: vi.fn(async (args: string[]) => {
    if (args.includes('list-panes')) return { stdout: '%9\n', stderr: '' };
    if (args.includes('capture-pane')) {
      const state = pane.state;
      if (state) state.captureReads += 1;
      const after = state?.scenario.captureFailsAfter;
      if (state && after !== undefined && state.captureReads > after) throw new Error('capture failed');
      return { stdout: captureScreen(), stderr: '' };
    }
    return { stdout: '', stderr: '' };
  }),
  tmuxCmdAsync: vi.fn(async (args: string[]) => {
    if (args.includes('if-shell')) return { stdout: applyGuardedInput(args), stderr: '' };
    if (args.includes('capture-pane')) return { stdout: captureScreen(), stderr: '' };
    if (args.includes('#{pane_in_mode}')) return { stdout: '0\n', stderr: '' };
    if (args.includes('#{pid}')) return { stdout: `${process.pid}\n`, stderr: '' };
    return { stdout: '4242\n', stderr: '' };
  }),
}));

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>(),
  providerRunningInPaneAsync: async () => (pane.state?.shellExited ? false : true),
}));

const RULE = '─'.repeat(40);
const CHOICE_DIALOG = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel\n';
const PASTE_PLACEHOLDER = '[Pasted text #1 +3 lines]';

function requireState(): PaneState {
  if (!pane.state) throw new Error('fake pane is not set up');
  return pane.state;
}

function shownText(state: PaneState): string {
  const { visibleAfterMs, pasted } = state.scenario;
  if (visibleAfterMs === null) return '';
  if (visibleAfterMs !== undefined && Date.now() - state.typedAt < visibleAfterMs) return '';
  return pasted && state.text !== '' ? PASTE_PLACEHOLDER : state.text;
}

/** The visible screen: a choice dialog, the plain screen, or a Claude field between two rules. */
function captureScreen(): string {
  const state = requireState();
  if (state.dialog) return CHOICE_DIALOG;
  if (state.scenario.frame === false) return state.scenario.plain ?? '4242\n';
  return [
    ...state.history,
    RULE,
    `${state.scenario.prompt ?? '❯'} ${shownText(state)}`,
    RULE,
    '',
  ].join('\n');
}

function shellWords(command: string): string[] {
  return [...command.matchAll(/'((?:[^']|'"'"')*)'/gu)]
    .map(match => (match[1] ?? '').replace(/'"'"'/gu, "'"));
}

function typeLiteral(text: string): void {
  const state = requireState();
  state.literals.push(text);
  state.typedAt = Date.now();
  state.text += text;
  if (state.scenario.dialogAfterLiteral) state.dialog = true;
}

function pressEnter(): void {
  const state = requireState();
  state.enters += 1;
  state.enterFields.push(state.text);
  if (state.scenario.clearOnEnter?.(state.enters) ?? true) {
    // The agent keeps the sent text above the field, unless the scenario leaves no trace of it.
    if (state.text !== '' && !state.scenario.sentLeavesNoTrace) state.history.push(`❯ ${state.text}`);
    state.text = '';
  }
  if (state.enters === 1 && state.scenario.dialogAfterEnter) state.dialog = true;
  if (state.enters === 1 && state.scenario.shellAfterEnter) state.shellExited = true;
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
    text: scenario.field ?? '',
    typedAt: 0,
    dialog: false,
    shellExited: false,
    enters: 0,
    literals: [],
    enterFields: [],
    captureReads: 0,
    history: [...(scenario.history ?? [])],
  };
  return pane.state;
}

/** Hash of typed text as the pane input record stores it: whitespace removed. */
function typedSha256(text: string): string {
  return createHash('sha256').update(text.replace(/\s+/gu, '')).digest('hex');
}

function rememberTyped(text: string): void {
  writePaneInputRecord(identity, PANE, {
    schema_version: 1,
    server_pid: identity.server_pid,
    typed_sha256: typedSha256(text),
  });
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

/** One direct mailbox attempt on the fake clock. The transports that must stay unused are asserted here. */
async function attempt(
  message: string,
  options: DirectMailboxEffectOptions = {},
  target: MailboxNotificationTarget = workerTarget(),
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
let savedOmcHome: string | undefined;

beforeEach(async () => {
  omcHome = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-input-submit-')));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = omcHome;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  pane.state = undefined;
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  await rm(omcHome, { recursive: true, force: true });
});

const WORKING = 'Working on the task\n';
const CONFIRMED: DirectMailboxEffectResult = {
  kind: 'confirmed',
  transport: 'tmux_send_keys',
  reason: 'worker_pane_notified',
};
const CONFIRMED_LEADER: DirectMailboxEffectResult = {
  kind: 'confirmed',
  transport: 'tmux_send_keys',
  reason: 'leader_pane_notified',
};
const NOT_SUBMITTED: DirectMailboxEffectResult = {
  kind: 'not_submitted',
  transport: 'tmux_send_keys',
  reason: 'notification_not_submitted',
};
const UNCONFIRMED: DirectMailboxEffectResult = {
  kind: 'attempted_unconfirmed',
  transport: 'tmux_send_keys',
  reason: 'notification_delivery_uncertain',
  cause: 'returned_false',
};
const UNCONFIRMED_VANISHED: DirectMailboxEffectResult = {
  kind: 'attempted_unconfirmed',
  transport: 'tmux_send_keys',
  reason: 'notification_delivery_uncertain',
  cause: 'vanished',
};
const NOT_ATTEMPTED_SHELL: DirectMailboxEffectResult = { kind: 'not_attempted', reason: 'shell_mode_open' };

interface Row {
  name: string;
  scenario: Scenario;
  expected: DirectMailboxEffectResult;
  literals: number;
  enters: number;
  message?: string;
  mode?: 'submit_only';
  /** Text whose hash is in the pane record before the call: the pane has a trace of it. */
  remembered?: string;
  elapsedMs?: number;
}

const ROWS: Row[] = [
  { name: 'first Enter clears the field', scenario: {}, expected: CONFIRMED, literals: 1, enters: 1 },
  {
    name: 'first Enter ignored, second clears the field',
    scenario: { clearOnEnter: attemptNumber => attemptNumber === 2 },
    expected: CONFIRMED,
    literals: 1,
    enters: 2,
  },
  {
    name: 'every Enter ignored',
    scenario: { clearOnEnter: () => false },
    expected: NOT_SUBMITTED,
    literals: 1,
    enters: 2,
    elapsedMs: 3_100,
  },
  {
    name: 'Enter clears the field, text stays in the history above the frame',
    scenario: { history: ['⏺ Read inbox', `❯ ${MESSAGE}`, '⏺ ok'] },
    expected: CONFIRMED,
    literals: 1,
    enters: 1,
  },
  {
    name: 'Enter clears the field, no line of the text stays on the screen',
    scenario: { sentLeavesNoTrace: true },
    expected: UNCONFIRMED_VANISHED,
    literals: 1,
    enters: 1,
  },
  {
    name: 'typed text shows only after 1200 ms, first Enter ignored',
    scenario: { visibleAfterMs: 1_200, clearOnEnter: attemptNumber => attemptNumber === 2 },
    expected: CONFIRMED,
    literals: 1,
    enters: 2,
  },
  { name: 'field shows [Pasted text, Enter clears it', scenario: { pasted: true }, expected: CONFIRMED, literals: 1, enters: 1 },
  {
    name: 'typed text never shows, field stays empty',
    scenario: { visibleAfterMs: null },
    expected: UNCONFIRMED,
    literals: 1,
    enters: 1,
    elapsedMs: 2_500,
  },
  { name: 'choice dialog between typing and Enter', scenario: { dialogAfterLiteral: true }, expected: NOT_SUBMITTED, literals: 1, enters: 0 },
  { name: 'choice dialog after the first Enter', scenario: { dialogAfterEnter: true }, expected: CONFIRMED, literals: 1, enters: 1 },
  {
    name: 'provider process gone while the text still waits after the first Enter',
    scenario: { clearOnEnter: () => false, shellAfterEnter: true },
    expected: UNCONFIRMED,
    literals: 1,
    enters: 1,
  },
  { name: 'submit_only, field holds our text', scenario: { field: MESSAGE }, mode: 'submit_only', expected: CONFIRMED, literals: 0, enters: 1 },
  {
    name: 'submit_only, text left the field with no sign of sending, typed again',
    scenario: {},
    mode: 'submit_only',
    remembered: MESSAGE,
    expected: CONFIRMED,
    literals: 1,
    enters: 1,
  },
  {
    name: 'submit_only, text left the field, provider is working on it',
    scenario: { history: ['✻ Thinking…', '  (esc to interrupt at any time to stop)'] },
    mode: 'submit_only',
    remembered: MESSAGE,
    expected: CONFIRMED,
    literals: 0,
    enters: 0,
  },
  {
    name: 'submit_only, text left the field, text is in the history',
    scenario: { history: ['⏺ Read inbox', `❯ ${MESSAGE}`, '⏺ ok'] },
    mode: 'submit_only',
    remembered: MESSAGE,
    expected: CONFIRMED,
    literals: 0,
    enters: 0,
  },
  {
    name: 'submit_only, text left the field, pane history cannot be read',
    scenario: { captureFailsAfter: 1 },
    mode: 'submit_only',
    remembered: MESSAGE,
    expected: NOT_SUBMITTED,
    literals: 0,
    enters: 0,
  },
  {
    name: 'submit_only, text left the field, someone else text is in the field',
    scenario: { field: 'someone else draft' },
    mode: 'submit_only',
    remembered: MESSAGE,
    expected: NOT_SUBMITTED,
    literals: 0,
    enters: 0,
  },
  { name: 'submit_only, empty field, no pane record', scenario: {}, mode: 'submit_only', expected: CONFIRMED, literals: 1, enters: 1 },
  {
    name: 'submit_only, unreadable field, pane record holds the hash',
    scenario: { frame: false, plain: WORKING },
    mode: 'submit_only',
    remembered: MESSAGE,
    expected: NOT_SUBMITTED,
    literals: 0,
    enters: 0,
  },
  {
    name: 'submit_only, unreadable field, no pane record',
    scenario: { frame: false, plain: WORKING },
    mode: 'submit_only',
    expected: CONFIRMED,
    literals: 1,
    enters: 1,
  },
  {
    name: 'submit_only, field holds our text plus more',
    scenario: { field: `${MESSAGE} and more` },
    mode: 'submit_only',
    expected: NOT_SUBMITTED,
    literals: 0,
    enters: 0,
  },
  {
    name: 'leftover OMC text in the field, new message with other text',
    scenario: { field: 'old residue' },
    message: 'new message',
    remembered: 'old residue',
    expected: CONFIRMED,
    literals: 1,
    enters: 2,
  },
  { name: 'Claude field in shell mode (!)', scenario: { prompt: '!' }, expected: NOT_ATTEMPTED_SHELL, literals: 0, enters: 0 },
  {
    name: 'Claude field with text `1. fix tests` is not a choice dialog',
    scenario: { field: '1. fix tests' },
    message: '1. fix tests',
    expected: CONFIRMED,
    literals: 0,
    enters: 1,
  },
  { name: 'screen showing 4242 without a field', scenario: { frame: false, plain: '4242\n' }, expected: CONFIRMED, literals: 1, enters: 1 },
];

describe('guarded tmux input submit', () => {
  for (const row of ROWS) {
    it.skipIf(!supportsStrictTmuxFixture)(row.name, async () => {
      const state = setupPane(row.scenario);
      if (row.remembered !== undefined) rememberTyped(row.remembered);
      const { result, elapsedMs } = await attempt(row.message ?? MESSAGE, row.mode ? { mode: row.mode } : {});
      expect(result).toEqual(row.expected);
      expect(state.literals).toHaveLength(row.literals);
      expect(state.enters).toBe(row.enters);
      if (row.elapsedMs !== undefined) expect(elapsedMs).toBe(row.elapsedMs);
    });
  }
});

describe('guarded tmux input submit under the pane input lock', () => {
  it.skipIf(!supportsStrictTmuxFixture)('lets two leader injections of the same text type and submit it once each', async () => {
    const state = setupPane({});
    const deps = dependencies();
    const [first, second] = await settleOnFakeClock(Promise.all([
      invokeDirectMailboxEffect(leaderTarget(), MESSAGE, deps),
      invokeDirectMailboxEffect(leaderTarget(), MESSAGE, deps),
    ]));

    expect(first).toEqual(CONFIRMED_LEADER);
    expect(second).toEqual(CONFIRMED_LEADER);
    expect(state.literals).toEqual([PREFIXED, PREFIXED]);
    expect(state.enterFields).toEqual([PREFIXED, PREFIXED]);
    expect(deps.sendLeader).not.toHaveBeenCalled();
  });

  it.skipIf(!supportsStrictTmuxFixture)('refuses input while the pane lock is held past the short wait', async () => {
    const state = setupPane({});
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let release!: () => void;
    const holder = withPaneInputLock(identity.socket_path, PANE, 5_000, () => {
      markStarted();
      return new Promise<void>(resolve => { release = resolve; });
    });
    await started;

    try {
      const { result, elapsedMs } = await attempt(MESSAGE, { retry: true });
      expect(result).toEqual({ kind: 'not_attempted', reason: 'pane_input_busy' });
      expect(elapsedMs).toBeGreaterThanOrEqual(1_000);
      expect(elapsedMs).toBeLessThan(5_000);
      expect(state.literals).toEqual([]);
      expect(state.enters).toBe(0);
    } finally {
      release();
      await holder;
    }
  });
});

const RESUME_OFFER = 'Resume this conversation?\n❯ 1. Resume\n  2. Start a new conversation\n';

function processStartedAt(): string {
  const started = currentStrictProcessStartIdentity();
  if (started === null) throw new Error('process start identity unavailable');
  return started;
}

/** A Claude startup context whose launch attempt is acknowledged, as after a worker's launch. */
async function acknowledgedClaudeContext(cwd: string): Promise<StartupPaneContext> {
  const attempt = await prepareWorkerLaunchAttempt({
    cwd,
    teamName: 'input-team',
    workerName: 'worker-1',
    instanceId: randomUUID(),
    paneId: PANE,
    provider: 'claude',
    runtimeCliPath: '/runtime-cli.cjs',
  });
  await writeFile(attempt.ackPath, JSON.stringify({
    schema_version: attempt.schema_version,
    attempt_id: attempt.attempt_id,
    nonce: attempt.nonce,
    instance_id: attempt.instance_id,
    team_name: attempt.team_name,
    worker_name: attempt.worker_name,
    pane_id: attempt.pane_id,
    provider: attempt.provider,
    created_at: attempt.created_at,
    kind: 'worker_launch_ack',
    written_at: new Date().toISOString(),
  }), 'utf8');
  await settleOnFakeClock(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 100, pollIntervalMs: 5 }));
  const ownership: WorkerPaneOwnership = {
    provider: 'tmux',
    providerTarget: 'input-team:0',
    paneId: PANE,
    splitTarget: '%1',
    leaderPaneId: '%1',
    reservedPaneIds: [],
    source: 'split',
    tmuxServerIdentity: {
      socket_path: '/tmp/omc-input-submit-live.sock',
      server_pid: process.pid,
      process_started_at: processStartedAt(),
    },
  };
  return { ownership, attempt, provider: 'claude' };
}

describe('retryStartupInboxSubmit on the Claude resume offer', () => {
  it.skipIf(!supportsStrictTmuxFixture)('sends no Enter when the wait answered the resume choice', async () => {
    const state = setupPane({ frame: false, plain: `${MESSAGE}\n${RESUME_OFFER}` });
    const cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-input-submit-resume-')));
    try {
      const context = await acknowledgedClaudeContext(cwd);
      const outcome = await settleOnFakeClock(
        retryStartupInboxSubmit(context, MESSAGE, { attemptAlreadyFenced: true, resumeChoice: true }),
      );
      expect(outcome).toBe('unavailable');
      expect(state.enters).toBe(0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(!supportsStrictTmuxFixture)('reads the same offer as plain pane text without the resume choice', async () => {
    const state = setupPane({ frame: false, plain: `${MESSAGE}\n${RESUME_OFFER}` });
    const cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-input-submit-resume-')));
    try {
      const context = await acknowledgedClaudeContext(cwd);
      const outcome = await settleOnFakeClock(
        retryStartupInboxSubmit(context, MESSAGE, { attemptAlreadyFenced: true }),
      );
      expect(outcome).toBe('resubmitted');
      expect(state.enters).toBe(1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
