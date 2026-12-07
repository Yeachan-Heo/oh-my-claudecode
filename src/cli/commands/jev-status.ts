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
 * directories both exist passes keyCheckedWarning before it is printed.
 */

import { closeSync, fstatSync, lstatSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { breakerSettings, grantedThisMinute, readBreaker } from '../../../scripts/lib/jev-breaker.mjs';
import { openRegularFile, readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { servedModelForLog } from '../../../scripts/lib/jev-private-paths.mjs';
import { ACTIVATED_POINTS, NAMED_ONLY_POINTS, parseJevConfig, pointState, type JevConfig } from '../../hooks/jev/config.js';
import { JUDGMENT_POINTS } from '../../hooks/jev/points.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { JEV_POINTS } from '../../../scripts/lib/jev-points.mjs';
import type { JevPointStatus as RegistryStatus } from '../../../scripts/lib/jev-points.mjs';

export type JevPointState = 'off' | 'shadow' | 'active';

/** The fields of the judgment-point registry this command reads; `JEV_POINTS` has them. */
export type JevRegistry = Readonly<Partial<Record<string, { status: RegistryStatus; calibrationModel: string }>>>;

/** The calibration version the registry records when it has none. */
export const NOT_RECORDED = 'not recorded';

/**
 * The settings file the Jev variables of its env block were read from, and what was found there: `read`, `not found`
 * (no file), or `unreadable`: the file cannot be read, is not valid JSON, is not a JSON object, or its env block is present
 * and is not an object. An unreadable file leaves the configuration unknown, so the doctor stops on it (doctorJevCommand).
 */
export interface JevSettingsFile {
  path: string;
  state: 'read' | 'not found' | 'unreadable';
}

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

export function jevPointStates(config: JevConfig, registry: JevRegistry = JEV_POINTS): JevPointStatus[] {
  return jevPointNames().map((name) => {
    const entry = registry[name];
    return {
      name,
      state: pointState(name, config, ACTIVATED_POINTS),
      registryStatus: entry?.status ?? null,
      calibrationModel: entry?.calibrationModel ?? NOT_RECORDED,
    };
  });
}

/** The endpoint for display: the URL without user information, query or fragment. */
export function displayEndpoint(endpoint: string): string {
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

/**
 * The placeholder candidates, in order of preference. A text that holds part of the API key is replaced by the first candidate
 * that holds no part of that key (withheldText). The candidates use different characters.
 */
const WITHHELD_CANDIDATES = ['[withheld]', '***'];

/**
 * What a text that holds part of the API key shows in place of it: the first candidate that holds no part of the key, or the
 * empty text when none does. The empty text is reachable only when the threshold of holdsPartOfKey changes: at 8 characters, a
 * key that holds '***' is shorter than 8 characters, and no such key holds '[withheld]', so one candidate is always free.
 */
export function withheldText(apiKey: string | null): string {
  return WITHHELD_CANDIDATES.find((candidate) => !holdsPartOfKey(candidate, apiKey)) ?? '';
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

/**
 * Whether `text` holds part of the API key: a run of 8 of its characters, with white space and control characters removed
 * first, so a key split by them is still found. A key shorter than 8 characters is held only as a whole word: its characters
 * in order, with white space and control characters allowed between any two of them, the word boundaries checked on `text` as
 * it is, so a key split by white space is held wherever it stands in the line. A blank key holds nothing.
 */
export function holdsPartOfKey(text: string, apiKey: string | null): boolean {
  const key = (apiKey ?? '').replace(/[\s\p{Cc}]+/gu, '');
  if (key === '') return false;
  if (key.length < 8) {
    // The characters of the key in order, with white space and control characters allowed between any two of them, so 'ok model'
    // printed as 'ok   model', or 'x ab c', is held. The word boundaries are checked on the text as it is, not on the text with
    // its white space removed, so a word that merely contains the key is shown.
    const pattern = Array.from(key, (char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\p{Cc}]*');
    return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u').test(text);
  }
  const squeezed = text.replace(/[\s\p{Cc}]+/gu, '');
  const size = Math.min(8, key.length);
  for (let start = 0; start + size <= key.length; start += 1) {
    if (squeezed.includes(key.slice(start, start + size))) return true;
  }
  return false;
}

/**
 * The variables taken from the env block: TYPESAFE_API_KEY, every OMC_JEV* name, and the two variables outside the Jev
 * names that place the OMC root of a Jev directory: OMC_STATE_DIR (the centralized root) and OMC_DISABLE_MULTIREPO (the
 * switch that turns off the workspace marker the root is taken from). The log directory is state/jev under that root (getOmcRoot).
 */
function isSettingsEnvName(name: string): boolean {
  return name === 'TYPESAFE_API_KEY' || name === 'OMC_STATE_DIR' || name === 'OMC_DISABLE_MULTIREPO' || name.startsWith('OMC_JEV');
}

/** A JSON object: not null and not an array. The settings file and its env block must both have this shape. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The environment the Jev commands read: the process environment first, then the variables of the env block of the
 * settings file (settings.json in the Claude Code configuration directory, the file the rest of the CLI reads; see
 * isSettingsEnvName). A variable the process environment sets to a non-empty value keeps it; an unset or empty one
 * takes the settings value. The Jev commands pass this merged environment to parseJevConfig, which the TypeScript hooks
 * call with the process environment. Project settings (.claude/settings.json) are not read. A settings file that is not a JSON object, or
 * whose env block is present and not an object, is unreadable: none of its variables are read, and its state says so.
 */
export function jevEnvironment(
  processEnv: NodeJS.ProcessEnv,
  settingsPath: string = join(getClaudeConfigDir(), 'settings.json'),
): { env: NodeJS.ProcessEnv; settingsFile: JevSettingsFile } {
  let block: Record<string, unknown> = {};
  let state: JevSettingsFile['state'] = 'read';
  try {
    const settings: unknown = JSON.parse(readRegularFile(settingsPath));
    if (!isJsonObject(settings)) {
      state = 'unreadable';
    } else if (settings.env !== undefined) {
      const envBlock = settings.env;
      if (isJsonObject(envBlock)) block = envBlock;
      else state = 'unreadable';
    }
  } catch (error) {
    state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : 'unreadable';
  }
  const env: NodeJS.ProcessEnv = { ...processEnv };
  for (const [name, value] of Object.entries(block)) {
    if (!isSettingsEnvName(name) || (typeof value !== 'string' && typeof value !== 'number')) continue;
    if (env[name] === undefined || env[name] === '') env[name] = String(value);
  }
  return { env, settingsFile: { path: settingsPath, state } };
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
 * The served model name as the status shows it. The raw name is checked before servedModelForLog cuts it to 100 characters, so a
 * key run that the cut would split is withheld too; the cleaned name is checked again by withholdKeyFragments.
 */
function servedModelShown(raw: string, env: NodeJS.ProcessEnv, apiKey: string | null): string {
  if (holdsPartOfKey(raw, apiKey)) return withheldText(apiKey);
  return servedModelForLog(raw, env) ?? '';
}

export function collectJevStatus(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  registry: JevRegistry = JEV_POINTS,
  settingsFile: JevSettingsFile | null = null,
): JevStatus {
  const config = parseJevConfig(env, keyCheckedWarning(env));
  const points = jevPointStates(config, registry);
  const state = points.reduce<JevPointState>((top, point) => (STATE_RANK[point.state] > STATE_RANK[top] ? point.state : top), 'off');
  const settings = breakerSettings(env, config.endpoint, config.apiKey);
  const open = readBreaker(settings, now);
  const limit = settings?.maxRpm;
  const { served, failed } = findLastRows(config.logDir);
  const status: JevStatus = {
    state,
    reason: state === 'off' ? offReason(config) : null,
    apiKey: config.apiKey === null ? 'missing' : 'set',
    endpoint: displayEndpoint(config.endpoint),
    model: {
      requested: config.model,
      lastServed: served ? { ts: String(served.ts ?? ''), model: servedModelShown(String(served.model), env, config.apiKey) } : null,
    },
    logDir: config.logDir,
    points,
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

function offReason(config: JevConfig): string {
  if (config.masterOff) return 'OMC_JEV=off';
  if (config.apiKey === null) return 'TYPESAFE_API_KEY is not set';
  return 'no point is enabled (set OMC_JEV)';
}

/**
 * The registry column of a point. A retired point that runs is named so: the registry no longer judges it. A state that is
 * withheld (it equals the key) is not read as running.
 */
function registryColumn(point: JevPointStatus): string {
  if (point.registryStatus === 'retired') return point.state === 'shadow' || point.state === 'active' ? 'retired, enabled' : 'retired';
  return point.registryStatus ?? 'not in the registry';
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
    'Points (state, registry status):',
    ...status.points.map((point) => `  ${point.name.padEnd(width)}  ${point.state.padEnd(6)}  ${registryColumn(point)}`),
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
