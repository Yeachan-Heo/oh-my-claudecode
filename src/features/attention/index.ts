/**
 * Attention queue: the sessions that wait for a person, as the host lists them (`claude agents --json --all`), plus the
 * OMC items that wait for one (ultragoal goals to review, blocked mission workers) and the sessions a restart or a crash
 * interrupted (recovery records, see src/features/session-recovery). The HUD checks OMC_ATTENTION=1; the command does not.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { claudeInvocation, type ClaudeInvocation } from '../../platform/claude-invocation.js';
import {
  DEFAULT_MISSION_BOARD_CONFIG,
  listMissionBoardSessionIds,
  mergeMissionBoardStates,
  readMissionBoardState,
  type MissionBoardState,
} from '../../hud/mission-board.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { cdCommand, openAsks, openWishes, sharedProjectDir, type AskRecord, type WishRecord } from '../../../scripts/lib/wishlist.mjs';
import { globalStateRoot } from '../../../scripts/lib/session-recover.mjs';
import { type RecoverCandidate, scanRecoverableSessions } from '../session-recovery/scan.js';
import {
  listUltragoalPlanIds,
  readUltragoalPlan,
  ultragoalGoalsPath,
  type UltragoalPlan,
} from '../../ultragoal/artifacts.js';

export type AttentionSeverity = 'high' | 'medium' | 'low';
export type AttentionKind =
  | 'permission'
  | 'question'
  | 'worker'
  | 'dialog'
  | 'blocked'
  | 'decision'
  | 'worker-blocked'
  | 'interrupted';
export type AttentionSource = 'host' | 'ultragoal' | 'mission' | 'recover';
export type AttentionHostStatus = 'ok' | 'unavailable' | 'timeout';

export interface AttentionItem {
  source: AttentionSource;
  kind: AttentionKind;
  severity: AttentionSeverity;
  /** Every item waits for a person. */
  waiting_on: 'user';
  session_id: string | null;
  /** Realpath of the git common directory of the item's directory, or of the directory itself outside git. */
  location: string | null;
  started_at: string | null;
  summary: string;
  recommended_action: string;
  /** Question text from an OMC source. The host does not give one, so host items carry null. */
  operator_question: string | null;
}

/** An open wish (OMC_WISHLIST=1). Shown in its own section: it is not in the queue and notifies nothing. */
export type AttentionWish = WishRecord;
/** An open question of an agent (ask_later), listed under `asks`; it does not touch the queue. */
export type AttentionAsk = AskRecord;

export interface AttentionResult {
  host: AttentionHostStatus;
  items: AttentionItem[];
  wishes: AttentionWish[];
  asks: AttentionAsk[];
}

/** The HUD's copy of the last result, with the time it was written and the directory it was read for. */
export interface AttentionCache extends AttentionResult {
  generatedAt: string;
  cwd: string;
}

export interface CollectAttentionOptions {
  cwd: string;
  /** Keep the items of every location, not only the location of `cwd`. */
  all?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Whether a notification panel is known for a session; a reply then goes into that panel. */
  hasPanel?: (sessionId: string) => boolean;
  /** A host read already taken; collectAttention then does not ask the host again. */
  hostRead?: HostRead;
  /**
   * Directories whose ultragoal and mission items are read, one read per omc root. Without it only `cwd` is read. An
   * ultragoal item of a directory whose omc root differs from the one of `cwd` gets a `cd` command as its action.
   */
  directories?: string[];
  /**
   * Whether a mission file of the legacy location is copied into its session before it is read (OMC_MIGRATE_LEGACY_STATE=1).
   * Readers that write nothing pass false. Defaults to true.
   */
  migrateLegacyMissions?: boolean;
}

/** The host read gets this long; a host that takes longer is reported as `timeout`. */
export const HOST_READ_TIMEOUT_MS = 2000;
/** One sentence for a host that gave no session list: the other sources are still listed. */
export const HOST_NOTICE: Record<Exclude<AttentionHostStatus, 'ok'>, string> = {
  unavailable:
    'claude agents gave no session list (missing, failed, or in an unknown format): sessions are not listed, OMC items are.',
  timeout: `claude agents did not answer within ${HOST_READ_TIMEOUT_MS / 1000} s: sessions are not listed, OMC items are.`,
};
const HOST_MAX_BUFFER = 8 * 1024 * 1024;
/** The HUD starts at most one refresh of a directory's cache in this window. */
const ATTENTION_REFRESH_MS = 10_000;

