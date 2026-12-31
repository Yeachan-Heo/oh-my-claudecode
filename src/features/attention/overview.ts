/**
 * The overview behind `omc attention --agents`: every Claude session on this computer and every team worker whose state
 * can be read, with its state, what it waits on and its last answer. Reading never writes: the team state is only read.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';
import { terminalText } from '../../lib/terminal-text.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { redactImportedText } from '../session-import/redact.js';
import { offRecordMarkerExists } from '../../../scripts/lib/off-record-gate.mjs';
import { findWorkRefs } from '../../../scripts/lib/work-refs.mjs';
import { readTranscriptTail } from '../../../scripts/lib/transcript-reader.mjs';
import { askAnswerCommand, openAsks, sharedProjectDir, type AskRecord } from '../../../scripts/lib/wishlist.mjs';
import { readLocalTeams, type LocalTeam, type UnreadableTeam } from '../../team/local-teams.js';
import { readWorkerStatus } from '../../team/monitor.js';
import { configuredPaneOwnership } from '../../team/runtime-v2.js';
import { getOwnedWorkerLiveness, readOwnedTeamPane, type WorkerPaneLiveness } from '../../team/tmux-session.js';
import { getWorkerProviderLiveness, type WorkerProviderLiveness } from '../../team/worker-provider-liveness.js';
import { readWorkerProviderError, type WorkerProviderError } from '../../team/worker-provider-error.js';
import {
  PROVIDER_STATE_STALE_MS,
  reconcileWithPane,
  readProviderState,
  type ProviderStateRecord,
} from '../../team/provider-state.js';
import { classifyPane, observePane, paneHasChoiceDialog, type PaneSignals, type PaneState } from '../../team/pane-readiness.js';
import { claudeTranscriptPath, conversationOf, readWorkerEntries, type ReadConversation, type WorkerReadResult } from '../../team/worker-read.js';
import type { WorkerInfo, WorkerStatus } from '../../team/types.js';
import {
  collectAttention,
  HOST_NOTICE,
  readHost,
  rowSessionId,
  type AttentionHostStatus,
  type AttentionItem,
  type HostRow,
} from './index.js';

export type AgentState = 'working' | 'waiting' | 'idle' | 'dead' | 'unknown';

export interface OverviewRow {
  kind: 'session' | 'worker';
  /** The session id, or `<team>/<worker>`. */
  id: string;
  name: string;
  provider: string;
  team: string | null;
  directory: string | null;
  /** The root of the git worktree of `directory`, or `directory` itself outside git. */
  group: string | null;
  state: AgentState;
  since: string | null;
  waiting_on: string | null;
  note: string | null;
  last_answer: string | null;
  last_answer_source: 'transcript' | 'terminal' | null;
  refs: number[];
}

export interface OverviewAsk extends AskRecord {
  project: string;
}

export interface Overview {
  schema_version: 1;
  generated_at: string;
  host: AttentionHostStatus;
  rows: OverviewRow[];
  items: AttentionItem[];
  asks: OverviewAsk[];
  unreadable_teams: UnreadableTeam[];
  hidden_finished: number;
  hidden_off_record: number;
  omitted: { rows: number; items: number; asks: number; unreadable_teams: number };
}

/** A read of a session or a worker that gets this long; past it the fact is unknown and its row stays. */
const READ_LIMIT_MS = 1500;
/** A worker status older than this is no longer taken as the worker's own report while its pane is idle. */
export const WORKER_STATUS_STALE_MS = 30_000;
const FINISHED_MS = 24 * 60 * 60_000;
const LAST_ANSWER_MAX = 200;
const TEXT_MAX = 500;
const LIST_MAX = 200;
const FINISHED_STATES = new Set(['done', 'failed', 'stopped']);
/** Rows are listed in this order; the idle ones are the first to be cut. */
const STATE_ORDER: readonly AgentState[] = ['waiting', 'dead', 'working', 'unknown', 'idle'];
const EMPTY_STATUS: WorkerStatus = { state: 'unknown', updated_at: '' };

