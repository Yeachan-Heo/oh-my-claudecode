/**
 * `omc jev status` - the state of the Jev judgment points on this machine.
 *
 * Reads the Jev environment (jevEnvironment: the process environment, then the env block of settings.json),
 * the judgment-point registry (scripts/lib/jev-points.mjs), the breaker and request-count files of
 * scripts/lib/jev-breaker.mjs and the last rows of shadow.jsonl and of its rotated archives. It sends no request and never prints the API
 * key, only whether one is set. Every value it returns passes withholdKeyFragments, and every line of its text passes
 * shownLine, and so is the error line as a whole, so a path, a log value or a label that holds part of the key is not
 * shown either. Its JSON prints the literal null in place of the object when a property name holds part of the key (shownJson).
 * A notice that the state
 * directories both exist passes keyCheckedWarning before it is printed. Outside a session the project anchor stands in for
 * CLAUDE_PROJECT_DIR, and a project config file that cannot be parsed is named in such a notice.
 */

import { closeSync, fstatSync, lstatSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { grantedThisMinute } from '../../../scripts/lib/jev-breaker.mjs';
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { servedModelForLog } from '../../../scripts/lib/jev-private-paths.mjs';
import { openRegularFile, readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { holdsPartOfKey, withheldText } from '../../../scripts/lib/jev-key-check.mjs';
import { jevProfileSelection } from '../../../scripts/lib/jev-profile.mjs';
import { endpointProfileText, JEV_DEFAULT_ENDPOINT, NAMED_ONLY_POINTS, parseJevConfig, type JevConfig, type JevCoreConfig } from '../../hooks/jev/config.js';
import {
  jevEnvironment,
  readJevLiveState,
  readPointStates,
  type JevPointLiveState,
  type JevPointState,
  type JevSettingsFile,
} from '../../hooks/jev/live-state.js';
import { JUDGMENT_POINTS } from '../../hooks/jev/points.js';
import { resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { parseJsonc } from '../../utils/jsonc.js';
import { JEV_POINTS } from '../../../scripts/lib/jev-points.mjs';
import type { JevPointStatus as RegistryStatus } from '../../../scripts/lib/jev-points.mjs';

/** The fields of the judgment-point registry this command reads; `JEV_POINTS` has them. */
export type JevRegistry = Readonly<Partial<Record<string, { status: RegistryStatus; calibrationModel: string }>>>;

/** The calibration version the registry records when it has none. */
export const NOT_RECORDED = 'not recorded';

export interface JevPointStatus {
  name: string;
  /** When the API key equals a state, this holds the withheld placeholder instead (withholdKeyFragments). */
  state: JevPointState;
  /** The point's status in the registry, or null when the registry does not list it. */
  registryStatus: RegistryStatus | null;
  /** The model version the point's thresholds were calibrated on, or NOT_RECORDED. */
  calibrationModel: string;
}

export interface JevStatus {
  /**
   * The most active state of any point; `off` when Jev is disabled. When the API key equals a state, this holds the withheld
   * placeholder instead (withholdKeyFragments).
   */
  state: JevPointState;
  /** Why no point runs, or null when at least one point runs. */
  reason: string | null;
  /**
   * 'set' or 'missing'. When the API key equals 'set', this holds the withheld placeholder instead (withholdKeyFragments).
   */
  apiKey: 'set' | 'missing';
  /** The endpoint without credentials, query or fragment. */
  endpoint: string;
  model: {
    requested: string;
    /** The last row of the shadow log, or of its rotated archives, that names the model which answered. */
    lastServed: { ts: string; model: string } | null;
  };
  /** The directory of the Jev logs that this status reads (OMC_JEV_LOG_DIR, else state/jev under the OMC root). */
  logDir: string;
  points: JevPointStatus[];
  /** The removed points that OMC_JEV still names (ignoredPointNames); the parser ignores them. */
  ignoredPoints: string[];
  /** The OMC_JEV_PROFILE value, and whether it names a known profile; null when the variable is unset. */
  profile: { name: string; known: boolean } | null;
  breaker: {
    enabled: boolean;
    /** The open breaker and the time it closes (ISO, UTC). */
    open: { until: string; reason: string } | null;
  };
  /** Requests the limit granted in the current UTC minute (the fold of its file); null without OMC_JEV_MAX_RPM. */
  requestsThisMinute: { count: number | string; limit: number | string } | null;
  /** The last row of the shadow log, or of its rotated archives, that is a degraded call (Jev failed and the twin decided). */
  lastError: { ts: string; point: string; detail: string } | null;
  /** The settings file the env block was read from; null when the environment was given without one. */
  settingsFile: JevSettingsFile | null;
}

const STATE_RANK: Record<JevPointState, number> = { off: 0, shadow: 1, active: 2 };
/** The bytes read for the last rows of the shadow log and its rotated archives, all the files counted together. */
const LOG_TAIL_BYTES = 256 * 1024;
/**
 * A rotated shadow log: rotateJevLog (src/hooks/jev/resolver.ts) names it shadow-<YYYYMMDD-HHmmss>-<pid>.jsonl, in UTC.
 * The group is the stamp. The process ID is not used to order the archives: two processes can rotate in the same second, and
 * the larger ID is not the later archive.
 */
const ROTATED_SHADOW_LOG = /^shadow-(\d{8}-\d{6})-\d+\.jsonl$/;

type LogRow = Record<string, unknown>;

/** Every judgment point: the declared ones, then the named-only points of OMC_JEV. */
export function jevPointNames(): string[] {
  const declared = Object.keys(JUDGMENT_POINTS);
  return [...declared, ...[...NAMED_ONLY_POINTS].filter((name) => !declared.includes(name))];
}

/** Points that no longer exist: an OMC_JEV entry that names one is ignored, and this command and `omc doctor jev` say so. */
const REMOVED_POINTS: readonly string[] = ['skill-trigger', 'task-size', 'slop-warning', 'ralph-verdict'];

/** The removed points that OMC_JEV names. Empty when Jev is switched off, since every entry is then ignored. */
export function ignoredPointNames(env: NodeJS.ProcessEnv, masterOff: boolean): string[] {
  if (masterOff) return [];
  const names = new Set((env.OMC_JEV ?? '').split(',').map((entry) => entry.split(':')[0].trim()));
  return REMOVED_POINTS.filter((name) => names.has(name));
}

export function jevPointStates(config: JevCoreConfig, registry: JevRegistry = JEV_POINTS): JevPointStatus[] {
  return jevPointStatuses(readPointStates(config, jevPointNames()), registry);
}

function jevPointStatuses(points: JevPointLiveState[], registry: JevRegistry): JevPointStatus[] {
  return points.map((point) => {
    const entry = registry[point.name];
    return {
      name: point.name,
      state: point.state,
      registryStatus: entry?.status ?? null,
      calibrationModel: entry?.calibrationModel ?? NOT_RECORDED,
    };
  });
}

/**
 * The endpoint for display: the URL without user information, query or fragment, or the withheld placeholder when the endpoint as
 * written holds part of the API key. The raw text is checked before the URL is rewritten: the rewrite encodes a space as %20, so a
 * key written with a space would not be found after it. The rewritten text is checked again by the callers (withholdKeyFragments).
 */
export function displayEndpoint(endpoint: string, apiKey: string | null): string {
  if (holdsPartOfKey(endpoint, apiKey)) return withheldText(apiKey);
  try {
    const url = new URL(endpoint);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return 'not a valid URL';
  }
}

/** The text as it may be shown: the text itself, or the placeholder when it holds part of the API key. */
export function shownUnlessKey(text: string, apiKey: string | null): string {
  return holdsPartOfKey(text, apiKey) ? withheldText(apiKey) : text;
}

/**
 * The check of the values the Jev commands return or print: at any depth of `value`, a string or a number that holds part
 * of the API key becomes the placeholder (a number as its digits). Every value is checked, the fixed ones too: a state, a
 * status, a name, an id and the key's presence. Booleans and null pass unchanged, and `value` is not changed. Property
 * names are not replaced: shownJson prints the literal null in place of the JSON text when a name holds part of the key.
 * A text that is composed from several fields is checked where it is printed (renderJevStatus, renderChecks).
 */
export function withholdKeyFragments<T>(value: T, apiKey: string | null): T {
  return withheld(value, apiKey) as T;
}

function withheld(value: unknown, apiKey: string | null): unknown {
  if (typeof value === 'string') return shownUnlessKey(value, apiKey);
  if (typeof value === 'number') return holdsPartOfKey(String(value), apiKey) ? withheldText(apiKey) : value;
  if (Array.isArray(value)) return value.map((item) => withheld(item, apiKey));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, withheld(item, apiKey)]));
  }
  return value;
}