const SEVERITY_RANK: Record<AttentionSeverity, number> = { high: 0, medium: 1, low: 2 };

/** The host's `waitingFor` values and the item each one makes. */
const WAITING_FOR = new Map<string, { kind: AttentionKind; severity: AttentionSeverity }>([
  ['permission prompt', { kind: 'permission', severity: 'high' }],
  ['sandbox request', { kind: 'permission', severity: 'high' }],
  ['input needed', { kind: 'question', severity: 'high' }],
  ['worker request', { kind: 'worker', severity: 'medium' }],
  ['dialog open', { kind: 'dialog', severity: 'low' }],
]);
/** A waiting or blocked session that gives no known `waitingFor`. */
const BLOCKED: { kind: AttentionKind; severity: AttentionSeverity } = { kind: 'blocked', severity: 'medium' };

/** The fields of one row of `claude agents --json`. Each is read with a type check, since the host's output is not typed. */
export interface HostRow {
  sessionId?: unknown;
  id?: unknown;
  name?: unknown;
  kind?: unknown;
  status?: unknown;
  state?: unknown;
  waitingFor?: unknown;
  cwd?: unknown;
  startedAt?: unknown;
  pid?: unknown;
}

export interface HostRead {
  host: AttentionHostStatus;
  rows: HostRow[];
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** An ISO time from a number of milliseconds or from a date string; null when the value is neither. */
function isoOf(value: unknown): string | null {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The rows of the host's output: a top-level array, or an object with an `agents` or a `sessions` array. */
function rowsOf(data: unknown): HostRow[] | null {
  let list: unknown = data;
  if (!Array.isArray(data)) {
    if (data === null || typeof data !== 'object') return null;
    const { agents, sessions } = data as { agents?: unknown; sessions?: unknown };
    list = Array.isArray(agents) ? agents : sessions;
  }
  if (!Array.isArray(list)) return null;
  return list.filter((row): row is HostRow => row !== null && typeof row === 'object');
}

/** The host command, launched the way the repo launches claude on this platform (through cmd.exe on Windows). */
export function hostInvocation(platform: NodeJS.Platform = process.platform): ClaudeInvocation {
  return claudeInvocation(['agents', '--json', '--all'], platform);
}

/**
 * Runs `claude agents --json --all` once. A command that runs past the limit is killed and reported as `timeout`; a
 * missing command, a non-zero exit or an unknown output is `unavailable`.
 */
export function readHost(env: NodeJS.ProcessEnv): Promise<HostRead> {
  const invocation = hostInvocation();
  return new Promise((resolveRead) => {
    execFile(
      invocation.command,
      invocation.args,
      {
        env,
        timeout: HOST_READ_TIMEOUT_MS,
        maxBuffer: HOST_MAX_BUFFER,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      },
      (error, stdout) => {
        if (error) {
          const overflow = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          resolveRead({ host: error.killed && !overflow ? 'timeout' : 'unavailable', rows: [] });
          return;
        }
        let rows: HostRow[] | null;
        try {
          rows = rowsOf(JSON.parse(stdout));
        } catch {
          rows = null;
        }
        resolveRead(rows ? { host: 'ok', rows } : { host: 'unavailable', rows: [] });
      },
    );
  });
}

/** The realpath of the git common directory of `directory` (shared by all its worktrees), else the directory itself. */
export function locationOf(directory: string): string {
  const absolute = resolve(directory);
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: absolute,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: HOST_READ_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
    return realpathSync(resolve(absolute, common));
  } catch {
    try {
      return realpathSync(absolute);
    } catch {
      return absolute;
    }
  }
}

const ANSWER_IN_TERMINAL = 'answer in the session terminal';
/** The host's `waitingFor` values a text reply can answer. Consent, dialogs and unknown waits are answered in the terminal. */
const REPLYABLE_WAITS = new Set(['input needed', 'worker request']);

/** The session id of a host row: the full id, else the short one. */
export function rowSessionId(row: HostRow): string | null {
  return text(row.sessionId) ?? text(row.id);
}

/** Whether a text reply may go to this row: a row that waits must wait for one of REPLYABLE_WAITS. */
function replyable(row: HostRow): boolean {
  if (row.status !== 'waiting' && row.state !== 'blocked') return true;
  const waitingFor = text(row.waitingFor);
  return waitingFor !== null && REPLYABLE_WAITS.has(waitingFor);
}

/** A reply when a panel takes it; else `claude attach` with the short id of a background session. */
function actionFor(sessionId: string | null, row: HostRow, hasPanel: (sessionId: string) => boolean): string {
  if (sessionId === null) return ANSWER_IN_TERMINAL;
  if (replyable(row) && hasPanel(sessionId)) return `omc attention reply ${sessionId} <text>`;
  const shortId = text(row.id);
  return row.kind === 'background' && shortId !== null ? `claude attach ${shortId}` : ANSWER_IN_TERMINAL;
}

export interface SessionHostState {
  host: AttentionHostStatus;
  /** The short id `claude attach` takes, when the host lists the session as a background session. */
  attachId: string | null;
  /** Why a text reply must not go to the session now; null when it may. */
  refusal: string | null;
}

/**
 * Reads the host now for one session. A session that waits for anything a reply cannot answer (consent above all) is
 * refused, a session the host does not list is refused, and every session is refused while the host does not answer.
 */
export async function sessionHostState(sessionId: string, env: NodeJS.ProcessEnv): Promise<SessionHostState> {
  const { host, rows } = await readHost(env);
  const row = rows.find((candidate) => rowSessionId(candidate) === sessionId);
  const attachId = row !== undefined && row.kind === 'background' ? text(row.id) : null;
  let refusal: string | null = null;
  if (host !== 'ok') {
    refusal = `the host did not answer (host: ${host}), so the state of session ${sessionId} is unknown`;
  } else if (row === undefined) {
    refusal = `the host does not list session ${sessionId}`;
  } else if (!replyable(row)) {
    refusal = `session ${sessionId} waits for ${text(row.waitingFor) ?? 'a decision'}, which a reply cannot answer`;
  }
  return { host, attachId, refusal };
}

function hostItem(row: HostRow, location: string | null, hasPanel: (sessionId: string) => boolean): AttentionItem | null {
  if (row.status !== 'waiting' && row.state !== 'blocked') return null;
  const waitingFor = text(row.waitingFor);
  const { kind, severity } = (waitingFor === null ? undefined : WAITING_FOR.get(waitingFor)) ?? BLOCKED;
  const sessionId = rowSessionId(row);
  return {
    source: 'host',
    kind,
    severity,
    waiting_on: 'user',
    session_id: sessionId,
    location,
    started_at: isoOf(row.startedAt),
    summary: text(row.name) ?? '',
    recommended_action: actionFor(sessionId, row, hasPanel),
    operator_question: null,
  };
}

/** Ultragoal goals that wait for a review decision: `review_blocked`, or `failed`. */
async function ultragoalItems(cwd: string, location: string): Promise<AttentionItem[]> {
  const planIds: Array<string | undefined> = await listUltragoalPlanIds(cwd);
  if (existsSync(ultragoalGoalsPath(cwd))) planIds.push(undefined);

  const items: AttentionItem[] = [];
  for (const planId of planIds) {
    let plan: UltragoalPlan;
    try {
      plan = await readUltragoalPlan(cwd, planId);
    } catch {
      continue;
    }
    for (const goal of plan.goals) {
      if (goal.status !== 'review_blocked' && goal.status !== 'failed') continue;
      items.push({
        source: 'ultragoal',
        kind: 'decision',
        severity: 'medium',
        waiting_on: 'user',
        session_id: null,
        location,
        started_at: isoOf(goal.reviewBlockedAt ?? goal.failedAt ?? goal.updatedAt),
        summary: goal.title,
        recommended_action: 'omc ultragoal status',
        operator_question: text(goal.failureReason),
      });
    }
  }
  return items;
}

/**
 * Missions whose state is blocked, each mapped to the session it belongs to. While the host answers, a mission is listed
 * only if the host lists its session: a session that has ended drops out of the queue. While the host does not answer,
 * the blocked missions stay listed, with a note that the liveness of their session was not checked.
 */
function missionItems(
  cwd: string,
  location: string,
  host: HostRead,
  hasPanel: (sessionId: string) => boolean,
  migrateLegacy: boolean,
): AttentionItem[] {
  const owners = new Map<string, string>();
  const states: MissionBoardState[] = [];
  for (const sessionId of listMissionBoardSessionIds(cwd)) {
    const state = readMissionBoardState(cwd, sessionId, { migrateLegacy });
    if (!state) continue;
    states.push(state);
    for (const mission of state.missions) owners.set(mission.id, sessionId);
  }

  const rows = new Map<string, HostRow>();
  for (const row of host.rows) {
    const sessionId = rowSessionId(row);
    if (sessionId !== null) rows.set(sessionId, row);
  }

  // The merge keeps only maxMissions missions, so it must not cut before the blocked ones are picked out.
  const merged = mergeMissionBoardStates(states, { ...DEFAULT_MISSION_BOARD_CONFIG, maxMissions: Number.MAX_SAFE_INTEGER });
  return merged.missions.flatMap((mission): AttentionItem[] => {
    const sessionId = owners.get(mission.id) ?? null;
    if (mission.status !== 'blocked' || sessionId === null) return [];
    const row = rows.get(sessionId);
    const unchecked = host.host !== 'ok';
    if (!unchecked && row === undefined) return [];
    return [
      {
        source: 'mission',
        kind: 'worker-blocked',
        severity: 'medium',
        waiting_on: 'user',
        session_id: sessionId,
        location,
        started_at: isoOf(mission.updatedAt),
        summary: unchecked ? `${mission.name} (session liveness not checked: host ${host.host})` : mission.name,
        recommended_action: unchecked || row === undefined ? ANSWER_IN_TERMINAL : actionFor(sessionId, row, hasPanel),
        operator_question: null,
      },
    ];
  });
}

const INTERRUPTED_WHAT: Record<RecoverCandidate['kind'], string> = {
  interrupted_turn: 'a turn was running',
  interrupted_prompt: 'a prompt got no answer',
  degraded_history: 'the transcript is unreadable',
};

function interruptedSummary(candidate: RecoverCandidate): string {
  const why = candidate.reason === 'boot-changed' ? 'the machine restarted' : 'the claude host exited';
  return `${INTERRUPTED_WHAT[candidate.kind]}; ${why}`;
}

/**
 * Sessions a restart or a crash interrupted: the recovery scan lists them only with proof that they stopped (a started turn
 * and a claude host that is gone). An interruption the operator dismissed is left out, as in
 * `omc recover list`. Recovery records exist only while OMC_RECOVER=1. A scan that fails adds no items.
 */
async function recoverItems(env: NodeJS.ProcessEnv): Promise<AttentionItem[]> {
  let candidates: RecoverCandidate[];
  try {
    const globalRoot = globalStateRoot(env);
    candidates = scanRecoverableSessions({ globalRoot });
    if (candidates.length > 0) {
      // Loaded only when needed: the offers module loads zod, and the status line loads this file.
      const { isDismissed, readOffers } = await import('../session-recovery/offers.js');
      const offers = readOffers(globalRoot);
      candidates = candidates.filter((candidate) => !isDismissed(offers, candidate));
    }
  } catch {
    return [];
  }
  return candidates.map((candidate): AttentionItem => ({
    source: 'recover',
    kind: 'interrupted',
    severity: 'medium',
    waiting_on: 'user',
    session_id: candidate.sessionId,
    location: locationOf(candidate.cwd),
    started_at: null,
    summary: interruptedSummary(candidate),
    recommended_action: 'omc recover',
    operator_question: null,
  }));
}

/** A directory whose ultragoal and mission items are read. */
interface ReadDirectory {
  dir: string;
  location: string;
  /** Whether the directory has the omc root of `cwd`, so its ultragoal items need no `cd`. */
  sameRootAsCwd: boolean;
}

function omcRootOf(directory: string, env: NodeJS.ProcessEnv): string {
  return getOmcRoot(resolveSessionStateAnchor(directory, env), env, () => undefined);
}

/** The directories to read: `cwd` alone, else each given directory once per omc root (the first one of a root is kept). */
function readDirectories(cwd: string, directories: string[] | undefined, env: NodeJS.ProcessEnv): ReadDirectory[] {
  if (directories === undefined) return [{ dir: cwd, location: locationOf(cwd), sameRootAsCwd: true }];
  const ownRoot = omcRootOf(cwd, env);
  const roots = new Set<string>();
  const found: ReadDirectory[] = [];
  for (const directory of directories) {
    const dir = resolve(directory);
    const root = omcRootOf(dir, env);
    if (roots.has(root)) continue;
    roots.add(root);
    found.push({ dir, location: locationOf(dir), sameRootAsCwd: root === ownRoot });
  }
  return found;
}

/** Ultragoal items of each directory. With `directories` given, a directory that fails adds nothing and the others still count. */
async function ultragoalItemsOf(read: ReadDirectory[], guarded: boolean): Promise<AttentionItem[]> {
  const items: AttentionItem[] = [];
  for (const { dir, location, sameRootAsCwd } of read) {
    let found: AttentionItem[];
    try {
      found = await ultragoalItems(dir, location);
    } catch (error) {
      if (!guarded) throw error;
      continue;
    }
    for (const item of found) {
      items.push(sameRootAsCwd ? item : { ...item, recommended_action: cdCommand(dir, 'omc ultragoal status') });
    }
  }
  return items;
}

/** Mission items of each directory; the same guard as ultragoalItemsOf. */
function missionItemsOf(
  read: ReadDirectory[],
  host: HostRead,
  hasPanel: (sessionId: string) => boolean,
  guarded: boolean,
  migrateLegacy: boolean,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const { dir, location } of read) {
    try {
      items.push(...missionItems(dir, location, host, hasPanel, migrateLegacy));
    } catch (error) {
      if (!guarded) throw error;
    }
  }
  return items;
}