type Tail = Awaited<ReturnType<typeof readTranscriptTail>>;
type Entries = Tail['entries'];

/** The reads that run at once; a read past this many waits for a slot in line. */
const READ_CONCURRENCY = 6;
let readsRunning = 0;
const readsWaiting: Array<() => void> = [];

/** Takes a read slot, or waits in line for one. */
function takeReadSlot(): Promise<void> {
  if (readsRunning < READ_CONCURRENCY) {
    readsRunning += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolveSlot) => {
    readsWaiting.push(() => resolveSlot());
  });
}

/** Hands the slot to the next read in line, or frees it when none waits. */
function releaseReadSlot(): void {
  const next = readsWaiting.shift();
  if (next === undefined) readsRunning -= 1;
  else next();
}

/**
 * A value that a read gives, or `fallback` when the read fails or runs past READ_LIMIT_MS counted from its own start. A read
 * waits for a slot of READ_CONCURRENCY first; the slot is given back once the read settles or its limit passes.
 */
async function bounded<T>(read: () => Promise<T> | T, fallback: T): Promise<T> {
  await takeReadSlot();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<T>((resolveLimit) => {
    timer = setTimeout(() => resolveLimit(fallback), READ_LIMIT_MS);
  });
  const work = Promise.resolve()
    .then(read)
    .catch(() => fallback);
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    releaseReadSlot();
  }
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** An ISO time of a date string; null when the value is not a time. */
function timeOf(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function isFresh(value: string, limitMs: number, now: number): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && now - time < limitMs;
}

/** One line of a text, redacted and cut to LAST_ANSWER_MAX characters. */
function oneLine(value: string): string {
  const line = redactImportedText(value.replace(/\s+/g, ' ').trim()).value;
  return line.length > LAST_ANSWER_MAX ? `${line.slice(0, LAST_ANSWER_MAX - 3)}...` : line;
}

function hostStateOf(row: HostRow): AgentState {
  if (row.status === 'waiting' || row.state === 'blocked') return 'waiting';
  if (row.state === 'failed' || row.state === 'stopped') return 'dead';
  if (row.status === 'busy' || row.state === 'working') return 'working';
  if (row.status === 'idle' || row.state === 'done') return 'idle';
  return 'unknown';
}

function sinceOf(state: AgentState, entries: Entries | null): string | null {
  if (entries === null) return null;
  const entry =
    state === 'working'
      ? entries.findLast((candidate) => candidate.kind === 'user' && candidate.ts !== null)
      : entries.findLast((candidate) => candidate.ts !== null);
  return entry?.ts ?? null;
}

function lastAnswerOf(entries: Entries): string | null {
  const entry = entries.findLast(
    (candidate) => candidate.kind === 'text' && !candidate.isSidechain && textOrNull(candidate.text) !== null,
  );
  return entry?.text ? oneLine(entry.text) : null;
}

/** What the host and the transcript say about one session of the host list. */
interface HostInfo {
  row: HostRow;
  sessionId: string | null;
  hasFullId: boolean;
  hasPid: boolean;
  finished: boolean;
  state: AgentState;
  waiting_on: string | null;
  since: string | null;
  lastTs: string | null;
  /** Whether the transcript of the session could be read. */
  readable: boolean;
  last_answer: string | null;
}

