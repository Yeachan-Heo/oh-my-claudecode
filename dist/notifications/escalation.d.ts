/**
 * Escalation protocol: severity levels, acknowledgement, and stale re-escalation.
 *
 * State lives in `.omc/state/escalations.json` (written atomically). Settings live in the
 * `escalation` section of `.omc-config.json`, next to `notifications`.
 *
 * Design source: gastown docs/design/escalation.md (MIT): severity levels, routes per level,
 * acknowledgement, and re-escalation of entries nobody acknowledged.
 */
import type { DispatchResult, NotificationPlatform } from "./types.js";
export declare const ESCALATION_SEVERITIES: readonly ["MEDIUM", "HIGH", "CRITICAL"];
export type EscalationSeverity = (typeof ESCALATION_SEVERITIES)[number];
/** Where an escalation goes: `inbox` is the SessionStart view, the others are notification platforms. */
export declare const ESCALATION_ROUTES: readonly ["inbox", "telegram", "discord", "slack", "feishu", "webhook"];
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
/** The store file of the current project (`.omc/state/escalations.json`, honours OMC_STATE_DIR). */
export declare function escalationStorePath(): string;
/** Effective settings: each configured value replaces its default; unknown route names are dropped. */
export declare function getEscalationSettings(): EscalationSettings;
export declare function readEscalations(file: string): EscalationRecord[];
/** A new open record. Nothing is stored; see appendEscalation. */
export declare function buildEscalation(input: EscalationInput, now?: Date): EscalationRecord;
export declare function appendEscalation(file: string, record: EscalationRecord): void;
/** Marks the entry acknowledged. The first acknowledgement time is kept. */
export declare function ackEscalation(file: string, id: string, note: string | undefined, now?: Date): EscalationRecord;
export declare function closeEscalation(file: string, id: string, reason: string | undefined, now?: Date): EscalationRecord;
export interface EscalationListOptions {
    /** Only entries nobody acknowledged yet. */
    unacked?: boolean;
    /** Unacknowledged entries not raised within the stale threshold. */
    stale?: boolean;
}
/** Open (not closed) entries, optionally narrowed. */
export declare function listEscalations(file: string, options?: EscalationListOptions, now?: Date): EscalationRecord[];
/** True when the entry was last raised more than `thresholdMinutes` ago. */
export declare function isStale(record: EscalationRecord, thresholdMinutes: number, now: Date): boolean;
export declare function escalationPlatforms(routes: readonly EscalationRoute[]): NotificationPlatform[];
export declare function escalationMessage(record: EscalationRecord): string;
export interface ReescalationChange {
    record: EscalationRecord;
    from: EscalationSeverity;
    to: EscalationSeverity;
    /**
     * Whether the raise reached its level: the level's route names the inbox and has no platform (so the inbox view shows the
     * entry), or a platform accepted the message. A raise that did not reach its level is undone in the store. Null with dryRun.
     */
    delivered: boolean | null;
}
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
export declare function reescalateStale(file: string, options?: {
    dryRun?: boolean;
    now?: Date;
}): Promise<ReescalationChange[]>;
/**
 * Sends the entry to the platforms its severity routes to. The `inbox` route is the SessionStart view and sends nothing.
 * An entry whose route names no platform sends nothing.
 */
export declare function routeEscalation(record: EscalationRecord, settings?: EscalationSettings): Promise<DispatchResult | null>;
