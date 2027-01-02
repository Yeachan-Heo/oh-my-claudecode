/**
 * `omc recover`: list and resume the sessions a restart interrupted.
 *
 * A resume starts `claude --resume <sid>` in a detached tmux session in the cwd the session ran in. The host does not
 * restore the plugin dir or the bypass-permissions mode on resume, so the plugin dir is passed again here and the bypass
 * flag only with --allow-bypass. A session resumed three times within five minutes is not resumed again (exit 3).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  appendJsonLine,
  BOOT_CHANGE_TOLERANCE_SECONDS,
  bootTimeNow,
  globalStateRoot,
  hostnameNow,
  machineIdNow,
  processInfo,
  readJsonLinesFile,
  readMachineId,
  readRecoverRecord,
  recoverIndexPath,
  recoverRecordPath,
  resumeLogPath,
} from '../../../scripts/lib/session-recover.mjs';
import {
  type AgeSession,
  candidateForSession,
  type ProcessLookup,
  type RecoverCandidate,
  type SessionScan,
  scanSessions,
  type UnknownSession,
} from '../../features/session-recovery/scan.js';
import {
  type InterruptedTeam,
  type LeaderResumeState,
  scanInterruptedTeams,
  settleLeaderResume,
} from '../../features/session-recovery/teams.js';
import type { WakeLeaderState, WakeTeamResult } from '../../team/team-wake.js';
import { shellQuote } from '../../team/tmux-session.js';
import {
  type DismissResult,
  type DismissTarget,
  dismissOffers,
  interruptionOf,
  isDismissed,
  type OfferTarget,
  offerOfInterruption,
  offersUnreadableMessage,
  readOffers,
  readSessionRecoverRecordStrict,
  markLaunching,
  type ReservationOwner,
  reserveOffer,
  type ReserveResult,
  settleOffer,
} from '../../features/session-recovery/offers.js';
import { interruptionOfRecord } from '../../features/session-recovery/interruption.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import { getDefaultClaudeConfigDir } from '../../utils/config-dir.js';
import {
  buildTmuxShellCommandWithEnv,
  isClaudeAvailable,
  isNativeWindowsShell,
  isTmuxAvailable,
  tmuxExec,
  wrapWithLoginShell,
} from '../tmux-utils.js';
import { takeLoadedSwitches } from '../settings-env.js';

export const RESUME_WINDOW_MS = 5 * 60_000;
export const RESUMES_PER_WINDOW = 3;
export const DEFAULT_MAX_RESUMES = 10;
/** `auto` leaves out a session whose last activity is older than this before the boot it was interrupted by. */
const TOO_OLD_MS = 24 * 60 * 60_000;
/** `auto` leaves out a session whose last activity is this much older than the newest of its previous boot. */
const STOPPED_BEFORE_RESTART_MS = 30 * 60_000;
/** Saved start cutoffs that no session of their start has touched for this long are dropped. */
const AGE_CUTOFF_RETENTION_MS = 30 * 24 * 60 * 60_000;
const AGE_CUTOFF_LOCK_OPTIONS = { timeoutMs: 5_000, retryDelayMs: 25 };
export const DEFAULT_RESUME_PROMPT = 'Check the state of the active mode and continue. Before repeating a push or a send, check whether its effect already happened (the remote branch, the sent message); do not repeat work that is already finished.';

type Out = (line: string) => void;

export interface ScanSettings {
  globalRoot?: string;
  bootTime?: number;
  processInfo?: ProcessLookup;
}

export interface ResumeOptions extends ScanSettings {
  max?: number;
  prompt?: string;
  allowBypass?: boolean;
  dryRun?: boolean;
  /** Internal: the call comes from `auto`, so an interruption dismissed or failed after the snapshot is not claimed. */
  auto?: boolean;
}

function settings(options: ScanSettings): { globalRoot: string; bootTime: number } {
  const bootOverride = Number(process.env.OMC_RECOVER_BOOT_TIME);
  return {
    globalRoot: options.globalRoot ?? globalStateRoot(),
    bootTime: options.bootTime ?? (Number.isFinite(bootOverride) && bootOverride > 0 ? bootOverride : bootTimeNow()),
  };
}

function scanAll(options: ScanSettings): SessionScan {
  const { globalRoot, bootTime } = settings(options);
  return scanSessions({ globalRoot, bootTime, processInfo: options.processInfo });
}

/** The interruption of a candidate as the scan judged it, which is how the offers file keys it. */
function targetOf(candidate: RecoverCandidate): OfferTarget {
  return { sessionId: candidate.sessionId, interruption: candidate.interruption };
}

/** The state root of the record an unknown session is read from: the first one the index lists that holds a record of it. */
function omcRootOfUnknown(globalRoot: string, sessionId: string): string | undefined {
  return readJsonLinesFile(recoverIndexPath(globalRoot))
    .map((row) => (row as { omcRoot?: unknown } | null)?.omcRoot)
    .find((omcRoot): omcRoot is string => typeof omcRoot === 'string' && existsSync(recoverRecordPath(omcRoot, sessionId)));
}

/** The dismissal target of an unknown session: its interruption as its record names it now. Undefined when no state root holds its record. */
function unknownTargetOf(globalRoot: string, session: UnknownSession): DismissTarget | undefined {
  const omcRoot = omcRootOfUnknown(globalRoot, session.sessionId);
  if (omcRoot === undefined) return undefined;
  return { sessionId: session.sessionId, interruption: interruptionOf(omcRoot, session.sessionId), omcRoot };
}