async function hostInfoOf(row: HostRow, isOff: (sessionId: string) => boolean): Promise<HostInfo> {
  const sessionId = rowSessionId(row);
  const cwd = textOrNull(row.cwd);
  const state = hostStateOf(row);
  const file = sessionId !== null && cwd !== null ? claudeTranscriptPath(cwd, sessionId) : null;
  const tail = file === null ? null : await bounded<Tail | null>(() => readTranscriptTail(file), null);
  const entries = tail === null ? null : tail.entries;
  const off = sessionId !== null && isOff(sessionId);
  return {
    row,
    sessionId,
    hasFullId: textOrNull(row.sessionId) !== null,
    hasPid: row.pid !== undefined && row.pid !== null,
    finished: typeof row.state === 'string' && FINISHED_STATES.has(row.state),
    state,
    waiting_on: state === 'waiting' ? (textOrNull(row.waitingFor) ?? 'a decision') : null,
    since: sinceOf(state, entries),
    lastTs: entries === null ? null : (entries.findLast((candidate) => candidate.ts !== null)?.ts ?? null),
    readable: entries !== null,
    last_answer: off || entries === null ? null : lastAnswerOf(entries),
  };
}

/** Everything the rules of a worker read: the facts are read once, then the rules pick the state. */
interface WorkerFacts {
  team: LocalTeam;
  worker: WorkerInfo;
  providerLiveness: WorkerProviderLiveness;
  paneLiveness: WorkerPaneLiveness;
  /** The captured pane, or null when it was not captured (not alive, or the capture failed). */
  text: string | null;
  signals: PaneSignals | null;
  pane: PaneState | null;
  record: ProviderStateRecord | null;
  status: WorkerStatus;
  providerError: WorkerProviderError | null;
  /** The conversation the read follows (see conversationOf), or null when it is not known. */
  conversation: ReadConversation | null;
  /** The host row of the worker's own session, when the host lists it. */
  host: HostInfo | undefined;
  entries: WorkerReadResult | null;
}

/** The pane of a worker of its team, or null when it has none the overview can read. */
function ownershipOf(team: LocalTeam, worker: WorkerInfo) {
  try {
    return configuredPaneOwnership(team.config, worker);
  } catch {
    return null;
  }
}

async function factsOf(team: LocalTeam, worker: WorkerInfo, hostInfos: HostInfo[]): Promise<WorkerFacts> {
  const name = team.team_name;
  const cwd = team.cwd;
  const ownership = ownershipOf(team, worker);
  const [conversation, providerLiveness, status, record0, providerError, paneLiveness] = await Promise.all([
    bounded<ReadConversation | null>(() => conversationOf(team.config, worker, cwd, false).then((found) => found.conversation), null),
    bounded<WorkerProviderLiveness>(() => getWorkerProviderLiveness(name, cwd, team.config.instance_id, worker), 'unknown'),
    bounded<WorkerStatus>(() => readWorkerStatus(name, worker.name, cwd), EMPTY_STATUS),
    bounded<ProviderStateRecord | null>(
      () => readProviderState(name, worker.name, cwd, worker.launch_attempt_id),
      null,
    ),
    bounded<WorkerProviderError | null>(() => readWorkerProviderError(name, cwd, worker), null),
    ownership === null
      ? Promise.resolve<WorkerPaneLiveness>('unknown')
      : bounded<WorkerPaneLiveness>(() => getOwnedWorkerLiveness(ownership), 'unknown'),
  ]);

  const text =
    ownership !== null && paneLiveness === 'alive'
      ? await bounded<string | null>(() => readOwnedTeamPane(ownership), null)
      : null;
  const signals = text === null ? null : observePane(text, worker.worker_cli);
  const pane = signals === null ? null : classifyPane(signals);
  let record = record0;
  if (text !== null && signals !== null) {
    record = reconcileWithPane(
      record0,
      { busy: signals.busy, idle: pane?.kind === 'idle', choiceOpen: paneHasChoiceDialog(text, worker.worker_cli) },
      Date.now(),
    );
  }
  const host =
    conversation === null ? undefined : hostInfos.find((info) => info.sessionId === conversation.session_id);
  const entries = await bounded<WorkerReadResult | null>(
    () => readWorkerEntries({ config: team.config, cwd, worker, paneText: text ?? undefined }),
    null,
  );
  return {
    team,
    worker,
    providerLiveness,
    paneLiveness,
    text,
    signals,
    pane,
    record,
    status,
    providerError,
    conversation,
    host,
    entries,
  };
}