/**
 * The JSON text as it may be shown: the text itself, or the literal `null` when a property name at any depth holds part of the
 * API key. A name is not replaced, since it is the shape of the object; the values are checked by withholdKeyFragments. The
 * exit code of the command does not change, and nothing else is printed.
 */
export function shownJson(value: unknown, apiKey: string | null): string {
  return namesHoldPartOfKey(value, apiKey) ? 'null' : JSON.stringify(value, null, 2);
}

function namesHoldPartOfKey(value: unknown, apiKey: string | null): boolean {
  if (Array.isArray(value)) return value.some((item) => namesHoldPartOfKey(item, apiKey));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([name, item]) => holdsPartOfKey(name, apiKey) || namesHoldPartOfKey(item, apiKey));
  }
  return false;
}

/**
 * One line of the text output, checked as printed: when it holds part of the API key, the text after its first ': ' is
 * replaced by the placeholder and the label stays, so a value that several fields make up when they are joined is not shown
 * either. The label stays only when it holds no part of the key itself (a key equal to a label word, such as API in
 * `API key: `, is held by the label), and the text after it holds part of the key on its own: a key run that starts in the
 * label and ends in the text would leave its first characters in view. The line that results is checked once more, since the
 * label and the placeholder can make a run of the key between them. Otherwise the whole line is withheld.
 */
