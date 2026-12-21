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
export const ESCALATION_SEVERITIES = ["MEDIUM", "HIGH", "CRITICAL"];
/** Where an escalation goes: `inbox` is the SessionStart view, the others are notification platforms. */
export const ESCALATION_ROUTES = ["inbox", "telegram", "discord", "slack", "feishu", "webhook"];
const DEFAULT_ROUTES = {
    MEDIUM: ["inbox"],
    HIGH: ["inbox", "telegram", "discord", "slack"],
    CRITICAL: ["inbox", "telegram", "discord", "slack", "webhook"],
};
const DEFAULT_STALE_THRESHOLD_MINUTES = 240;
const DEFAULT_MAX_REESCALATIONS = 2;
/** The store file of the current project (`.omc/state/escalations.json`, honours OMC_STATE_DIR). */
export function escalationStorePath() {
    return resolveOmcPath("state/escalations.json");
}
function wholeNumber(value, min) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : undefined;
}
/** Effective settings: each configured value replaces its default; unknown route names are dropped. */
export function getEscalationSettings() {
    const section = getEscalationSection();
    const raw = section && typeof section === "object" ? section : {};
    const configuredRoutes = raw.routes && typeof raw.routes === "object" ? raw.routes : {};
    const routes = { ...DEFAULT_ROUTES };
    for (const severity of ESCALATION_SEVERITIES) {
        // Keys in .omc-config.json are the lowercase level names: medium, high, critical.
        const configured = configuredRoutes[severity.toLowerCase()];
        if (!Array.isArray(configured))
            continue;
        routes[severity] = configured.filter((route) => typeof route === "string" && ESCALATION_ROUTES.includes(route));
    }
    return {
        routes,
        stale_threshold_minutes: wholeNumber(raw.stale_threshold_minutes, 1) ?? DEFAULT_STALE_THRESHOLD_MINUTES,
        max_reescalations: wholeNumber(raw.max_reescalations, 0) ?? DEFAULT_MAX_REESCALATIONS,
    };
}
export function readEscalations(file) {
    if (!existsSync(file))
        return [];
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed.escalations) ? parsed.escalations : [];
}
// The store is read and written under one lock, so an acknowledgement or a raise made by another process is never lost.
const STORE_LOCK_OPTIONS = { timeoutMs: 5_000 };
function withStoreLock(file, change) {
    return withFileLockSync(lockPathFor(file), change, STORE_LOCK_OPTIONS);
}
function writeEscalations(file, escalations) {
    atomicWriteJsonSync(file, { escalations });
}
/** A new open record. Nothing is stored; see appendEscalation. */
export function buildEscalation(input, now = new Date()) {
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
export function appendEscalation(file, record) {
    withStoreLock(file, () => writeEscalations(file, [...readEscalations(file), record]));
}
function updateEscalation(file, id, change) {
    return withStoreLock(file, () => {
        const escalations = readEscalations(file);
        const index = escalations.findIndex((record) => record.id === id);
        if (index < 0)
            throw new Error(`unknown escalation id: ${id}`);
        const updated = change(escalations[index]);
        escalations[index] = updated;
        writeEscalations(file, escalations);
        return updated;
    });
}
/** Marks the entry acknowledged. The first acknowledgement time is kept. */
export function ackEscalation(file, id, note, now = new Date()) {
    return updateEscalation(file, id, (record) => ({
        ...record,
        acked_at: record.acked_at ?? now.toISOString(),
        ...(note !== undefined ? { ack_note: note } : {}),
    }));
}
export function closeEscalation(file, id, reason, now = new Date()) {
    return updateEscalation(file, id, (record) => ({
        ...record,
        closed_at: record.closed_at ?? now.toISOString(),
        ...(reason !== undefined ? { close_reason: reason } : {}),
    }));
}
/** Open (not closed) entries, optionally narrowed. */
export function listEscalations(file, options = {}, now = new Date()) {
    const threshold = getEscalationSettings().stale_threshold_minutes;
    return readEscalations(file).filter((record) => {
        if (record.closed_at)
            return false;
        if ((options.unacked || options.stale) && record.acked_at)
            return false;
        if (options.stale && !isStale(record, threshold, now))
            return false;
        return true;
    });
}
/** True when the entry was last raised more than `thresholdMinutes` ago. */
export function isStale(record, thresholdMinutes, now) {
    return now.getTime() - Date.parse(record.last_escalated_at) > thresholdMinutes * 60_000;
}
/** Notification platforms behind each route; `discord` and `slack` cover both the webhook and the bot form. */
const ROUTE_PLATFORMS = {
    telegram: ["telegram"],
    discord: ["discord", "discord-bot"],
    slack: ["slack", "slack-bot"],
    feishu: ["feishu"],
    webhook: ["webhook"],
};
export function escalationPlatforms(routes) {
    return routes.flatMap((route) => (route === "inbox" ? [] : ROUTE_PLATFORMS[route]));
}
export function escalationMessage(record) {
    return `[ESCALATION ${record.severity}] ${record.message}\n`
        + `Source: ${record.source}. Id: ${record.id}. Acknowledge with: omc escalate ack ${record.id}`;
}
const PENDING_RAISE_LEASE_MS = 60 * 60_000;
function processIsZombie(pid) {
    if (process.platform !== "linux")
        return false;
    try {
        const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
        const end = statText.lastIndexOf(")");
        if (end < 0)
            return false;
        const state = statText.slice(end + 2).split(" ")[0];
        return state === "Z" || state === "X";
    }
    catch {
        return false;
    }
}
function processStartMs(pid) {
    if (process.platform === "linux") {
        try {
            const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
            const end = statText.lastIndexOf(")");
            if (end < 0)
                return null;
            const fields = statText.slice(end + 2).split(" ");
            const startTicks = Number(fields[19]);
            const procStat = readFileSync("/proc/stat", "utf8");
            const btimeMatch = procStat.match(/^btime\s+(\d+)/m);
            const btime = btimeMatch ? Number(btimeMatch[1]) : NaN;
            if (!Number.isFinite(startTicks) || !Number.isFinite(btime))
                return null;
            return btime * 1000 + (startTicks * 1000) / 100;
        }
        catch {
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
        }
        catch {
            return null;
        }
    }
    return null;
}
function pendingRaiseIsLive(marker) {
    if (!marker || typeof marker !== "object")
        return false;
    if (typeof marker.token !== "string" || typeof marker.started_at !== "string")
        return false;
    const started = Date.parse(marker.started_at);
    if (!Number.isFinite(started) || Date.now() - started > PENDING_RAISE_LEASE_MS)
        return false;
    if (typeof marker.pid !== "number" || !Number.isSafeInteger(marker.pid) || marker.pid <= 0)
        return false;
    if (processIsZombie(marker.pid))
        return false;
    const processStarted = processStartMs(marker.pid);
    if (processStarted !== null && started + 2_000 < processStarted)
        return false;
    try {
        process.kill(marker.pid, 0);
        return true;
    }
    catch (error) {
        return error.code === "EPERM";
    }
}
/** Restores orphaned pending raises to the state before their raise, so a later run can raise them again. */
function reconcilePendingRaises(escalations) {
    let changed = false;
    for (const record of escalations) {
        const marker = record.pending_raise;
        if (!marker || pendingRaiseIsLive(marker))
            continue;
        delete record.pending_raise;
        const before = marker.before;
        if (before &&
            ESCALATION_SEVERITIES.includes(before.severity) &&
            typeof before.reescalation_count === "number" &&
            typeof before.last_escalated_at === "string") {
            record.severity = before.severity;
            record.reescalation_count = before.reescalation_count;
            record.last_escalated_at = before.last_escalated_at;
        }
        changed = true;
    }
    return changed;
}
const NEXT_SEVERITY = {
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
export async function reescalateStale(file, options = {}) {
    const now = options.now ?? new Date();
    const settings = getEscalationSettings();
    const token = randomBytes(8).toString("hex");
    const pending = withStoreLock(file, () => {
        const escalations = readEscalations(file);
        const reconciled = reconcilePendingRaises(escalations);
        const raises = [];
        escalations.forEach((record, index) => {
            const to = NEXT_SEVERITY[record.severity];
            if (!to || record.acked_at || record.closed_at || record.pending_raise)
                return;
            if (record.reescalation_count >= settings.max_reescalations)
                return;
            if (!isStale(record, settings.stale_threshold_minutes, now))
                return;
            const updated = {
                ...record,
                severity: to,
                reescalation_count: record.reescalation_count + 1,
                last_escalated_at: now.toISOString(),
            };
            const marker = {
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
                change: { record: updated, from: record.severity, to, delivered: options.dryRun ? null : false },
            });
        });
        if (!options.dryRun && (reconciled || raises.length > 0))
            writeEscalations(file, escalations);
        return raises;
    });
    if (options.dryRun || pending.length === 0)
        return pending.map((raise) => raise.change);
    for (const raise of pending) {
        if (!claimRaiseForDelivery(file, raise, token)) {
            raise.change.delivered = false;
            continue;
        }
        try {
            raise.change.delivered = await raiseReachedLevel(raise.change.record, settings);
        }
        catch {
            raise.change.delivered = false;
        }
        // Persist each completed raise before waiting on another send, so an interrupted batch keeps confirmed transitions.
        settleRaises(file, [raise], token);
    }
    return pending.map((raise) => raise.change);
}
/** A raise reached its level when the level's route names the inbox and has no platform, or a platform accepted the message. */
async function raiseReachedLevel(record, settings) {
    const routes = settings.routes[record.severity] ?? [];
    if (routes.includes("inbox") && escalationPlatforms(routes).length === 0)
        return true;
    const result = await routeEscalation(record, settings);
    return result?.anySuccess === true;
}
/** Claims one raise for delivery and renews the lease of every queued raise of this batch under the store lock. */
function claimRaiseForDelivery(file, raise, token) {
    return withStoreLock(file, () => {
        const escalations = readEscalations(file);
        const current = escalations.find((record) => record.id === raise.before.id);
        if (!current || !current.pending_raise || current.pending_raise.token !== token)
            return false;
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
function settleRaises(file, raises, token) {
    withStoreLock(file, () => {
        const escalations = readEscalations(file);
        for (const raise of raises) {
            const current = escalations.find((record) => record.id === raise.before.id);
            if (!current || !current.pending_raise || current.pending_raise.token !== token)
                continue;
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
export async function routeEscalation(record, settings = getEscalationSettings()) {
    const platforms = escalationPlatforms(settings.routes[record.severity]);
    if (platforms.length === 0)
        return null;
    return notify("escalation", {
        sessionId: record.id,
        message: escalationMessage(record),
        platforms,
    });
}