/** The fields `list --json` prints: the interruption is the offers key and the boot time is for the age limits, not fields of the listing. */
function listedFields({ interruption: _interruption, bootTime: _bootTime, ...fields }: RecoverCandidate): Omit<RecoverCandidate, 'interruption' | 'bootTime'> {
  return fields;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why the machine id cannot be read, or null. Without it the scan takes every record for another machine, so every command that scans
 * says so instead of listing nothing.
 */
function machineIdProblem(): string | null {
  try {
    readMachineId();
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}

/** The turn state file of the session; undefined when its session id is not valid for a state path. */
function turnStateFileOf(candidate: AgeSession): string | undefined {
  try {
    const { sessionScoped } = resolveSessionStatePaths('turn', candidate.sessionId, undefined, {
      omcRoot: candidate.omcRoot,
      fileName: 'turn.json',
    });
    return sessionScoped;
  } catch {
    return undefined;
  }
}

/**
 * The newer mtime of the transcript and the turn state, in ms; undefined when neither exists. Any other failure throws: an
 * activity that only cannot be read now must not drop out of its start.
 */
function lastActivityMs(candidate: AgeSession): number | undefined {
  const times = [candidate.transcriptPath, turnStateFileOf(candidate)].flatMap((path) => {
    if (!path) return [];
    try {
      return [statSync(path).mtimeMs];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  });
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** The part of a team mode state that is read here. A state without `active` is not active, as in the scan. */
const TeamStateSchema = z.object({ active: z.boolean().optional() });

/** The part of an `omc team` config that says who leads the team and whether it was shut down. */
const TeamConfigSchema = z.object({ leader_session_id: z.string().optional(), lifecycle_state: z.string().optional() });

/** What `read` gives, or undefined where the path does not exist. Any other failure throws. */
function ifExists<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** The JSON of a file's text. A text that is not JSON throws with the file name. */
function parseJsonFile(path: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${errorMessage(error)}`);
  }
}

/** The validated content of a JSON file, or undefined without the file. An unreadable or invalid one throws, and names the file and field. */
function readValid<T extends z.ZodTypeAny>(path: string, schema: T, what: string): z.infer<T> | undefined {
  const text = ifExists(() => readFileSync(path, 'utf8'));
  if (text === undefined) return undefined;
  const parsed = schema.safeParse(parseJsonFile(path, text));
  if (!parsed.success) throw new Error(`${path} is not a ${what}: ${parsed.error.issues.map((issue) => [...issue.path, issue.message].join(': ')).join('; ')}`);
  return parsed.data as z.infer<T>;
}

/**
 * A session that leads an active team. The age limits do not apply to it. Its own team mode state says so, or the config of a team
 * that `omc team` started: that writes no mode state, and a shutdown removes the config or marks it stopped. The project-wide legacy
 * mode state does not count: it does not say which session leads, so it would lift the limits for every session.
 * Only a missing file means no team; any other failure throws, because the limits would then apply to a leader.
 */
function isActiveTeamLeader(candidate: AgeSession): boolean {
  const { sessionScoped } = resolveSessionStatePaths('team', candidate.sessionId, undefined, { omcRoot: candidate.omcRoot });
  if (readValid(sessionScoped, TeamStateSchema, 'team state')?.active === true) return true;
  const teams = join(candidate.omcRoot, 'state', 'team');
  return (ifExists(() => readdirSync(teams)) ?? []).some((name) => {
    const team = readValid(join(teams, name, 'config.json'), TeamConfigSchema, 'team config');
    return team?.leader_session_id === candidate.sessionId && team.lifecycle_state !== 'stopped';
  });
}

interface AgeVerdict {
  reason: 'too old' | 'stopped before the restart';
  at: string;
}

/** Verdicts are keyed by the interruption they judged, so a verdict never applies to another interruption of the same session. */
function verdictKey(sessionId: string, interruption: string): string {
  return `${sessionId}\0${interruption}`;
}

/** The newest activity of one start, kept across `auto` runs after its newest session resumed and left the scan. */
interface AgeCutoff {
  boot_time: number | null;
  newest_ms: number;
  at: string;
  /** The machine that recorded the cutoff. A cutoff saved before this field existed has none and still applies (conservatively). */
  machine_id?: string;
  /** The host name that recorded the cutoff, alongside the machine id: containers can share a machine id. */
  hostname?: string;
}

interface AgeRow {
  candidate: AgeSession;
  at: number;
  boot: number | null;
}

function ageCutoffsPath(globalRoot: string): string {
  return join(globalRoot, 'recover', 'age-cutoffs.json');
}

const AgeCutoffSchema = z
  .object({
    boot_time: z.number().finite().nullable(),
    newest_ms: z.number().finite(),
    at: z.string().refine((at) => !Number.isNaN(Date.parse(at))),
    machine_id: z.string().optional(),
    hostname: z.string().optional(),
  })
  .passthrough();

const AgeCutoffFileSchema = z.object({ schema_version: z.literal(1), cutoffs: z.array(AgeCutoffSchema) }).passthrough();

/** The saved cutoffs file. A field this code does not know is kept on the file and on each cutoff, so a later write does not drop it. */
type AgeCutoffFile = { schema_version: 1; cutoffs: AgeCutoff[]; [field: string]: unknown };

/** The saved cutoffs file; an empty one only when the file does not exist. Read, parse, and validation failures throw, naming the file, so a run stops instead of dropping its durable cutoffs. */
function readAgeCutoffs(globalRoot: string): AgeCutoffFile {
  const path = ageCutoffsPath(globalRoot);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schema_version: 1, cutoffs: [] };
    throw error;
  }
  const parsed = AgeCutoffFileSchema.safeParse(parseJsonFile(path, raw));
  if (!parsed.success) {
    throw new Error(`${path} is not a valid age cutoffs file: ${parsed.error.issues.map((issue) => [...issue.path, issue.message].join(': ')).join('; ')}`);
  }
  return parsed.data;
}

function sameStart(a: unknown, b: unknown): boolean {
  return typeof a === 'number' && typeof b === 'number'
    ? Math.abs(a - b) <= BOOT_CHANGE_TOLERANCE_SECONDS
    : String(a) === String(b);
}

/**
 * A cutoff governs only the machine it names: each of its machine id and host name that it has must match. A legacy cutoff with neither
 * applies conservatively everywhere.
 */
function sameMachine(entry: AgeCutoff, machineId: string, hostname: string): boolean {
  if (entry.machine_id === undefined && entry.hostname === undefined) return true;
  return (entry.machine_id === undefined || entry.machine_id === machineId)
    && (entry.hostname === undefined || entry.hostname === hostname);
}

/**
 * Records the newest activity of each start among the sessions a restart interrupted (`boot-changed`), so a later `auto` run keeps its
 * cutoff after the newest of them resumed. A host-exited session did not end with a restart, so its activity is not recorded.
 * Each row is activity from before a resume (ageVerdicts checks that), so it is saved even when its session resumed since.
 * The caller holds the age-cutoffs lock.
 */
function writeAgeCutoffs(globalRoot: string, rows: AgeRow[]): void {
  const path = ageCutoffsPath(globalRoot);
  const nowMs = Date.now();
  const machineId = machineIdNow();
  const hostname = hostnameNow();
  const file = readAgeCutoffs(globalRoot);
  const cutoffs = file.cutoffs;
  for (const row of rows) {
    // Every saved estimate whose start matches the row still governs it through sameStart() at verdict time, so all of them get a
    // fresh retention timestamp; refreshing only an exact boot match would let retention prune a cutoff that still applies.
    // Only the row's own estimate takes its activity: a session within tolerance of another estimate need not be within tolerance of the row.
    // Another machine's cutoff never governs or refreshes this machine's rows.
    const matching = cutoffs.filter((entry) => sameMachine(entry, machineId, hostname) && sameStart(entry.boot_time, row.boot));
    for (const entry of matching) {
      if (entry.boot_time === row.boot) entry.newest_ms = Math.max(entry.newest_ms, row.at);
      entry.at = new Date(nowMs).toISOString();
    }
    // Each distinct boot estimate is kept on its own: tolerance matches pairwise at verdict time, so merging into one entry would
    // hide the estimate from sessions that are not within tolerance of it.
    if (!matching.some((entry) => entry.boot_time === row.boot)) {
      cutoffs.push({ boot_time: row.boot, newest_ms: row.at, at: new Date(nowMs).toISOString(), machine_id: machineId, hostname });
    }
  }
  const kept = cutoffs.filter((entry) => nowMs - Date.parse(entry.at) < AGE_CUTOFF_RETENTION_MS);
  atomicWriteFileSync(path, `${JSON.stringify({ ...file, schema_version: 1, cutoffs: kept }, null, 2)}\n`);
}

/**
 * The sessions a restart interrupted (`boot-changed`) that `auto` leaves out for their age, by session id. Too old: the last
 * activity is more than 24 h before the boot. Stopped before the restart: it is more than 30 min older than the newest activity of
 * its start, which is the sessions whose boot time differs from its own by no more than BOOT_CHANGE_TOLERANCE_SECONDS (the rule
 * scan.ts uses to tell a restart). Only restart-interrupted sessions take part: a host-exited session of the current start is not
 * resumed by auto, and after a quick reboot its boot estimate can be within tolerance of a restart's, so what it writes in this boot
 * must not count as the newest activity of that start. Records without a boot time are grouped with each other. Saved cutoffs count as
 * the newest of their start, so a start does not shrink when its newest session resumed and left the scan. A session without any
 * readable activity is not judged.
 */
function ageVerdicts(
  candidates: AgeSession[],
  bootTime: number,
  savedCutoffs: readonly AgeCutoff[],
): { verdicts: Map<string, AgeVerdict>; rows: AgeRow[] } {
  const rows: AgeRow[] = candidates.flatMap((candidate) => {
    // Host-exited sessions do not end with a restart: they are neither judged nor part of another start's cohort.
    if (candidate.reason !== 'boot-changed') return [];
    // The record is read on both sides of the activity read. A resume between the two reads can write the activity that is read, and
    // then its time is not one from before the restart, which is the only time that counts: the run stops instead of judging it.
    const recordBefore = interruptionOfRecord(readSessionRecoverRecordStrict(candidate.omcRoot, candidate.sessionId));
    const at = lastActivityMs(candidate);
    const recordAfter = interruptionOfRecord(readSessionRecoverRecordStrict(candidate.omcRoot, candidate.sessionId));
    if (recordBefore !== recordAfter) throw new Error(`${candidate.sessionId}: its session record changed while its activity was read`);
    // Another window may have resumed the session since the scan: its record then no longer names this interruption. What it did
    // since this boot can come from that resume and is not part of the cohort. Activity from before this boot cannot, so it
    // still counts: without it, older sessions of its start would be resumed.
    const resumed = recordAfter !== candidate.interruption;
    if (at === undefined || (resumed && at > bootTime * 1000)) return [];
    return [{ candidate, at, boot: candidate.bootTime }];
  });
  const verdicts = new Map<string, AgeVerdict>();
  const machineId = machineIdNow();
  const hostname = hostnameNow();
  for (const row of rows) {
    if (isActiveTeamLeader(row.candidate)) continue;
    const newest = Math.max(
      ...rows.filter((other) => sameStart(other.boot, row.boot)).map((other) => other.at),
      ...savedCutoffs.filter((entry) => sameMachine(entry, machineId, hostname) && sameStart(entry.boot_time, row.boot)).map((entry) => entry.newest_ms),
    );
    let reason: AgeVerdict['reason'] | null = null;
    if (row.at < bootTime * 1000 - TOO_OLD_MS) reason = 'too old';
    else if (newest - row.at > STOPPED_BEFORE_RESTART_MS) reason = 'stopped before the restart';
    if (reason) verdicts.set(verdictKey(row.candidate.sessionId, row.candidate.interruption), { reason, at: new Date(row.at).toISOString() });
  }
  return { verdicts, rows };
}

/**
 * Age verdicts whose saved cutoff snapshot and cutoff save happen under the age-cutoffs lock. A concurrent `auto` that saves a cutoff
 * cannot then resume the newest session and have SessionStart rewrite its record while this run judges from an older snapshot.
 * Throws when the lock cannot be taken, a session record, its activity or the saved cutoffs cannot be read, or they cannot be saved: without them, a later run could resume what this one leaves out.
 */
function ageVerdictsLocked(
  globalRoot: string,
  candidates: AgeSession[],
  bootTime: number,
): Map<string, AgeVerdict> {
  const path = ageCutoffsPath(globalRoot);
  mkdirSync(dirname(path), { recursive: true });
  return withFileLockSync(`${path}.lock`, () => {
    const { verdicts, rows } = ageVerdicts(candidates, bootTime, readAgeCutoffs(globalRoot).cutoffs);
    if (rows.length > 0) writeAgeCutoffs(globalRoot, rows);
    return verdicts;
  }, AGE_CUTOFF_LOCK_OPTIONS);
}

/** The fields `list --json --teams` prints for one interrupted team. */
function teamListing(team: InterruptedTeam): Record<string, unknown> {
  return {
    name: team.name,
    projectRoot: team.projectRoot,
    cwd: team.cwd,
    workers: team.config.workers.length,
    sleep: team.config.sleep?.phase ?? null,
    tooOld: team.tooOld,
  };
}

export async function recoverListCommand(options: ScanSettings & { json?: boolean; teams?: boolean } = {}, out: Out = console.log): Promise<number> {
  const { globalRoot, bootTime } = settings(options);
  const machineProblem = machineIdProblem();
  if (machineProblem) {
    out(`machine id could not be read: ${machineProblem}; nothing listed`);
    return 1;
  }
  const { candidates: scanned, unknown: scannedUnknown } = scanAll(options);
  const offers = readOffers(globalRoot);
  const teamScan = scanInterruptedTeams({ globalRoot, bootTime });
  // Without a readable offers file nothing is dismissed or marked failed: the list still works.
  const shown = scanned
    .filter((candidate) => !isDismissed(offers, targetOf(candidate)))
    .map((candidate) => ({ candidate, offer: offers.ok ? offerOfInterruption(offers.offers, targetOf(candidate)) : undefined }));
  // A dismissed unknown session is hidden the same way, until its record changes.
  const unknown = scannedUnknown.filter((session) => {
    const target = unknownTargetOf(globalRoot, session);
    return target === undefined || !isDismissed(offers, target);
  });
  // A team whose leader was dismissed is hidden the same way.
  const teams = teamScan.teams.filter((team) => {
    const target = teamLeaderTarget(team, bootTime);
    return target === undefined || !isDismissed(offers, target);
  });
  if (options.json) {
    out(JSON.stringify(options.teams ? teams.map(teamListing) : shown.map(({ candidate }) => listedFields(candidate))));
    return 0;
  }
  if (!offers.ok) out(`${offersUnreadableMessage(globalRoot)}: dismissed and failed offers are not applied`);
  if (shown.length === 0 && unknown.length === 0 && teams.length === 0) out('no interrupted sessions');
  for (const { candidate, offer } of shown) {
    const failed = offer?.state === 'failed' ? `  failed: ${offer.reason ?? 'unknown reason'}` : '';
    out(`${candidate.sessionId}  ${candidate.kind}  ${candidate.reason}  ${candidate.cwd}${failed}`);
  }
  // The host of these could not be read this time, so their state is unknown. Neither resume nor auto touches them.
  for (const session of unknown) out(`${session.sessionId}  unknown  host-unreadable  ${session.cwd}`);
  for (const team of teams) out(`team ${team.name}  interrupted  ${team.config.workers.length} workers  ${team.cwd}`);
  for (const file of teamScan.unreadable) out(`could not be read: ${file}`);
  return 0;
}

/**
 * The plugin folder of the saved config directory (the default one when none is saved) is found again by the host; any other saved
 * plugin root is passed explicitly.
 */
/** The path with its links resolved; a path that does not exist is only resolved. */
function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Both paths are compared as written and with their links resolved: `omc launch` links the plugins folder of its config dir into the host's. */
export function isHostPluginDir(root: string, configDir: string | null): boolean {
  const hostPlugins = join(configDir ?? getDefaultClaudeConfigDir(), 'plugins');
  const within = (target: string, dir: string): boolean => target === dir || target.startsWith(`${dir}${sep}`);
  return within(resolve(root), resolve(hostPlugins)) || within(realOrResolved(root), realOrResolved(hostPlugins));
}

function sessionName(sid: string): string {
  return `omc-recover-${sid.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`;
}

function resumesWithin(globalRoot: string, sid: string, nowMs: number): number {
  return readJsonLinesFile(resumeLogPath(globalRoot)).filter((row) => {
    const entry = row as { sessionId?: unknown; event?: unknown; ts?: unknown };
    return entry.sessionId === sid
      && entry.event === 'resume'
      && typeof entry.ts === 'string'
      && nowMs - Date.parse(entry.ts) < RESUME_WINDOW_MS;
  }).length;
}

/** Records the end of a reservation. A write that fails is reported, not thrown: the resume has already happened or failed. */
function settleSafely(
  sid: string,
  globalRoot: string,
  target: OfferTarget,
  owner: ReservationOwner,
  failure: string | null,
  out: Out,
): void {
  try {
    settleOffer(globalRoot, target, owner, failure, Date.now());
  } catch (error) {
    out(`${sid}: offers.json not updated: ${errorMessage(error)}`);
  }
}

/**
 * The command a resumed session runs in its tmux pane. On native Windows the command starts with
 * `set "NoDefaultCurrentDirectoryInExePath=1" && `, as `omc launch` does, so cmd does not find claude in the working directory.
 * The unset of a saved-config variable is joined with `&`: `set "X="` reports an error in cmd when X is not set, and `&&` would
 * stop the chain before claude starts. The whole command then goes through the cmd wrapper, because the pane shell may be
 * PowerShell. POSIX is unchanged.
 */
function buildResumeCommand(argv: string[], env: Record<string, string>, unsetNames: string[]): string {
  if (!isNativeWindowsShell()) return buildTmuxShellCommandWithEnv('claude', argv, env, unsetNames);
  const securityPrefix = 'set "NoDefaultCurrentDirectoryInExePath=1" && ';
  const unsetPrefix = unsetNames.map((name) => `set "${name}=" & `).join('');
  return wrapWithLoginShell(`${securityPrefix}${unsetPrefix}${buildTmuxShellCommandWithEnv('claude', argv, env)}`);
}

/**
 * The command that resumes a candidate in its tmux pane. `extraEnv` joins the variables of the resumed session, but OMC_RECOVER=1 and the
 * saved config dir win over it: without a saved config dir CLAUDE_CONFIG_DIR is removed from the environment.
 */
function resumeCommand(candidate: RecoverCandidate, prompt: string, extraEnv: Record<string, string>, allowBypass: boolean): string {
  const argv = ['--resume', candidate.sessionId];
  if (candidate.pluginRoot && !isHostPluginDir(candidate.pluginRoot, candidate.configDir)) argv.push('--plugin-dir', candidate.pluginRoot);
  if (candidate.permissionMode === 'bypassPermissions' && allowBypass) argv.push('--dangerously-skip-permissions');
  argv.push(prompt);
  // OMC_RECOVER=1 in the tmux session: the resumed session records its host again, so the next interruption can be found.
  const tmuxEnv: Record<string, string> = { ...extraEnv, OMC_RECOVER: '1' };
  if (candidate.configDir) tmuxEnv.CLAUDE_CONFIG_DIR = candidate.configDir;
  else delete tmuxEnv.CLAUDE_CONFIG_DIR;
  // Without a saved config dir the session uses ~/.claude: a CLAUDE_CONFIG_DIR inherited from the tmux server or from omc is removed.
  return buildResumeCommand(argv, tmuxEnv, candidate.configDir ? [] : ['CLAUDE_CONFIG_DIR']);
}

/** The variables that mark this process as a service. They are kept from the tmux server that resumes a session. */
const SERVICE_MARKER_VARS = ['OMC_SERVICE', 'OMC_SERVICE_NAME', 'OMC_SERVICE_LAUNCHER'];

/**
 * Starts the resumed session in a detached tmux session and returns the id of its pane. The caller checks the resume limit and
 * reserves and settles the interruption; a tmux failure throws.
 */
export function launchResumed(candidate: RecoverCandidate, prompt: string, extraEnv: Record<string, string>, allowBypass: boolean): string {
  const command = resumeCommand(candidate, prompt, extraEnv, allowBypass);
  // A tmux server started here takes its environment from this process: the settings.json values and the service markers stay out of it,
  // and the shell values stay in. A service marker is taken whether or not settings.json loaded it: a daemon started by hand in that server
  // would otherwise take itself for a service.
  const taken = takeLoadedSwitches();
  const markers: Record<string, string> = {};
  for (const name of SERVICE_MARKER_VARS) {
    const value = process.env[name];
    if (value === undefined) continue;
    markers[name] = value;
    delete process.env[name];
  }
  try {
    return tmuxExec(
      ['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', sessionName(candidate.sessionId), '-c', candidate.cwd, command],
      { stripTmux: true },
    ).trim();
  } finally {
    Object.assign(process.env, taken, markers);
  }
}

/** The owner of a reservation that tmux may start for, or the exit code of the refusal. */
type LaunchGate = { owner: ReservationOwner } | { code: number };

/**
 * Checks the resume limit, then reserves the interruption of a candidate and marks it launching, before tmux starts. A refusal is printed,
 * except an interruption that auto finds dismissed or failed, which gives code 0 and no line.
 */
function reserveForLaunch(sid: string, candidate: RecoverCandidate, globalRoot: string, options: ResumeOptions, out: Out): LaunchGate {
  if (resumesWithin(globalRoot, sid, Date.now()) >= RESUMES_PER_WINDOW) {
    appendJsonLine(resumeLogPath(globalRoot), { ts: new Date().toISOString(), sessionId: sid, event: 'operator_required' });
    out(`${sid}: resumed ${RESUMES_PER_WINDOW} times in five minutes; operator required`);
    return { code: 3 };
  }
  // Reserved before tmux starts: another process resuming the same interruption is refused until this one settles it.
  const target = targetOf(candidate);
  const lookup = options.processInfo ?? processInfo;
  let reserved: ReserveResult;
  try {
    reserved = reserveOffer(globalRoot, candidate.omcRoot, target, lookup, Date.now(), {
      auto: options.auto,
    });
  } catch (error) {
    out(`${sid}: ${errorMessage(error)}; not resumed`);
    return { code: 1 };
  }
  if (reserved.outcome !== 'reserved') {
    if (reserved.outcome === 'settled') return { code: 0 };
    if (reserved.outcome === 'started') {
      out(`${sid}: already resumed; not resumed again until its record changes or ten minutes pass`);
      return { code: 2 };
    }
    if (reserved.outcome === 'held') {
      out(`${sid}: another process is resuming it; not resumed`);
      return { code: 2 };
    }
    out(`${sid}: session record changed after the scan; not resumed`);
    return { code: 2 };
  }
  const { owner } = reserved;
  try {
    const marked = markLaunching(globalRoot, candidate.omcRoot, target, owner, Date.now());
    if (marked !== 'marked') {
      out(`${sid}: ${marked === 'held' ? 'another process is resuming it' : 'session record changed after the scan'}; not resumed`);
      return { code: 2 };
    }
  } catch (error) {
    out(`${sid}: ${errorMessage(error)}; not resumed`);
    return { code: 1 };
  }
  return { owner };
}

function resumeOne(
  sid: string,
  candidate: RecoverCandidate | undefined,
  unknown: boolean,
  globalRoot: string,
  options: ResumeOptions,
  out: Out,
): number {
  if (!candidate) {
    out(unknown ? `${sid}: host could not be read; not resumed` : `${sid}: not an interrupted session`);
    return 2;
  }
  if (candidate.kind === 'degraded_history') {
    out(`${sid}: degraded_history (transcript missing or unreadable); not resumed`);
    return 2;
  }
  if (!existsSync(candidate.cwd)) {
    out(`${sid}: saved cwd ${candidate.cwd} does not exist; not resumed`);
    return 2;
  }

  const allowBypass = options.allowBypass === true;
  if (candidate.permissionMode === 'bypassPermissions') {
    if (!allowBypass) out(`${sid}: permission mode not restored (bypassPermissions); pass --allow-bypass to pass the skip flag`);
  } else if (candidate.permissionMode === null) {
    out(`${sid}: permission mode not recorded; resumed in the default mode`);
  }
  const prompt = options.prompt ?? DEFAULT_RESUME_PROMPT;
  if (options.dryRun) {
    out(`${sid}: ${resumeCommand(candidate, prompt, {}, allowBypass)}`);
    return 0;
  }

  const launch = reserveForLaunch(sid, candidate, globalRoot, options, out);
  if (!('owner' in launch)) return launch.code;
  const { owner } = launch;
  const target = targetOf(candidate);
  try {
    launchResumed(candidate, prompt, {}, allowBypass);
  } catch (error) {
    const reason = `tmux did not start the session: ${errorMessage(error)}`;
    settleSafely(sid, globalRoot, target, owner, reason, out);
    out(`${sid}: ${reason}`);
    return 1;
  }
  settleSafely(sid, globalRoot, target, owner, null, out);
  appendJsonLine(resumeLogPath(globalRoot), { ts: new Date().toISOString(), sessionId: sid, event: 'resume' });
  out(`${sid}: resumed in tmux session ${sessionName(sid)} (cwd ${candidate.cwd})`);
  return 0;
}

export async function recoverResumeCommand(sids: string[], options: ResumeOptions = {}, out: Out = console.log): Promise<number> {
  const { globalRoot, bootTime } = settings(options);
  if (!readOffers(globalRoot).ok) {
    out(offersUnreadableMessage(globalRoot));
    return 1;
  }
  const machineProblem = machineIdProblem();
  if (machineProblem) {
    out(`machine id could not be read: ${machineProblem}; nothing resumed`);
    return 1;
  }
  const max = options.max ?? DEFAULT_MAX_RESUMES;
  for (const sid of sids.slice(max)) out(`${sid}: skipped, over --max ${max}`);

  if (!options.dryRun && (!isTmuxAvailable() || !isClaudeAvailable())) {
    out('omc recover resume needs tmux and claude on PATH');
    return 1;
  }

  const { candidates, unknown } = scanSessions({ globalRoot, bootTime, processInfo: options.processInfo });
  const byId = new Map(candidates.map((candidate) => [candidate.sessionId, candidate]));
  const unknownIds = new Set(unknown.map((session) => session.sessionId));
  let code = 0;
  for (const sid of sids.slice(0, max)) {
    code = Math.max(code, resumeOne(sid, byId.get(sid), unknownIds.has(sid), globalRoot, options, out));
  }
  return code;
}

/** What a team's resume needs from this run of `auto`. */
interface TeamRun {
  options: ResumeOptions;
  globalRoot: string;
  bootTime: number;
  out: Out;
  /** The session ids of the team leaders this run took on. Each is reported by its team, so it is not resumed again as a session. */
  takenLeaders: Set<string>;
}

/** The error a wake report records when its team's leader was not resumed. */
const LEADER_NOT_RESUMED = 'leader_not_resumed';

/** The prompt a resumed leader gets: it reads the wake report until every helper of its team is back. */
function leaderPrompt(team: string): string {
  return [
    `The computer restarted. OMC is reopening the workers of team "${team}". Do not start replacements.`,
    `Run "omc team wake ${team} --report --wait 100". Repeat it until the list is complete, then continue leading the team.`,
  ].join(' ');
}

/** The launch variables a resumed leader gets: those of the first Claude helper, for the names this process does not set itself. */
function leaderLaunchEnv(team: InterruptedTeam): Record<string, string> {
  const helper = team.config.workers.find((worker) => (worker.launch_descriptor?.provider ?? worker.worker_cli) === 'claude');
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(helper?.launch_env ?? {})) {
    if (process.env[name] === undefined) env[name] = value;
  }
  return env;
}

/** Whether a session's recover record was written in the boot of this run, so the session was started since the restart. */
function recordedThisBoot(omcRoot: string, sid: string, bootTime: number): boolean {
  const recordedBoot = readRecoverRecord(omcRoot, sid)?.bootTime;
  return typeof recordedBoot === 'number' && Math.abs(recordedBoot - bootTime) <= BOOT_CHANGE_TOLERANCE_SECONDS;
}

/**
 * The socket of the tmux server a pane is on, which is the server a team moves into. Undefined when tmux names none, or when it cannot be
 * asked: the default server is then used, and the leader is not reported as not resumed for that.
 */
function socketOfPane(paneId: string, name: string, out: Out): string | undefined {
  try {
    const socket = tmuxExec(['display-message', '-p', '-t', paneId, '#{socket_path}'], { stripTmux: true, timeout: 5_000 }).trim();
    return socket === '' ? undefined : socket;
  } catch (error) {
    out(`team ${name}: the socket of the leader pane could not be read (${errorMessage(error)}); the default socket is used`);
    return undefined;
  }
}

/** The socket tmux uses when none is named: the user's default server under TMUX_TMPDIR or /tmp. Undefined where there is no user id. */
function defaultSocketPath(): string | undefined {
  const uid = process.getuid?.();
  return uid === undefined ? undefined : join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`, 'default');
}

/** The command that attaches to a session's window. It names the socket of the server when that is not the default socket. */
function attachCommandOf(session: string, socketPath: string | undefined): string {
  const server = socketPath !== undefined && socketPath !== defaultSocketPath() ? `-S ${shellQuote(socketPath)} ` : '';
  return `tmux ${server}attach -t ${session}`;
}

/** The part of a team a resume depends on, as the scan read it. Another value read later means the team changed since the scan. */
function teamStateOf(team: InterruptedTeam): string {
  const { lifecycle_state, instance_id, host_boot, sleep, leader_session_id } = team.config;
  return JSON.stringify([lifecycle_state, instance_id, host_boot, sleep, leader_session_id]);
}

/**
 * The candidate of a team's leader, read from its record alone. When the record's boot time matches the boot time the team recorded,
 * the record is from this machine, also after a rename of the host (a Mac that was renamed). A record whose host was forgotten has no
 * machine id or host name, so it is not taken on its boot time. A record whose machine id could not be read (machineIdUnreadable) has
 * no machine id either, so it is dropped the same way.
 */
function leaderCandidate(team: InterruptedTeam, bootTime: number): RecoverCandidate | null {
  const sessionId = team.config.leader_session_id;
  const hostBoot = team.config.host_boot;
  if (sessionId === undefined || hostBoot === undefined) return null;
  const record = readRecoverRecord(team.omcRoot, sessionId);
  const recordedBoot = record?.bootTime;
  const sameMachine = typeof recordedBoot === 'number' && Math.abs(recordedBoot - hostBoot.boot_time) <= BOOT_CHANGE_TOLERANCE_SECONDS
    && typeof record?.machineId === 'string' && typeof record?.hostname === 'string';
  return candidateForSession({ omcRoot: team.omcRoot, projectRoot: team.projectRoot, sessionId, bootTime, sameMachine });
}

/** The dismissal target of a team's leader, as auto and resume read it. Undefined when the leader has no record to key it by. */
function teamLeaderTarget(team: InterruptedTeam, bootTime: number): DismissTarget | undefined {
  const leader = leaderCandidate(team, bootTime);
  return leader === null ? undefined : { ...targetOf(leader), omcRoot: leader.omcRoot };
}

/**
 * Resumes a team's leader in a tmux pane and wakes the team with that pane. Exit 2 when the leader is not resumed, and nothing of the team
 * is woken then. The wake report is begun before the leader starts, so the leader does not read the report of an earlier wake.
 */
async function resumeLeaderAndWake(team: InterruptedTeam, run: TeamRun): Promise<number> {
  const { name, projectRoot } = team;
  const { out, globalRoot, options } = run;
  const notResumed = (): number => {
    out(`team ${name}: leader session not resumed; open claude in the project and run omc team takeover ${name}`);
    return 2;
  };
  // A Claude session that is not the leader would be refused the wake after the leader had started, so it is refused here, before
  // anything starts. The leader is then not resumed as a session either.
  const { isForeignLeaderSession } = await import('../../team/team-wake.js');
  if (isForeignLeaderSession(team.config)) {
    if (team.config.leader_session_id !== undefined) run.takenLeaders.add(team.config.leader_session_id);
    out(`team ${name}: this Claude session is not its leader; run omc recover auto from a plain terminal. Nothing resumed.`);
    return 2;
  }
  const leader = leaderCandidate(team, run.bootTime);
  if (leader === null) {
    const recordedSid = team.config.leader_session_id;
    if (recordedSid !== undefined && recordedThisBoot(team.omcRoot, recordedSid, run.bootTime)) {
      out(`${recordedSid}: already running since this restart; run omc team wake ${name} in it`);
      return 2;
    }
    out(`${recordedSid ?? 'leader'}: no restart record on this machine; not resumed`);
    return notResumed();
  }
  const sid = leader.sessionId;
  run.takenLeaders.add(sid);
  if (leader.kind === 'degraded_history') {
    out(`${sid}: degraded_history (transcript missing or unreadable); not resumed`);
    return notResumed();
  }
  if (!existsSync(leader.cwd)) {
    out(`${sid}: saved cwd ${leader.cwd} does not exist; not resumed`);
    return notResumed();
  }
  if (leader.permissionMode === 'bypassPermissions' && options.allowBypass !== true) {
    out(`${sid}: permission mode not restored (bypassPermissions); pass --allow-bypass to pass the skip flag`);
  }
  const launch = reserveForLaunch(sid, leader, globalRoot, { ...options, auto: true }, out);
  if (!('owner' in launch)) {
    if (launch.code === 0) out(`${sid}: dismissed or failed earlier; not resumed`);
    return notResumed();
  }
  const { owner } = launch;
  const target = targetOf(leader);
  const { beginWakeReport, failWakeReport, wakeTeam } = await import('../../team/team-wake.js');
  const endReport = (error: string): void => {
    try {
      failWakeReport(name, projectRoot, error);
    } catch (endError) {
      out(`team ${name}: wake report not ended: ${errorMessage(endError)}`);
    }
  };
  let begun = false;
  let paneId = '';
  let socketPath: string | undefined;
  let leaderState: WakeLeaderState = 'unknown';
  let failure: string | null = null;
  try {
    await beginWakeReport(name, projectRoot, 'restart');
    begun = true;
    paneId = launchResumed(leader, leaderPrompt(name), leaderLaunchEnv(team), options.allowBypass === true);
    socketPath = socketOfPane(paneId, name, out);
    appendJsonLine(resumeLogPath(globalRoot), { ts: new Date().toISOString(), sessionId: sid, event: 'resume' });
    const state: LeaderResumeState = await settleLeaderResume(paneId);
    if (state === 'gone') failure = 'the leader pane was gone after the resume';
    else leaderState = state;
  } catch (error) {
    failure = `could not be resumed: ${errorMessage(error)}`;
  }
  settleSafely(sid, globalRoot, target, owner, failure, out);
  if (failure !== null) {
    out(`${sid}: ${failure}`);
    if (begun) endReport(LEADER_NOT_RESUMED);
    return notResumed();
  }
  // Only a leader that may wait for an answer is named with a way to attach to its window.
  const attachWith = attachCommandOf(sessionName(sid), socketPath);
  const attach = leaderState === 'ready' ? undefined : `Attach with: ${attachWith}`;
  if (attach !== undefined) out(`team ${name}: the leader may be waiting for an answer; attach with ${attachWith}`);
  let result: WakeTeamResult;
  try {
    result = await wakeTeam(name, projectRoot, { host: { paneId, socketPath, leader: leaderState, attach } });
  } catch (error) {
    endReport(errorMessage(error));
    out(`team ${name}: could not be woken: ${errorMessage(error)}`);
    return 2;
  }
  // A wake that refused, or found the team awake, writes no report, so the one begun above is ended here.
  if (result.report === null) endReport(result.reason ?? 'team_already_awake');
  for (const line of result.message.split('\n')) out(line);
  return result.code;
}

/**
 * Brings one interrupted team back and returns its exit code. A team that is too old or asleep is left alone. A partly asleep team has its
 * helpers parked and stays asleep. Any other team has its leader resumed first, then is woken with the leader's pane.
 */
async function resumeTeam(team: InterruptedTeam, run: TeamRun): Promise<number> {
  const { out } = run;
  if (team.tooOld) {
    // The age limits do not apply to an active team's leader, so without this the leader would take the session path.
    if (team.config.leader_session_id !== undefined) run.takenLeaders.add(team.config.leader_session_id);
    out(`team ${team.name}: too old; not resumed`);
    return 0;
  }
  const phase = team.config.sleep?.phase;
  if (phase === 'asleep') {
    out(`team ${team.name}: asleep; wake it with omc team wake ${team.name}`);
    return 0;
  }
  const instanceId = team.config.instance_id;
  if (instanceId === undefined) {
    out(`team ${team.name}: no instance id; not resumed`);
    return 2;
  }
  if (phase === 'partial') {
    const { parkTeamAfterRestart } = await import('../../team/team-relocate.js');
    const parked = await parkTeamAfterRestart(team.name, team.projectRoot, instanceId, 'asleep');
    if (!parked.ok) {
      out(`team ${team.name}: could not be parked: ${parked.message}`);
      return 2;
    }
    out(`team ${team.name}: asleep; wake it with omc team wake ${team.name}`);
    return 0;
  }
  return resumeLeaderAndWake(team, run);
}

/** Resumes every session a restart interrupted, after the boot time changed. Needs OMC_RECOVER=1. */
export async function recoverAutoCommand(
  options: ScanSettings & { max?: number; prompt?: string; allowBypass?: boolean } = {},
  out: Out = console.log,
): Promise<number> {
  if (process.env.OMC_RECOVER !== '1') {
    out('omc recover auto needs OMC_RECOVER=1');
    return 1;
  }
  const { globalRoot, bootTime } = settings(options);
  const offers = readOffers(globalRoot);
  if (!offers.ok) {
    out(offersUnreadableMessage(globalRoot));
    return 1;
  }
  // The scan and the saved cutoffs compare it. Once read it stays the same for this run.
  const machineProblem = machineIdProblem();
  if (machineProblem) {
    out(`machine id could not be read: ${machineProblem}; nothing resumed`);
    return 1;
  }
  const { candidates, unknown, ageOnly, unreadable } = scanAll(options);
  // A session missing from the scan could be the newest of its start: without it, the older ones would look recent enough.
  if (unreadable.length > 0) {
    for (const file of unreadable) out(`could not be read: ${file}`);
    out('the scan is not complete; nothing resumed');
    return 1;
  }
  // These hosts could not be read this time: nothing is resumed for them, and the operator is told why.
  for (const session of unknown) out(`${session.sessionId}: host could not be read; not resumed`);
  let verdicts: Map<string, AgeVerdict>;
  try {
    // A session that cannot be judged can be the newest of its start: it is not resumed, but its activity counts.
    verdicts = ageVerdictsLocked(globalRoot, [...candidates, ...ageOnly], bootTime);
  } catch (error) {
    // A resumed session leaves the scan, and only the saved cutoff then keeps the older ones of its start out of a later run.
    out(`age cutoffs not available: ${errorMessage(error)}; nothing resumed`);
    return 1;
  }
  const teamScan = scanInterruptedTeams({ globalRoot, bootTime });
  if (teamScan.teams.length > 0 && (!isTmuxAvailable() || !isClaudeAvailable())) {
    out('omc recover auto needs tmux and claude on PATH to resume teams; nothing resumed');
    return 1;
  }
  // Teams first, one at a time: an error in one team does not stop the next.
  const run: TeamRun = { options, globalRoot, bootTime, out, takenLeaders: new Set() };
  let code = 0;
  for (const snapshot of teamScan.teams) {
    try {
      // Each team is read again before it is acted on. A team changed since the scan is left alone, and so is its leader.
      const team = scanInterruptedTeams({ globalRoot, bootTime }).teams.find((item) => item.omcRoot === snapshot.omcRoot && item.name === snapshot.name);
      if (team === undefined || teamStateOf(team) !== teamStateOf(snapshot)) {
        out(`team ${snapshot.name}: changed since the scan; not resumed`);
        if (snapshot.config.leader_session_id !== undefined) run.takenLeaders.add(snapshot.config.leader_session_id);
        continue;
      }
      code = Math.max(code, await resumeTeam(team, run));
    } catch (error) {
      out(`team ${snapshot.name}: ${errorMessage(error)}`);
      code = Math.max(code, 1);
    }
  }
  // A team file that cannot be read may hide its leader, so the sessions are not resumed then, as with an unreadable session record.
  if (teamScan.unreadable.length > 0) {
    for (const file of teamScan.unreadable) out(`could not be read: ${file}`);
    out('the team scan is not complete; sessions not resumed');
    return Math.max(code, 1);
  }
  // A leader a team took on, or that a too old team left out, is not resumed a second time as a session. Any other leader
  // (asleep, partly asleep) takes the session path; the age limits do not apply to an active team's leader (isActiveTeamLeader).
  const sids: string[] = [];
  for (const candidate of candidates) {
    if (candidate.reason !== 'boot-changed' || candidate.kind === 'degraded_history') continue;
    if (run.takenLeaders.has(candidate.sessionId)) continue;
    // A dismissed or failed interruption is not offered again by auto; an explicit resume still takes it.
    const offer = offerOfInterruption(offers.offers, targetOf(candidate));
    if (offer?.state === 'dismissed' || offer?.state === 'failed') continue;
    const verdict = verdicts.get(verdictKey(candidate.sessionId, candidate.interruption));
    if (verdict) {
      out(`${candidate.sessionId}: skipped, ${verdict.reason} (last activity ${verdict.at})`);
      continue;
    }
    sids.push(candidate.sessionId);
  }
  if (sids.length === 0) return code;
  return Math.max(code, await recoverResumeCommand(sids, { ...options, auto: true }, out));
}

/**
 * Dismisses the sessions `list` shows: interrupted ones, the leaders of interrupted teams, and ones whose host could not be read. They
 * leave `list` (and `auto`, for an interrupted one) until their record changes. A dismissed team keeps its files. `resume <id>` still
 * resumes an interrupted one. A session whose resume another live process holds is not dismissed (exit 2), so the dismissal cannot hand
 * it to a second resume.
 */
export async function recoverDismissCommand(
  sids: string[],
  options: ScanSettings & { all?: boolean } = {},
  out: Out = console.log,
): Promise<number> {
  const { globalRoot, bootTime } = settings(options);
  if (!readOffers(globalRoot).ok) {
    out(offersUnreadableMessage(globalRoot));
    return 1;
  }
  const machineProblem = machineIdProblem();
  if (machineProblem) {
    out(`machine id could not be read: ${machineProblem}; nothing dismissed`);
    return 1;
  }
  const { candidates, unknown } = scanAll(options);
  const listed: DismissTarget[] = [
    ...candidates.map((candidate) => ({ ...targetOf(candidate), omcRoot: candidate.omcRoot })),
    ...unknown.flatMap((session) => unknownTargetOf(globalRoot, session) ?? []),
  ];
  // A team's leader is listed too, though its session is no candidate when its turn ended.
  for (const team of scanInterruptedTeams({ globalRoot, bootTime }).teams) {
    const target = teamLeaderTarget(team, bootTime);
    if (target !== undefined && !listed.some((item) => item.sessionId === target.sessionId)) listed.push(target);
  }
  const wanted = options.all ? listed.map((target) => target.sessionId) : sids;
  if (wanted.length === 0) {
    out('no interrupted sessions');
    return 0;
  }
  let code = 0;
  const found: DismissTarget[] = [];
  for (const sid of wanted) {
    const target = listed.find((item) => item.sessionId === sid);
    if (target) {
      found.push(target);
    } else {
      out(`${sid}: not an interrupted session`);
      code = 2;
    }
  }
  let result: DismissResult = { held: [], started: [], changed: [] };
  try {
    if (found.length > 0) result = dismissOffers(globalRoot, found, options.processInfo ?? processInfo, Date.now());
  } catch (error) {
    out(`offers.json not updated: ${errorMessage(error)}`);
    return 1;
  }
  for (const { sessionId } of found) {
    if (result.started.includes(sessionId)) {
      out(`${sessionId}: already resumed; not dismissed until its record changes or ten minutes pass`);
      code = 2;
    } else if (result.held.includes(sessionId)) {
      out(`${sessionId}: another process is resuming it; not dismissed`);
      code = 2;
    } else if (result.changed.includes(sessionId)) {
      out(`${sessionId}: session record changed after the scan; not dismissed`);
      code = 2;
    } else {
      out(`${sessionId}: dismissed`);
    }
  }
  return code;
}