function compareTimes(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return Date.parse(a) - Date.parse(b);
}

function compareItems(a: AttentionItem, b: AttentionItem): number {
  const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  return bySeverity !== 0 ? bySeverity : compareTimes(a.started_at, b.started_at);
}

/**
 * Collects the attention queue: one host read, one read of each OMC source and of the recovery records, sorted by severity
 * and then by start time.
 * Without `all`, only the items of the location of `cwd` are kept. A host that fails is reported in `host`; the OMC
 * items are listed either way. The open wishes and the open questions of the agents (`asks`) of the project come when
 * OMC_WISHLIST=1; they do not touch the queue.
 */
export async function collectAttention(options: CollectAttentionOptions): Promise<AttentionResult> {
  const cwd = resolve(options.cwd);
  const env = options.env ?? process.env;
  const hasPanel = options.hasPanel ?? (() => false);
  const here = locationOf(cwd);
  const read = readDirectories(cwd, options.directories, env);
  const guarded = options.directories !== undefined;

  const [host, ultragoal] = await Promise.all([options.hostRead ?? readHost(env), ultragoalItemsOf(read, guarded)]);

  const locations = new Map<string, string>();
  const hostItems: AttentionItem[] = [];
  for (const row of host.rows) {
    const rowCwd = text(row.cwd);
    let location: string | null = null;
    if (rowCwd !== null) {
      location = locations.get(rowCwd) ?? locationOf(rowCwd);
      locations.set(rowCwd, location);
    }
    const entry = hostItem(row, location, hasPanel);
    if (entry) hostItems.push(entry);
  }

  const missions = missionItemsOf(read, host, hasPanel, guarded, options.migrateLegacyMissions !== false);
  const items = [...hostItems, ...ultragoal, ...missions, ...(await recoverItems(env))]
    .filter((entry) => options.all === true || entry.location === here)
    .sort(compareItems);
  let wishes: AttentionWish[] = [];
  let asks: AttentionAsk[] = [];
  if (env.OMC_WISHLIST === '1') {
    try {
      // the omc root of the project, not of the subdirectory `cwd` (same root as `omc wish`)
      const worktreeRoot = (env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd)) ?? cwd;
      wishes = openWishes(getOmcRoot(worktreeRoot, env));
      // the questions live under the shared root of the repository, not under the worktree's own
      asks = openAsks(getOmcRoot(sharedProjectDir(cwd), env));
    } catch {
      // an unreadable wish or ask file adds nothing; the queue stays as collected
    }
  }
  return { host: host.host, items, wishes, asks };
}