interface Verdict {
  state: AgentState;
  waiting_on: string | null;
  note: string | null;
  since: string | null;
}

function verdict(state: AgentState, waiting_on: string | null = null, note: string | null = null, since: string | null = null): Verdict {
  return { state, waiting_on, note, since };
}

/** The state of a worker: the first rule that fits the facts wins. */
function verdictOf(facts: WorkerFacts, now: number): Verdict {
  const { team, worker, providerLiveness, paneLiveness, pane, signals, record, status, providerError, host } = facts;
  const parked = worker.parked;
  if (parked?.reason === 'sleep') {
    return verdict('idle', null, `asleep; omc team wake ${team.team_name}`, timeOf(parked.parked_at));
  }
  if (parked?.reason === 'restart') {
    return verdict('waiting', `omc team wake ${team.team_name}`, 'stopped by a restart', timeOf(parked.parked_at));
  }
  if (providerLiveness === 'dead' || (paneLiveness === 'dead' && providerLiveness !== 'alive')) {
    return verdict('dead');
  }
  if (signals !== null && pane?.kind === 'trust' && !signals.busy) {
    return verdict('waiting', 'trust dialog');
  }
  if (facts.text !== null && paneHasChoiceDialog(facts.text, worker.worker_cli)) {
    if (host?.state === 'waiting') return verdict('waiting', host.waiting_on, null, host.since);
    if (record?.state === 'waiting' && record.reason !== undefined && record.reason !== 'choice_dialog') {
      return verdict('waiting', record.reason, null, timeOf(record.updated_at));
    }
    return verdict('waiting', 'a choice in the terminal');
  }
  if (host?.state === 'waiting') return verdict('waiting', host.waiting_on, null, host.since);
  if (providerError !== null && pane?.kind !== 'busy' && host?.state !== 'working') {
    return verdict('waiting', `the provider returned ${providerError.error}`, null, timeOf(providerError.at));
  }
  if (status.state === 'blocked' || status.state === 'failed') {
    const reason = textOrNull(status.reason) ?? `the worker reported ${status.state} without a reason`;
    return verdict('waiting', reason, null, timeOf(status.updated_at));
  }
  if (host !== undefined && (host.state === 'working' || host.state === 'idle')) {
    return verdict(host.state, null, null, host.since);
  }
  if (record !== null && (record.state === 'waiting' || record.state === 'failed')) {
    return verdict('waiting', record.reason ?? `the provider reported ${record.state}`, null, timeOf(record.updated_at));
  }
  if (record !== null && record.state === 'working' && isFresh(record.updated_at, PROVIDER_STATE_STALE_MS, now)) {
    return verdict('working', null, null, timeOf(record.updated_at));
  }
  if (pane?.kind === 'busy') {
    return verdict('working', null, null, status.state === 'working' ? timeOf(status.updated_at) : null);
  }
  if (record !== null && record.state === 'idle') {
    return verdict('idle', null, null, timeOf(record.updated_at));
  }
  if (pane?.kind === 'idle' && status.state === 'working' && isFresh(status.updated_at, WORKER_STATUS_STALE_MS, now)) {
    return verdict('working', null, null, timeOf(status.updated_at));
  }
  if (pane?.kind === 'idle') {
    const own = status.state === 'idle' || status.state === 'done';
    return verdict('idle', null, null, own ? timeOf(status.updated_at) : null);
  }
  if (pane?.kind === 'bootstrapping') return verdict('unknown', null, 'starting');
  if (status.state === 'working' || status.state === 'draining') {
    return verdict('working', null, null, timeOf(status.updated_at));
  }
  if (status.state === 'idle' || status.state === 'done') {
    return verdict('idle', null, null, timeOf(status.updated_at));
  }
  return verdict('unknown');
}

