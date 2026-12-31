/**
 * Escalation protocol: severity levels, acknowledgement, and stale re-escalation.
 *
 * State lives in `.omc/state/escalations.json` (written atomically). Settings live in the
 * `escalation` section of `.omc-config.json`, next to `notifications`.
 *
 * Design source: gastown docs/design/escalation.md (MIT): severity levels, routes per level,
 * acknowledgement, and re-escalation of entries nobody acknowledged.
 */

import { existsSync, readFileSync } from "fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "crypto";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";
import { lockPathFor, withFileLockSync } from "../lib/file-lock.js";
import { resolveOmcPath } from "../lib/worktree-paths.js";
import { getEscalationSection } from "./config.js";
import { notify } from "./index.js";
import type { DispatchResult, NotificationPlatform } from "./types.js";

export const ESCALATION_SEVERITIES = ["MEDIUM", "HIGH", "CRITICAL"] as const;
export type EscalationSeverity = (typeof ESCALATION_SEVERITIES)[number];

/** Where an escalation goes: `inbox` is the SessionStart view, the others are notification platforms. */
export const ESCALATION_ROUTES = ["inbox", "telegram", "discord", "slack", "feishu", "webhook"] as const;
export type EscalationRoute = (typeof ESCALATION_ROUTES)[number];

export interface EscalationSettings {
  routes: Record<EscalationSeverity, EscalationRoute[]>;
  stale_threshold_minutes: number;
  max_reescalations: number;
}

export interface EscalationRecord {
  id: string;
  severity: EscalationSeverity;
  original_severity: EscalationSeverity;
  source: string;
  message: string;
  details?: string;
  created_at: string;
  /** When the entry was last raised: its creation, or the last re-escalation. Stale time is measured from here. */
  last_escalated_at: string;
  acked_at: string | null;
  ack_note?: string;
  reescalation_count: number;
  closed_at: string | null;
  close_reason?: string;
  /** Internal: marker of a stale raise whose delivery is still running; pending raises are not raised again. */
  pending_raise?: PendingRaiseMarker;
}

export interface PendingRaiseMarker {
  token: string;
  pid: number;
  started_at: string;
  before: Pick<EscalationRecord, "severity" | "reescalation_count" | "last_escalated_at">;
}

export interface EscalationInput {
  severity: EscalationSeverity;
  message: string;
  details?: string;
  source?: string;
}

const DEFAULT_ROUTES: Record<EscalationSeverity, EscalationRoute[]> = {
  MEDIUM: ["inbox"],
  HIGH: ["inbox", "telegram", "discord", "slack"],
  CRITICAL: ["inbox", "telegram", "discord", "slack", "webhook"],
};
const DEFAULT_STALE_THRESHOLD_MINUTES = 240;
const DEFAULT_MAX_REESCALATIONS = 2;

/** The store file of the current project (`.omc/state/escalations.json`, honours OMC_STATE_DIR). */
export function escalationStorePath(): string {
  return resolveOmcPath("state/escalations.json");
}

function wholeNumber(value: unknown, min: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : undefined;
}

/** Effective settings: each configured value replaces its default; unknown route names are dropped. */
export function getEscalationSettings(): EscalationSettings {
  const section = getEscalationSection();
  const raw = section && typeof section === "object" ? (section as Record<string, unknown>) : {};
  const configuredRoutes =
    raw.routes && typeof raw.routes === "object" ? (raw.routes as Record<string, unknown>) : {};
  const routes = { ...DEFAULT_ROUTES };
  for (const severity of ESCALATION_SEVERITIES) {
    // Keys in .omc-config.json are the lowercase level names: medium, high, critical.
    const configured = configuredRoutes[severity.toLowerCase()];
    if (!Array.isArray(configured)) continue;
    routes[severity] = configured.filter(
      (route): route is EscalationRoute =>
        typeof route === "string" && (ESCALATION_ROUTES as readonly string[]).includes(route),
    );
  }
  return {
    routes,
    stale_threshold_minutes: wholeNumber(raw.stale_threshold_minutes, 1) ?? DEFAULT_STALE_THRESHOLD_MINUTES,
    max_reescalations: wholeNumber(raw.max_reescalations, 0) ?? DEFAULT_MAX_REESCALATIONS,
  };
}

export function readEscalations(file: string): EscalationRecord[] {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { escalations?: unknown };
  return Array.isArray(parsed.escalations) ? (parsed.escalations as EscalationRecord[]) : [];
}

// The store is read and written under one lock, so an acknowledgement or a raise made by another process is never lost.
const STORE_LOCK_OPTIONS = { timeoutMs: 5_000 };