/** One cache per directory (keyed by its realpath), so the HUD of a directory never shows the items of another one. */
export function attentionCachePath(cwd: string): string {
  let real = resolve(cwd);
  try {
    real = realpathSync(real);
  } catch {
    // The directory is gone: its path is the key.
  }
  const key = createHash('sha256').update(real).digest('hex').slice(0, 16);
  return join(getGlobalOmcStateRoot(), `attention-cache-${key}.json`);
}

/**
 * Claims the refresh of the cache of `cwd` for one HUD refresh window. True when no claim was made in the last
 * ATTENTION_REFRESH_MS: each statusline render is a new process, so the claim is a stamp file next to the cache.
 */
export function claimAttentionRefresh(cwd: string): boolean {
  const stamp = `${attentionCachePath(cwd)}.refresh`;
  try {
    // Date.now() is whole milliseconds; a stamp in the same millisecond must not read as a negative age.
    const age = Date.now() - Math.floor(statSync(stamp).mtimeMs);
    if (age >= 0 && age < ATTENTION_REFRESH_MS) return false;
  } catch {
    // No claim yet.
  }
  try {
    mkdirSync(dirname(stamp), { recursive: true, mode: 0o700 });
    writeFileSync(stamp, '', { mode: 0o600 });
  } catch {
    // An unwritable state root means no refresh, and the HUD keeps the cache it has.
    return false;
  }
  return true;
}