/** The last answer of a worker: its transcript's, else the last three lines of its pane. */
function answerOf(facts: WorkerFacts): { text: string; source: 'transcript' | 'terminal' } | null {
  const result = facts.entries;
  if (result === null) return null;
  if (result.source === 'terminal') {
    if (facts.text === null) return null;
    const lines = facts.text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .slice(-3);
    return lines.length === 0 ? null : { text: oneLine(lines.join(' ')), source: 'terminal' };
  }
  return result.last_answer === null ? null : { text: oneLine(result.last_answer.text), source: 'transcript' };
}

/** The Jev log directory is read from the Claude settings when this environment has none (a ssh session has no variables). */
function withJevLogDir(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.OMC_JEV_LOG_DIR) return env;
  try {
    const settings: unknown = JSON.parse(readFileSync(join(getClaudeConfigDir(), 'settings.json'), 'utf8'));
    const values = typeof settings === 'object' && settings !== null ? (settings as { env?: unknown }).env : undefined;
    const dir = typeof values === 'object' && values !== null ? (values as Record<string, unknown>).OMC_JEV_LOG_DIR : undefined;
    return typeof dir === 'string' && dir.trim() !== '' ? { ...env, OMC_JEV_LOG_DIR: dir } : env;
  } catch {
    return env;
  }
}

/** The root of a directory's git worktree, memoised for one collection. */
function groupResolver(): (directory: string) => string {
  const groups = new Map<string, string>();
  return (directory) => {
    let group = groups.get(directory);
    if (group === undefined) {
      group = getGitTopLevel(directory) ?? directory;
      groups.set(directory, group);
    }
    return group;
  };
}

/** The omc root and project of each project that asked a question, as wish_capture's ask_later records them; a damaged entry is skipped. */
function askProjects(): Array<{ omcRoot: string; project: string }> {
  const dir = getGlobalOmcStatePath('ask-projects');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found: Array<{ omcRoot: string; project: string }> = [];
  for (const name of names.filter((entry) => entry.endsWith('.json'))) {
    try {
      const entry = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { omc_root?: unknown; project?: unknown };
      if (typeof entry.omc_root === 'string' && typeof entry.project === 'string') {
        found.push({ omcRoot: entry.omc_root, project: entry.project });
      }
    } catch {
      // a damaged entry adds no project
    }
  }
  return found;
}