function withStoreLock<T>(file: string, change: () => T): T {
  return withFileLockSync(lockPathFor(file), change, STORE_LOCK_OPTIONS);
}

function writeEscalations(file: string, escalations: EscalationRecord[]): void {
  atomicWriteJsonSync(file, { escalations });
}

/** A new open record. Nothing is stored; see appendEscalation. */
export function buildEscalation(input: EscalationInput, now: Date = new Date()): EscalationRecord {
  const raisedAt = now.toISOString();
  return {
    id: `esc-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`,
    severity: input.severity,
    original_severity: input.severity,
    source: input.source ?? "cli",
    message: input.message,
    ...(input.details !== undefined ? { details: input.details } : {}),
    created_at: raisedAt,
    last_escalated_at: raisedAt,
    acked_at: null,
    reescalation_count: 0,
    closed_at: null,
  };
}

export function appendEscalation(file: string, record: EscalationRecord): void {
  withStoreLock(file, () => writeEscalations(file, [...readEscalations(file), record]));
}

function updateEscalation(
  file: string,
  id: string,
  change: (record: EscalationRecord) => EscalationRecord,
): EscalationRecord {
  return withStoreLock(file, () => {
    const escalations = readEscalations(file);
    const index = escalations.findIndex((record) => record.id === id);
    if (index < 0) throw new Error(`unknown escalation id: ${id}`);
    const updated = change(escalations[index]);
    escalations[index] = updated;
    writeEscalations(file, escalations);
    return updated;
  });
}

/** Marks the entry acknowledged. The first acknowledgement time is kept. */
export function ackEscalation(file: string, id: string, note: string | undefined, now: Date = new Date()): EscalationRecord {
  return updateEscalation(file, id, (record) => ({
    ...record,
    acked_at: record.acked_at ?? now.toISOString(),
    ...(note !== undefined ? { ack_note: note } : {}),
  }));
}

export function closeEscalation(file: string, id: string, reason: string | undefined, now: Date = new Date()): EscalationRecord {
  return updateEscalation(file, id, (record) => ({
    ...record,
    closed_at: record.closed_at ?? now.toISOString(),
    ...(reason !== undefined ? { close_reason: reason } : {}),
  }));
}

export interface EscalationListOptions {
  /** Only entries nobody acknowledged yet. */
  unacked?: boolean;
  /** Unacknowledged entries not raised within the stale threshold. */
  stale?: boolean;
}

/** Open (not closed) entries, optionally narrowed. */
export function listEscalations(file: string, options: EscalationListOptions = {}, now: Date = new Date()): EscalationRecord[] {
  const threshold = getEscalationSettings().stale_threshold_minutes;
  return readEscalations(file).filter((record) => {
    if (record.closed_at) return false;
    if ((options.unacked || options.stale) && record.acked_at) return false;
    if (options.stale && !isStale(record, threshold, now)) return false;
    return true;
  });
}

/** True when the entry was last raised more than `thresholdMinutes` ago. */
export function isStale(record: EscalationRecord, thresholdMinutes: number, now: Date): boolean {
  return now.getTime() - Date.parse(record.last_escalated_at) > thresholdMinutes * 60_000;
}

/** Notification platforms behind each route; `discord` and `slack` cover both the webhook and the bot form. */
const ROUTE_PLATFORMS: Record<Exclude<EscalationRoute, "inbox">, NotificationPlatform[]> = {
  telegram: ["telegram"],
  discord: ["discord", "discord-bot"],
  slack: ["slack", "slack-bot"],
  feishu: ["feishu"],
  webhook: ["webhook"],
};

export function escalationPlatforms(routes: readonly EscalationRoute[]): NotificationPlatform[] {
  return routes.flatMap((route) => (route === "inbox" ? [] : ROUTE_PLATFORMS[route]));
}

export function escalationMessage(record: EscalationRecord): string {
  return `[ESCALATION ${record.severity}] ${record.message}\n`
    + `Source: ${record.source}. Id: ${record.id}. Acknowledge with: omc escalate ack ${record.id}`;
}

export interface ReescalationChange {
  record: EscalationRecord;
  from: EscalationSeverity;
  to: EscalationSeverity;
  /**
   * Whether the raise reached its level: the level's route names the inbox and has no platform (so the inbox view shows the
   * entry), or a platform accepted the message, either sent or held by the chat queue. A raise that did not reach its level
   * is undone in the store. Null with dryRun.
   */
  delivered: boolean | null;
  /**
   * The platforms' answer to the raise, for the CLI to say what happened. Null when nothing was sent: dryRun, an inbox-only
   * route, or notifications off. Not written to the escalation store.
   */
  dispatch: DispatchResult | null;
}