export function shownLine(line: string, apiKey: string | null): string {
  if (!holdsPartOfKey(line, apiKey)) return line;
  const placeholder = withheldText(apiKey);
  const cut = line.indexOf(': ');
  if (cut === -1) return placeholder;
  const label = line.slice(0, cut + 2);
  const text = line.slice(cut + 2);
  if (holdsPartOfKey(label, apiKey) || !holdsPartOfKey(text, apiKey)) return placeholder;
  const shown = `${label}${placeholder}`;
  return holdsPartOfKey(shown, apiKey) ? placeholder : shown;
}

/**
 * The sink of the notices the Jev commands print (getOmcRoot: the legacy and the centralized state directory both exist).
 * Each notice is checked as a whole against the API key of the environment, so a notice that holds part of the key is
 * printed as the withheld placeholder. The key is the one parseJevConfig reads from the same environment.
 */
export function keyCheckedWarning(env: NodeJS.ProcessEnv): (message: string) => void {
  const apiKey = env.TYPESAFE_API_KEY || null;
  return (message) => console.warn(shownUnlessKey(message, apiKey));
}

function parseRow(line: string): LogRow | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return row !== null && typeof row === 'object' && !Array.isArray(row) ? (row as LogRow) : undefined;
  } catch {
    return undefined;
  }
}

/** A regular file, by lstat: a symbolic link, a FIFO or a directory is not one. A path that cannot be stat'ed is not one either. */
function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The shadow log in groups, newest first: the live file alone, then one group per stamp of the rotated archives, ordered by the
 * stamp (never by modification time). A group holds the regular-file archives that share a stamp, in name order, so every
 * system reads them in the same order. Other names are not read, nor are links, FIFOs or directories. A directory that cannot
 * be listed has no archives; the live file is still read.
 */
function shadowLogGroups(logDir: string): string[][] {
  const byStamp = new Map<string, string[]>();
  try {
    for (const name of readdirSync(logDir)) {
      const match = ROTATED_SHADOW_LOG.exec(name);
      const path = join(logDir, name);
      if (!match || !isRegularFile(path)) continue;
      const group = byStamp.get(match[1]) ?? [];
      group.push(path);
      byStamp.set(match[1], group);
    }
  } catch {
    // Missing or unlistable directory: nothing to add to the live file.
  }
  // The stamp has a fixed width and is UTC, so comparing its text compares the time, newest first.
  const groups = [...byStamp].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0));
  return [[join(logDir, 'shadow.jsonl')], ...groups.map(([, paths]) => paths.sort())];
}