/** The open questions of each omc root, once each, oldest first. An unreadable root adds nothing. */
function openAsksOf(sources: Array<{ omcRoot: string; project: string }>): OverviewAsk[] {
  const seen = new Set<string>();
  const found: OverviewAsk[] = [];
  for (const { omcRoot, project } of sources) {
    let open: AskRecord[];
    try {
      open = openAsks(omcRoot);
    } catch {
      continue;
    }
    for (const ask of open) {
      if (seen.has(ask.ask_id)) continue;
      seen.add(ask.ask_id);
      found.push({ ...ask, project });
    }
  }
  return found.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/**
 * The overview of the agents of this computer: the Claude sessions of the host, the team workers of this directory and of
 * the directories of the teams and the host sessions. With `excludeOffRecord`, the rows, items and questions of a session
 * that was switched off-record are left out and counted in `hidden_off_record`, and so are the items of the host rows left out.
 */
export async function collectOverview(options: {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  hasPanel?: (id: string) => boolean;
  excludeOffRecord?: boolean;
}): Promise<Overview> {
  const env = options.env ?? process.env;
  const hasPanel = options.hasPanel ?? (() => false);
  const excludeOffRecord = options.excludeOffRecord === true;
  const cwd = resolve(options.cwd);
  const now = Date.now();
  const offEnv = withJevLogDir(env);
  const offCache = new Map<string, boolean>();
  const isOff = (sessionId: string): boolean => {
    let off = offCache.get(sessionId);
    if (off === undefined) {
      off = offRecordMarkerExists(sessionId, offEnv);
      offCache.set(sessionId, off);
    }
    return off;
  };
  const groupOf = groupResolver();

  const host = await readHost(env);
  const teams = await readLocalTeams({ cwd });
  const workers = teams.teams.flatMap((team) => team.config.workers.map((worker) => ({ team, worker })));

  const hostInfos = await Promise.all(host.rows.map((row) => hostInfoOf(row, isOff)));
  const workerFacts = await Promise.all(workers.map(({ team, worker }) => factsOf(team, worker, hostInfos)));

  // The questions of this project and of every project that asked one, of the projects whose directory is still there: the
  // others are left out of the overview and nothing is deleted. They are read only with OMC_WISHLIST=1.
  const questionsOn = env.OMC_WISHLIST === '1';
  const askedProjects = questionsOn ? askProjects() : [];
  const askSources = questionsOn
    ? [{ omcRoot: getOmcRoot(sharedProjectDir(cwd), env), project: sharedProjectDir(cwd) }, ...askedProjects].filter(
        (source) => existsSync(source.project),
      )
    : [];

  // The directories to read: this one, the host sessions', the teams' and their workers', and the projects that asked a question;
  // each as the root of its worktree.
  const candidates = [
    cwd,
    ...host.rows.map((row) => textOrNull(row.cwd)),
    ...teams.teams.map((team) => team.cwd),
    ...workers.flatMap(({ team, worker }) => [worker.worktree_path, worker.working_dir, team.cwd]),
    ...askedProjects.map((entry) => entry.project),
  ].filter((directory): directory is string => typeof directory === 'string' && directory !== '' && existsSync(directory));
  const directories = [...new Set(candidates.map((directory) => getWorktreeRoot(directory) ?? directory))];
  const attention = await collectAttention({
    cwd,
    all: true,
    env,
    hasPanel,
    hostRead: host,
    directories,
    migrateLegacyMissions: false,
  });

  let hiddenFinished = 0;
  let hiddenOffRecord = 0;
  const workerSessionIds = new Set(
    workerFacts.flatMap((facts) => (facts.conversation === null ? [] : [facts.conversation.session_id])),
  );
  // The work numbers of each session, newest first. A mention is not a work number, and a number is listed once.
  const workNumbers = new Map<string, number[]>();
  for (const found of findWorkRefs()) {
    if (found.sessionId === null || found.intent !== 'work') continue;
    const numbers = workNumbers.get(found.sessionId) ?? [];
    if (!numbers.includes(found.number)) numbers.push(found.number);
    workNumbers.set(found.sessionId, numbers);
  }
  const rows: OverviewRow[] = [];
  /** A host row left out as off-record: one without a full id, which cannot be told apart, or one whose session is off. */
  const hiddenHost = (info: HostInfo): boolean =>
    excludeOffRecord && (!info.hasFullId || (info.sessionId !== null && isOff(info.sessionId)));
  // The ids of the host rows left out: their items go too.
  const hiddenIds = new Set<string>();
  for (const info of hostInfos) {
    if (!hiddenHost(info)) continue;
    if (info.sessionId !== null) hiddenIds.add(info.sessionId);
    const shortId = textOrNull(info.row.id);
    if (shortId !== null) hiddenIds.add(shortId);
  }

  for (const info of hostInfos) {
    const { row } = info;
    if (info.sessionId !== null && workerSessionIds.has(info.sessionId)) continue;
    if (hiddenHost(info)) {
      hiddenOffRecord += 1;
      continue;
    }
    const directory = textOrNull(row.cwd);
    if (
      info.finished &&
      !info.hasPid &&
      (!info.readable || info.lastTs === null || now - Date.parse(info.lastTs) > FINISHED_MS)
    ) {
      hiddenFinished += 1;
      continue;
    }
    rows.push({
      kind: 'session',
      id: info.sessionId ?? '-',
      name: textOrNull(row.name) ?? info.sessionId ?? '-',
      provider: 'claude',
      team: null,
      directory,
      group: directory === null ? null : groupOf(directory),
      state: info.state,
      since: info.since,
      waiting_on: info.waiting_on,
      note: null,
      last_answer: info.last_answer,
      last_answer_source: info.last_answer === null ? null : 'transcript',
      refs: info.sessionId === null ? [] : (workNumbers.get(info.sessionId) ?? []),
    });
  }

  for (const facts of workerFacts) {
    const { team, worker, conversation, entries } = facts;
    // A conversation that timed out is null, so the session the read followed counts too.
    const off = [conversation?.session_id, entries?.session_id].some((id) => typeof id === 'string' && isOff(id));
    if (excludeOffRecord && off) {
      hiddenOffRecord += 1;
      continue;
    }
    const state = verdictOf(facts, now);
    const claudeWithoutConversation = conversation === null && worker.worker_cli === 'claude';
    const answer = off || (excludeOffRecord && claudeWithoutConversation) ? null : answerOf(facts);
    const directory = worker.worktree_path ?? worker.working_dir ?? team.cwd;
    rows.push({
      kind: 'worker',
      id: `${team.team_name}/${worker.name}`,
      name: worker.name,
      provider: worker.worker_cli ?? 'unknown',
      team: team.team_name,
      directory,
      group: groupOf(directory),
      state: state.state,
      since: state.since,
      waiting_on: state.waiting_on,
      note: state.note,
      last_answer: answer?.text ?? null,
      last_answer_source: answer?.source ?? null,
      refs: [],
    });
  }

  const items: AttentionItem[] = [];
  for (const item of attention.items) {
    // An item of an off-record session goes, and so does one of a host row left out. A host item without a session id can
    // only come from such a row (a row with no id is always left out).
    const offItem =
      item.session_id === null ? item.source === 'host' : hiddenIds.has(item.session_id) || isOff(item.session_id);
    if (excludeOffRecord && offItem) {
      hiddenOffRecord += 1;
      continue;
    }
    items.push(item);
  }

  // A question asked by a session switched off-record goes with the session, and is counted with it. A question whose asking
  // session is not on record stays.
  const asks = openAsksOf(askSources).filter((ask) => {
    if (!excludeOffRecord || ask.session_id === null || !isOff(ask.session_id)) return true;
    hiddenOffRecord += 1;
    return false;
  });

  return clipOverview({
    schema_version: 1,
    generated_at: new Date(now).toISOString(),
    host: attention.host,
    rows,
    items,
    asks,
    unreadable_teams: teams.unreadable,
    hidden_finished: hiddenFinished,
    hidden_off_record: hiddenOffRecord,
    omitted: { rows: 0, items: 0, asks: 0, unreadable_teams: 0 },
  });
}

function clipText(value: string): string {
  return value.length > TEXT_MAX ? `${value.slice(0, TEXT_MAX - 3)}...` : value;
}

function clipFields<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [key, typeof field === 'string' ? clipText(field) : field]),
  ) as T;
}