/** Writes the result for the HUD. The file is replaced in one rename, so a reader never sees a partial file. */
export function writeAttentionCache(result: AttentionResult, cwd: string, now: Date = new Date()): AttentionCache {
  const cache: AttentionCache = {
    generatedAt: now.toISOString(),
    cwd,
    host: result.host,
    items: result.items,
    wishes: result.wishes,
    asks: result.asks,
  };
  const path = attentionCachePath(cwd);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(cache, null, 2), { mode: 0o600 });
  renameSync(temp, path);
  return cache;
}

export function readAttentionCache(cwd: string): AttentionCache | null {
  try {
    const parsed = JSON.parse(readFileSync(attentionCachePath(cwd), 'utf8')) as Partial<AttentionCache>;
    const valid = typeof parsed.generatedAt === 'string' && Array.isArray(parsed.items);
    // a cache written before the wish section has no `wishes`: it reads as none
    return valid
      ? { ...(parsed as AttentionCache), wishes: Array.isArray(parsed.wishes) ? parsed.wishes : [], asks: Array.isArray(parsed.asks) ? parsed.asks : [] }
      : null;
  } catch {
    return null;
  }
}

/** A cache older than this is not shown: the HUD refreshes it at least once per ATTENTION_REFRESH_MS while it is on. */
const ATTENTION_CACHE_MAX_AGE_MS = 60_000;

/** The cache of `cwd` the HUD may show: none while OMC_ATTENTION is not 1, and none once the cache is stale. */
export function readAttentionForHud(env: NodeJS.ProcessEnv, cwd: string): AttentionCache | null {
  if (env.OMC_ATTENTION !== '1') return null;
  const cache = readAttentionCache(cwd);
  if (cache === null) return null;
  const generatedAt = Date.parse(cache.generatedAt);
  return Number.isFinite(generatedAt) && Date.now() - generatedAt <= ATTENTION_CACHE_MAX_AGE_MS ? cache : null;
}