/**
 * The rows of the last `maxBytes` of a JSONL file, oldest first, and the bytes read. A row that the read cuts at its start is
 * dropped; a row that begins at the first byte read is kept. A missing or unreadable file has no rows and reads nothing.
 */
function readLogRows(path: string, maxBytes: number): { rows: LogRow[]; bytes: number } {
  let fd: number | undefined;
  try {
    fd = openRegularFile(path);
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) {
      // The first line of a partial read is whole only when the byte before the read is a newline. That byte is read from the
      // same descriptor and is not counted in `bytes`: `bytes` counts the rows read, and this one byte only decides the line.
      const before = Buffer.alloc(1);
      readSync(fd, before, 0, 1, start - 1);
      if (before[0] !== 0x0a) lines.shift();
    }
    return { rows: lines.map(parseRow).filter((row): row is LogRow => row !== undefined), bytes: length };
  } catch {
    return { rows: [], bytes: 0 };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The time of a row in milliseconds, from its `ts`, which every writer gives as ISO UTC. -Infinity when no readable time is there. */
function rowTime(row: LogRow): number {
  const time = typeof row.ts === 'string' ? Date.parse(row.ts) : Number.NaN;
  return Number.isNaN(time) ? -Infinity : time;
}

/**
 * The matching row with the latest time. A row without a readable time loses to a row with one. Among rows of equal time, or of
 * no time, the later one in `rows` wins, as the last matching row of a file does.
 */
function latestRow(rows: LogRow[], matches: (row: LogRow) => boolean): LogRow | undefined {
  let best: LogRow | undefined;
  let bestTime = -Infinity;
  for (const row of rows) {
    if (!matches(row)) continue;
    const time = rowTime(row);
    if (best === undefined || time >= bestTime) {
      best = row;
      bestTime = time;
    }
  }
  return best;
}

/**
 * The last row that names a model and the last degraded row, searched newest first through the shadow log and its rotated
 * archives, group by group (shadowLogGroups). Every file of a group is read before the group decides its fields: two archives
 * of one stamp can each hold the latest row of a field, and the row with the latest time wins whichever file holds it. A group
 * fills only the fields the newer groups lack. The bytes read from each file count against one LOG_TAIL_BYTES budget, so a row
 * beyond it is not read. When the budget runs out inside a group, the group's later files are not read either, so the group
 * decides its fields from the part it read. The one byte read before a partial read, which only decides whether its first line
 * is whole, does not count. The search stops after a group once both rows are found, when the budget is spent, or when the files
 * are used up.
 */
function findLastRows(logDir: string): { served?: LogRow; failed?: LogRow } {
  const found: { served?: LogRow; failed?: LogRow } = {};
  let budget = LOG_TAIL_BYTES;
  for (const group of shadowLogGroups(logDir)) {
    if (budget <= 0 || (found.served && found.failed)) break;
    const rows: LogRow[] = [];
    for (const path of group) {
      // A budget spent inside a group leaves the group's later files unread: the group then decides its fields from the files it
      // read, and a row of an unread file, even with a later time, is not seen. The budget is not split between the files.
      if (budget <= 0) break;
      const read = readLogRows(path, budget);
      budget -= read.bytes;
      for (const row of read.rows) rows.push(row);
    }
    found.served ??= latestRow(rows, (row) => typeof row.model === 'string' && row.model !== '');
    found.failed ??= latestRow(rows, (row) => row.mode === 'degraded');
  }
  return found;
}

function describeFailure(row: LogRow): string {
  const error = row.error;
  if (error !== null && typeof error === 'object' && typeof (error as { kind?: unknown }).kind === 'string') {
    return (error as { kind: string }).kind;
  }
  return typeof row.reason === 'string' ? row.reason : 'no detail logged';
}

/**
 * Whether a key is set in this environment: TYPESAFE_API_KEY, or the key of the endpoint profile, taken with the external LLM switch
 * off. The switch withholds the key from a remote request, so it does not make the key unset. Only whether it is set is read.
 */
export function apiKeyIsSet(env: NodeJS.ProcessEnv): boolean {
  return Boolean(jevProfileSelection(env, false).key);
}

/** True when the project config file exists and cannot be read or parsed. A missing file is not unreadable. */
function isUnreadableProjectConfig(path: string): boolean {
  try {
    parseJsonc(readRegularFile(path));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * The project directory a Jev command reads the security switch from: CLAUDE_PROJECT_DIR when it is set, otherwise the project anchor
 * of `cwd`, which a session has as CLAUDE_PROJECT_DIR. A project config file of that directory or of `cwd` that exists and cannot be
 * parsed is named through `warn`, since its security settings are not applied.
 */
export function jevProjectDir(env: NodeJS.ProcessEnv, warn: (message: string) => void, cwd: string = process.cwd()): string {
  const projectDir = env.CLAUDE_PROJECT_DIR || resolveSessionStateAnchor(cwd, env);
  for (const dir of new Set([projectDir, cwd])) {
    const path = join(dir, '.claude', 'omc.jsonc');
    if (isUnreadableProjectConfig(path)) warn(`${path} cannot be read as JSON, so the security settings in it are not applied`);
  }
  return projectDir;
}

export function collectJevStatus(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  registry: JevRegistry = JEV_POINTS,
  settingsFile: JevSettingsFile | null = null,
): JevStatus {
  const warn = keyCheckedWarning(env);
  // Outside a session CLAUDE_PROJECT_DIR is unset, and the switch would read only the working directory. jevProjectDir takes the
  // project anchor in its place, so a subdirectory reads the project file of the project root, as a session does.
  const jevEnv = { ...env, CLAUDE_PROJECT_DIR: jevProjectDir(env, warn) };
  const config = parseJevConfig(jevEnv, warn);
  const live = readJevLiveState(jevEnv, config, jevPointNames(), now);
  const points = jevPointStatuses(live.points, registry);
  const state = points.reduce<JevPointState>((top, point) => (STATE_RANK[point.state] > STATE_RANK[top] ? point.state : top), 'off');
  const settings = live.breaker;
  const open = live.open;
  const limit = settings?.maxRpm;
  const { served, failed } = findLastRows(config.logDir);
  const status: JevStatus = {
    state,
    reason: state === 'off' ? offReason(config, env) : null,
    apiKey: apiKeyIsSet(env) ? 'set' : 'missing',
    endpoint: displayEndpoint(config.endpoint, config.apiKey),
    model: {
      requested: config.model,
      // servedModelForLog checks the name against the key before it cuts it, so a row that the log path did not write is checked too.
      lastServed: served ? { ts: String(served.ts ?? ''), model: servedModelForLog(String(served.model), env) ?? '' } : null,
    },
    logDir: config.logDir,
    points,
    ignoredPoints: ignoredPointNames(env, config.masterOff),
    profile: config.profile === null ? null : { name: config.profile, known: config.profileKnown },
    breaker: {
      enabled: settings?.breaker === true,
      open: open ? { until: new Date(open.until).toISOString(), reason: open.reason } : null,
    },
    requestsThisMinute: settings && limit !== undefined ? { count: grantedThisMinute(settings, now), limit } : null,
    lastError: failed ? { ts: String(failed.ts ?? ''), point: String(failed.point ?? ''), detail: describeFailure(failed) } : null,
    settingsFile,
  };
  return withholdKeyFragments(status, config.apiKey);
}

/** The key the status and the doctor name when TYPESAFE_API_KEY is set to an empty value: the empty value stays, and it hides any key of the settings. */
export const EMPTY_KEY_TEXT = 'TYPESAFE_API_KEY is set but empty: the empty value hides any key of the settings';

/**
 * What the endpoint refusal is about. A refused profile is named as a profile. With no profile chosen, the refused address is the
 * default one only when it equals JEV_DEFAULT_ENDPOINT; a value of OMC_JEV_ENDPOINT is named as that variable, never as the default.
 * The address itself is not printed here: the status and the doctor print it through displayEndpoint, with the key withheld.
 */
export function endpointNotUsed(config: Pick<JevConfig, 'endpoint' | 'endpointProfile' | 'endpointProfileReason'>): string {
  if (config.endpointProfileReason !== 'external_llm_disabled' || config.endpointProfile !== null) return 'endpoint profile not used';
  return config.endpoint === JEV_DEFAULT_ENDPOINT
    ? 'the default endpoint is not used'
    : 'the endpoint set by OMC_JEV_ENDPOINT is not used';
}

function offReason(config: JevConfig, env: NodeJS.ProcessEnv): string {
  if (config.masterOff) return 'OMC_JEV=off';
  if (config.endpointProfileReason) return `${endpointNotUsed(config)}, so Jev is off: ${endpointProfileText(config.endpointProfileReason)}`;
  if (config.apiKey === null && !isLoopbackJevEndpoint(config.endpoint)) {
    // A chosen profile takes its key from its own key slots, so TYPESAFE_API_KEY is not the key it lacks.
    if (config.endpointProfile !== null) return 'the endpoint profile has no key set in its key slots';
    return env.TYPESAFE_API_KEY === '' ? EMPTY_KEY_TEXT : 'TYPESAFE_API_KEY is not set';
  }
  return 'no point is enabled (set OMC_JEV or OMC_JEV_PROFILE)';
}

/**
 * The registry column of a point. A retired point that runs is named so: the registry no longer judges it. A state that is
 * withheld (it equals the key) is not read as running.
 */
function registryColumn(point: JevPointStatus): string {
  if (point.registryStatus === 'retired') return point.state === 'shadow' || point.state === 'active' ? 'retired, enabled' : 'retired';
  return point.registryStatus ?? 'not in the registry';
}

/** The profile as text: its name, marked when it names no known profile (then ignored), or none when the variable is unset. */
function profileText(profile: JevStatus['profile']): string {
  if (profile === null) return 'none';
  return profile.known ? profile.name : `${profile.name} (unknown, ignored)`;
}

/** The status as text. `apiKey` is the key the status was read with; each line is checked against it as printed. */
export function renderJevStatus(status: JevStatus, apiKey: string | null = null): string {
  const width = Math.max(...status.points.map((point) => point.name.length));
  const served = status.model.lastServed;
  const lines = [
    `Jev: ${status.state}${status.reason ? ` (${status.reason})` : ''}`,
    ...(status.settingsFile ? [`Settings file: ${status.settingsFile.path} (${status.settingsFile.state})`] : []),
    // apiKey is 'missing' only when no key is set; a placeholder there stands for a key that is set (its value equals the word set).
    `API key: ${status.apiKey === 'missing' ? 'missing' : 'set (value not shown)'}`,
    `Endpoint: ${status.endpoint}`,
    `Model: ${status.model.requested}${served ? `; last served: ${served.model} at ${served.ts}` : '; no served model in the log'}`,
    `Log directory: ${status.logDir}`,
    `Profile: ${profileText(status.profile)}`,
    'Points (state, registry status):',
    ...status.points.map((point) => `  ${point.name.padEnd(width)}  ${point.state.padEnd(6)}  ${registryColumn(point)}`),
    ...(status.ignoredPoints.length > 0 ? [`ignored, unknown points: ${status.ignoredPoints.join(', ')}`] : []),
    status.breaker.enabled
      ? `Breaker: ${status.breaker.open ? `open until ${status.breaker.open.until} (${status.breaker.open.reason})` : 'closed'}`
      : 'Breaker: off (OMC_JEV_BREAKER is not 1)',
    status.requestsThisMinute
      ? `Requests this UTC minute: ${status.requestsThisMinute.count} of ${status.requestsThisMinute.limit}`
      : 'Requests this UTC minute: no limit (OMC_JEV_MAX_RPM is not set)',
    status.lastError
      ? `Last error: ${status.lastError.ts} ${status.lastError.point} ${status.lastError.detail}`
      : 'Last error: none in the log',
  ];
  return lines.map((line) => shownLine(line, apiKey)).join('\n');
}

/** `omc jev status`: prints the state; exit code 1 only when the state cannot be read at all. */
export async function jevStatusCommand(options: { json?: boolean }): Promise<number> {
  let apiKey = process.env.TYPESAFE_API_KEY || null;
  try {
    const source = jevEnvironment(process.env);
    apiKey = source.env.TYPESAFE_API_KEY || null;
    const status = collectJevStatus(source.env, Date.now(), JEV_POINTS, source.settingsFile);
    console.log(options.json ? shownJson(status, apiKey) : renderJevStatus(status, apiKey));
    return 0;
  } catch (err) {
    const detail = withholdKeyFragments(err instanceof Error ? err.message : String(err), apiKey);
    console.error(shownLine(`[OMC] Failed to read Jev status: ${detail}`, apiKey));
    return 1;
  }
}
