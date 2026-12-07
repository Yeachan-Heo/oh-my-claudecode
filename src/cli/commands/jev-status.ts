/**
 * `omc jev status` — the state of the Jev judgment points on this machine.
 *
 * Reads the Jev environment, the judgment-point registry (scripts/lib/jev-points.mjs),
 * the breaker and request-count files of scripts/lib/jev-breaker.mjs and the last rows
 * of shadow.jsonl. It sends no request and never prints the API key, only whether one is set.
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { breakerSettings, minuteKey, readBreaker } from '../../../scripts/lib/jev-breaker.mjs';
import { ACTIVATED_POINTS, NAMED_ONLY_POINTS, parseJevConfig, pointState, type JevConfig } from '../../hooks/jev/config.js';
import { JUDGMENT_POINTS } from '../../hooks/jev/points.js';
import { JEV_POINTS } from '../../../scripts/lib/jev-points.mjs';
import type { JevPointStatus as RegistryStatus } from '../../../scripts/lib/jev-points.mjs';

export type JevPointState = 'off' | 'shadow' | 'active';

/** The fields of the judgment-point registry this command reads; `JEV_POINTS` has them. */
export type JevRegistry = Readonly<Partial<Record<string, { status: RegistryStatus; calibrationModel: string }>>>;

/** The calibration version the registry records when it has none. */
export const NOT_RECORDED = 'not recorded';

export interface JevPointStatus {
  name: string;
  state: JevPointState;
  /** The point's status in the registry, or null when the registry does not list it. */
  registryStatus: RegistryStatus | null;
  /** The model version the point's thresholds were calibrated on, or NOT_RECORDED. */
  calibrationModel: string;
}

export interface JevStatus {
  /** The most active state of any point; `off` when Jev is disabled. */
  state: JevPointState;
  /** Why no point runs, or null when at least one point runs. */
  reason: string | null;
  apiKey: 'set' | 'missing';
  /** The endpoint without credentials, query or fragment. */
  endpoint: string;
  model: {
    requested: string;
    /** The last row of the shadow log that names the model which answered. */
    lastServed: { ts: string; model: string } | null;
  };
  points: JevPointStatus[];
  breaker: {
    enabled: boolean;
    /** The open breaker and the time it closes (ISO, UTC). */
    open: { until: string; reason: string } | null;
  };
  /** Reservations of the request limit in the current UTC minute; null without OMC_JEV_MAX_RPM. */
  requestsThisMinute: { count: number; limit: number } | null;
  /** The last row of the shadow log that is a degraded call (Jev failed and the twin decided). */
  lastError: { ts: string; point: string; detail: string } | null;
}

const STATE_RANK: Record<JevPointState, number> = { off: 0, shadow: 1, active: 2 };
const LOG_TAIL_BYTES = 256 * 1024;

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

function parseRow(line: string): LogRow | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return row !== null && typeof row === 'object' && !Array.isArray(row) ? (row as LogRow) : undefined;
  } catch {
    return undefined;
  }
}

/** The rows of the last LOG_TAIL_BYTES of a JSONL file, oldest first. A missing or unreadable file has no rows. */
function readLogRows(path: string): LogRow[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    const lines = buffer.toString('utf8').split('\n');
    // The first line of a partial read may begin inside a row.
    if (start > 0) lines.shift();
    return lines.map(parseRow).filter((row): row is LogRow => row !== undefined);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Lines of a per-minute reservation file: one `<token> <threshold>` line per reservation (see scripts/lib/jev-breaker.mjs). */
function countReservations(path: string): number {
  try {
    return readFileSync(path, 'utf8').split('\n').filter((line) => {
      const [token, threshold] = line.split(' ');
      return Boolean(token) && threshold !== undefined;
    }).length;
  } catch {
    return 0;
  }
}

function describeFailure(row: LogRow): string {
  const error = row.error;
  if (error !== null && typeof error === 'object' && typeof (error as { kind?: unknown }).kind === 'string') {
    return (error as { kind: string }).kind;
  }
  return typeof row.reason === 'string' ? row.reason : 'no detail logged';
}

export function collectJevStatus(env: NodeJS.ProcessEnv = process.env, now: number = Date.now(), registry: JevRegistry = JEV_POINTS): JevStatus {
  const config = parseJevConfig(env);
  const points = jevPointStates(config, registry);
  const state = points.reduce<JevPointState>((top, point) => (STATE_RANK[point.state] > STATE_RANK[top] ? point.state : top), 'off');
  const settings = breakerSettings(env, config.endpoint, config.apiKey);
  const open = readBreaker(settings, now);
  const limit = settings?.maxRpm;
  const rows = readLogRows(join(config.logDir, 'shadow.jsonl'));
  const served = rows.findLast((row) => typeof row.model === 'string' && row.model !== '');
  const failed = rows.findLast((row) => row.mode === 'degraded');
  return {
    state,
    reason: state === 'off' ? offReason(config) : null,
    apiKey: config.apiKey === null ? 'missing' : 'set',
    endpoint: displayEndpoint(config.endpoint),
    model: {
      requested: config.model,
      lastServed: served ? { ts: String(served.ts ?? ''), model: String(served.model) } : null,
    },
    points,
    breaker: {
      enabled: settings?.breaker === true,
      open: open ? { until: new Date(open.until).toISOString(), reason: open.reason } : null,
    },
    requestsThisMinute: settings && limit !== undefined
      ? { count: countReservations(join(settings.dir, 'rpm-' + minuteKey(now))), limit }
      : null,
    lastError: failed ? { ts: String(failed.ts ?? ''), point: String(failed.point ?? ''), detail: describeFailure(failed) } : null,
  };
}

function offReason(config: JevConfig): string {
  if (config.masterOff) return 'OMC_JEV=off';
  if (config.apiKey === null) return 'TYPESAFE_API_KEY is not set';
  return 'no point is enabled (set OMC_JEV)';
}

export function renderJevStatus(status: JevStatus): string {
  const width = Math.max(...status.points.map((point) => point.name.length));
  const served = status.model.lastServed;
  const lines = [
    `Jev: ${status.state}${status.reason ? ` (${status.reason})` : ''}`,
    `API key: ${status.apiKey === 'set' ? 'set (value not shown)' : 'missing'}`,
    `Endpoint: ${status.endpoint}`,
    `Model: ${status.model.requested}${served ? `; last served: ${served.model} at ${served.ts}` : '; no served model in the log'}`,
    'Points (state, registry status):',
    ...status.points.map((point) => `  ${point.name.padEnd(width)}  ${point.state.padEnd(6)}  ${point.registryStatus ?? 'not in the registry'}`),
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
  return lines.join('\n');
}

/** `omc jev status`: prints the state; exit code 1 only when the state cannot be read at all. */
export async function jevStatusCommand(options: { json?: boolean }): Promise<number> {
  try {
    const status = collectJevStatus(process.env, Date.now());
    console.log(options.json ? JSON.stringify(status, null, 2) : renderJevStatus(status));
    return 0;
  } catch (err) {
    console.error(`[OMC] Failed to read Jev status: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