/**
 * Cuts the overview to a size a terminal shows: each text to TEXT_MAX characters, each list to LIST_MAX entries. The rows
 * go in STATE_ORDER, so the idle ones are cut first; what is cut is counted in `omitted`.
 */
export function clipOverview(overview: Overview): Overview {
  const omitted = { ...overview.omitted };
  const cut = <T extends object>(list: readonly T[], key: keyof Overview['omitted']): T[] => {
    omitted[key] += Math.max(0, list.length - LIST_MAX);
    return list.slice(0, LIST_MAX).map((entry) => clipFields(entry));
  };
  const rows = [...overview.rows].sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state));
  return {
    ...overview,
    rows: cut(rows, 'rows'),
    items: cut(overview.items, 'items'),
    asks: cut(overview.asks, 'asks'),
    unreadable_teams: cut(overview.unreadable_teams, 'unreadable_teams'),
    omitted,
  };
}

/**
 * The lines of one attention item: `  <severity> <kind> <session_id or -> -> <recommended_action>`, then its summary when it
 * is not empty and its question when it is not null. The fields are the ones already cleaned with terminalText.
 */
export function attentionItemLines(item: AttentionItem): string[] {
  return [
    `  ${item.severity} ${item.kind} ${item.session_id ?? '-'} -> ${item.recommended_action}`,
    ...(item.summary !== '' ? [`      ${item.summary}`] : []),
    ...(item.operator_question !== null ? [`      ? ${item.operator_question}`] : []),
  ];
}