interface PendingSettlement {
  before: EscalationRecord;
  change: ReescalationChange;
}

const PENDING_RAISE_LEASE_MS = 60 * 60_000;

function processIsZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = statText.lastIndexOf(")");
    if (end < 0) return false;
    const state = statText.slice(end + 2).split(" ")[0];
    return state === "Z" || state === "X";
  } catch {
    return false;
  }
}

function processStartMs(pid: number): number | null {
  if (process.platform === "linux") {
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
      const end = statText.lastIndexOf(")");
      if (end < 0) return null;
      const fields = statText.slice(end + 2).split(" ");
      const startTicks = Number(fields[19]);
      const procStat = readFileSync("/proc/stat", "utf8");
      const btimeMatch = procStat.match(/^btime\s+(\d+)/m);
      const btime = btimeMatch ? Number(btimeMatch[1]) : NaN;
      if (!Number.isFinite(startTicks) || !Number.isFinite(btime)) return null;
      return btime * 1000 + (startTicks * 1000) / 100;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }).trim();
      const started = Date.parse(out);
      return Number.isFinite(started) ? started : null;
    } catch {
      return null;
    }
  }
  return null;
}

function pendingRaiseIsLive(marker: PendingRaiseMarker): boolean {
  if (!marker || typeof marker !== "object") return false;
  if (typeof marker.token !== "string" || typeof marker.started_at !== "string") return false;
  const started = Date.parse(marker.started_at);
  if (!Number.isFinite(started) || Date.now() - started > PENDING_RAISE_LEASE_MS) return false;
  if (typeof marker.pid !== "number" || !Number.isSafeInteger(marker.pid) || marker.pid <= 0) return false;
  if (processIsZombie(marker.pid)) return false;
  const processStarted = processStartMs(marker.pid);
  if (processStarted !== null && started + 2_000 < processStarted) return false;
  try {
    process.kill(marker.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Restores orphaned pending raises to the state before their raise, so a later run can raise them again. */
function reconcilePendingRaises(escalations: EscalationRecord[]): boolean {
  let changed = false;
  for (const record of escalations) {
    const marker = record.pending_raise;
    if (!marker || pendingRaiseIsLive(marker)) continue;
    delete record.pending_raise;
    const before = marker.before;
    if (
      before &&
      (ESCALATION_SEVERITIES as readonly string[]).includes(before.severity) &&
      typeof before.reescalation_count === "number" &&
      typeof before.last_escalated_at === "string"
    ) {
      record.severity = before.severity;
      record.reescalation_count = before.reescalation_count;
      record.last_escalated_at = before.last_escalated_at;
    }
    changed = true;
  }
  return changed;
}

const NEXT_SEVERITY: Partial<Record<EscalationSeverity, EscalationSeverity>> = {
  MEDIUM: "HIGH",
  HIGH: "CRITICAL",
};

/**
 * Raises each open, unacknowledged entry that has not been raised for longer than the stale threshold by one level
 * (MEDIUM to HIGH to CRITICAL), while its re-escalation count is below max_reescalations, and routes it at the new level.
 * A raise sets last_escalated_at to now, so the next level comes one threshold later.
 * The raise and its write run under the store lock, so two runs cannot both raise one entry. The state is written before
 * anything is sent, so a send that is cut off is not repeated by the next run.
 * A raise that reaches neither a platform nor the inbox is undone: the severity, count and raise time go back, so a later run
 * tries again. A raise whose delivery is still running is marked pending in the store, so a later run cannot raise it again.
 * With dryRun, nothing is written or sent: the planned changes are returned.
 */
export async function reescalateStale(
  file: string,
  options: { dryRun?: boolean; now?: Date } = {},
): Promise<ReescalationChange[]> {
  const now = options.now ?? new Date();
  const settings = getEscalationSettings();
  const token = randomBytes(8).toString("hex");
  const pending = withStoreLock(file, () => {
    const escalations = readEscalations(file);
    const reconciled = reconcilePendingRaises(escalations);
    const raises: PendingSettlement[] = [];
    escalations.forEach((record, index) => {
      const to = NEXT_SEVERITY[record.severity];
      if (!to || record.acked_at || record.closed_at || record.pending_raise) return;
      if (record.reescalation_count >= settings.max_reescalations) return;
      if (!isStale(record, settings.stale_threshold_minutes, now)) return;
      const updated: EscalationRecord = {
        ...record,
        severity: to,
        reescalation_count: record.reescalation_count + 1,
        last_escalated_at: now.toISOString(),
      };
      const marker: PendingRaiseMarker = {
        token,
        pid: process.pid,
        started_at: new Date().toISOString(),
        before: {
          severity: record.severity,
          reescalation_count: record.reescalation_count,
          last_escalated_at: record.last_escalated_at,
        },
      };
      escalations[index] = options.dryRun ? updated : { ...updated, pending_raise: marker };
      raises.push({
        before: record,
        change: { record: updated, from: record.severity, to, delivered: options.dryRun ? null : false, dispatch: null },
      });
    });
    if (!options.dryRun && (reconciled || raises.length > 0)) writeEscalations(file, escalations);
    return raises;
  });
  if (options.dryRun || pending.length === 0) return pending.map((raise) => raise.change);
  for (const raise of pending) {
    if (!claimRaiseForDelivery(file, raise, token)) {
      raise.change.delivered = false;
      continue;
    }
    try {
      const outcome = await raiseReachedLevel(raise.change.record, settings);
      raise.change.delivered = outcome.delivered;
      raise.change.dispatch = outcome.dispatch;
    } catch {
      raise.change.delivered = false;
    }
    // Persist each completed raise before waiting on another send, so an interrupted batch keeps confirmed transitions.
    settleRaises(file, [raise], token);
  }
  return pending.map((raise) => raise.change);
}

/**
 * A raise reached its level when the level's route names the inbox and has no platform, or a platform accepted the message:
 * sent, or held by the chat queue. The platforms' answer is returned with it.
 */
async function raiseReachedLevel(
  record: EscalationRecord,
  settings: EscalationSettings,
): Promise<Pick<ReescalationChange, "delivered" | "dispatch">> {
  const routes = settings.routes[record.severity] ?? [];
  if (routes.includes("inbox") && escalationPlatforms(routes).length === 0) return { delivered: true, dispatch: null };
  const dispatch = await routeEscalation(record, settings);
  return { delivered: dispatch?.anySuccess === true, dispatch };
}

/** Claims one raise for delivery and renews the lease of every queued raise of this batch under the store lock. */
function claimRaiseForDelivery(file: string, raise: PendingSettlement, token: string): boolean {
  return withStoreLock(file, () => {
    const escalations = readEscalations(file);
    const current = escalations.find((record) => record.id === raise.before.id);
    if (!current || !current.pending_raise || current.pending_raise.token !== token) return false;
    if (current.acked_at || current.closed_at) {
      delete current.pending_raise;
      if (current.last_escalated_at === raise.change.record.last_escalated_at) {
        Object.assign(current, {
          severity: raise.before.severity,
          reescalation_count: raise.before.reescalation_count,
          last_escalated_at: raise.before.last_escalated_at,
        });
      }
      writeEscalations(file, escalations);
      return false;
    }
    const startedAt = new Date().toISOString();
    for (const record of escalations) {
      if (record.pending_raise && record.pending_raise.token === token) {
        record.pending_raise = { ...record.pending_raise, started_at: startedAt };
      }
    }
    writeEscalations(file, escalations);
    return true;
  });
}

/** Clears pending raises and puts back the severity, count and raise time of raises that reached no platform. Other fields, such as an acknowledgement made meanwhile, stay. */
function settleRaises(file: string, raises: PendingSettlement[], token: string): void {
  withStoreLock(file, () => {
    const escalations = readEscalations(file);
    for (const raise of raises) {
      const current = escalations.find((record) => record.id === raise.before.id);
      if (!current || !current.pending_raise || current.pending_raise.token !== token) continue;
      delete current.pending_raise;
      if (raise.change.delivered === false && current.last_escalated_at === raise.change.record.last_escalated_at) {
        Object.assign(current, {
          severity: raise.before.severity,
          reescalation_count: raise.before.reescalation_count,
          last_escalated_at: raise.before.last_escalated_at,
        });
      }
    }
    writeEscalations(file, escalations);
  });
}

/**
 * Sends the entry to the platforms its severity routes to. The `inbox` route is the SessionStart view and sends nothing.
 * An entry whose route names no platform sends nothing.
 */
export async function routeEscalation(
  record: EscalationRecord,
  settings: EscalationSettings = getEscalationSettings(),
): Promise<DispatchResult | null> {
  const platforms = escalationPlatforms(settings.routes[record.severity]);
  if (platforms.length === 0) return null;
  return notify("escalation", {
    sessionId: record.id,
    message: escalationMessage(record),
    platforms,
  });
}