function ageOf(since: string | null, now: number): string {
  if (since === null) return 'since unknown';
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

function rowLines(row: OverviewRow, now: number): string[] {
  const label = row.kind === 'session' ? row.name : row.id;
  const provider = row.kind === 'worker' ? ` (${terminalText(row.provider)})` : '';
  const detail = [row.waiting_on, row.note]
    .filter((part): part is string => part !== null)
    .map((part) => terminalText(part))
    .join('; ');
  const refs = row.refs.map((number) => ` #${number}`).join('');
  const head = `  ${row.state.padEnd(8)} ${row.kind.padEnd(8)} ${terminalText(label)}${refs}${provider}`;
  const tail = [ageOf(row.since, now), detail].filter((part) => part !== '').join('  ');
  const lines = [`${head}  ${tail}`];
  if (row.last_answer !== null) lines.push(`      last: ${terminalText(row.last_answer)}`);
  return lines;
}

/** The overview as text: the agents grouped by location, then the items of other sources, the unreadable teams and the counts. */
export function renderOverviewText(overview: Overview, now: number = Date.now()): string {
  const lines: string[] = [];
  if (overview.host !== 'ok') lines.push(HOST_NOTICE[overview.host]);
  if (overview.rows.length === 0) lines.push('(no agents found)');

  const groups = new Map<string, OverviewRow[]>();
  for (const row of overview.rows) {
    const key = row.group ?? '(no directory)';
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const [group, rows] of groups) {
    lines.push(terminalText(group));
    for (const row of rows) lines.push(...rowLines(row, now));
  }

  const others = overview.items.filter((item) => item.source !== 'host');
  if (others.length > 0) {
    lines.push('also waiting for you');
    for (const item of others) {
      lines.push(
        ...attentionItemLines({
          ...item,
          session_id: item.session_id === null ? null : terminalText(item.session_id),
          summary: terminalText(item.summary),
          recommended_action: terminalText(item.recommended_action),
          operator_question: item.operator_question === null ? null : terminalText(item.operator_question),
        }),
      );
    }
  }
  if (overview.asks.length > 0) {
    lines.push(`questions for you (${overview.asks.length + overview.omitted.asks} open)`);
    for (const ask of overview.asks) {
      lines.push(
        `  ${terminalText(ask.project)}  ${terminalText(ask.ask_id)}  ${terminalText(ask.question)}  (continues with: ${terminalText(ask.assumption)})`,
        `      answer: ${terminalText(askAnswerCommand(ask.project, ask.ask_id))}`,
      );
    }
  }
  if (overview.unreadable_teams.length > 0) {
    lines.push('teams that cannot be read');
    for (const team of overview.unreadable_teams) {
      lines.push(`  ${terminalText(team.team_name)}  ${terminalText(team.cwd)}  ${terminalText(team.reason)}`);
    }
  }
  if (overview.hidden_finished > 0) lines.push(`${overview.hidden_finished} finished sessions not shown`);
  if (overview.hidden_off_record > 0) lines.push(`${overview.hidden_off_record} off-record not shown`);
  const more = overview.omitted.rows + overview.omitted.items + overview.omitted.asks + overview.omitted.unreadable_teams;
  if (more > 0) lines.push(`${more} more not shown`);
  return lines.join('\n');
}
