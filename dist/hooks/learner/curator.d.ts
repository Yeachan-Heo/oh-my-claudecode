/**
 * Skill curator core for learned skills.
 *
 * Everything here is behind the switch OMC_SKILL_CURATOR=1 (default off). With the switch off, no usage is recorded.
 * State lives under the global OMC state directory, outside every skill directory, so the skill finder never sees it.
 */
export type SkillSource = 'extracted' | 'promoted' | 'manual';
/** Usage and policy record of one learned skill, keyed by its absolute path in usage.json. */
export interface SkillUsageRecord {
    /** Number of sessions in which the skill was injected. */
    injections: number;
    /** Epoch milliseconds of the first recorded injection. */
    firstSeen: number;
    /** Epoch milliseconds of the last injection, or null when never injected. */
    lastInjected: number | null;
    pinned: boolean;
    locked: boolean;
    adopted: boolean;
    state: 'active' | 'stale' | 'archived';
    /** Epoch milliseconds of the last `restore`. Idle time counts from it, so a restored skill gets a new 30-day window. */
    restoredAt?: number;
    /**
     * The most recent session IDs in which the skill was injected, newest last. The session cache expires after an hour,
     * so the usage count keeps its own record and a long session does not count twice.
     */
    sessionIds?: string[];
}
export type SkillUsageMap = Record<string, SkillUsageRecord>;
export declare function isSkillCuratorEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function skillCuratorPaths(): {
    root: string;
    usageFile: string;
    ledgerFile: string;
    stateFile: string;
    sessionsFile: string;
    archiveDir: string;
    backupsDir: string;
};
/** The usage map. A missing file is an empty map; a file that exists but does not parse throws, so no write can erase it. */
export declare function readSkillUsage(): SkillUsageMap;
/**
 * The usage record of the file at a path. An archived record belongs to the file archived there, so a skill recreated
 * at that path starts without it.
 */
export declare function liveUsageRecord(record: SkillUsageRecord | undefined): SkillUsageRecord | undefined;
/** The usage record of the file at path, as one view over its symlink aliases; undefined when no live record names it. */
export declare function usageRecordForPath(usage: SkillUsageMap, path: string): SkillUsageRecord | undefined;
/**
 * Counts one injection for each path once per session. Called by markSkillsInjected, and starts or continues the
 * observation run, so the idle clock has a start after the first injection. Without a session ID every call counts,
 * which keeps direct callers working.
 */
export declare function recordSkillUsage(paths: string[], now: number, sessionId?: string): void;
export interface CurationConfig {
    /** Idle days after which a skill is reported as stale. */
    staleDays: number;
    /** Idle days after which a skill in scope is archived. */
    archiveDays: number;
    /** Days after the file change before a never-injected skill can leave the active state. */
    graceDays: number;
}
export declare const DEFAULT_CURATION_CONFIG: CurationConfig;
/** A learned skill file as the planner sees it. */
export interface CuratorSkill {
    path: string;
    scope: 'user' | 'project';
    source: SkillSource | null;
    mtimeMs: number;
}
export type CurationDecision = 'active' | 'stale' | 'archive' | 'skipped' | 'report';
export interface CurationEntry {
    path: string;
    decision: CurationDecision;
    idleDays: number;
    reason: string;
}
export interface CurationResult {
    archived: string[];
    stale: string[];
    /** Entries that could not be archived, with the reason. The rest of the pass still runs. */
    failed: Array<{
        path: string;
        reason: string;
    }>;
}
/**
 * Plans one curation pass. Pure: reads no file and writes nothing.
 * Scope: user skills with source extracted or promoted, and manual skills the user adopted. Project skills and
 * other manual skills are reported only. A pinned or locked skill is skipped. Idle time counts from the last
 * injection, or from the file change when the skill was never injected or written since that injection, and never
 * before trackingStartedAt (the start of the observation run) or the last restore. Usage is not recorded outside an
 * observation run, so older time is not idle time.
 */
export declare function planCuration(now: number, skills: CuratorSkill[], usage: SkillUsageMap, trackingStartedAt: number, config?: CurationConfig): CurationEntry[];
/** One ledger row. `action` is archive, restore, purge, flag, or archive-rollback, which voids the archive row of a copy an archive moved back to its path. */
export interface LedgerRow {
    action: string;
    path: string;
    at: number;
    archive?: string;
    sha256?: string;
    flag?: 'pinned' | 'locked' | 'adopted';
    value?: boolean;
}
export declare function readLedger(): LedgerRow[];
export declare function sha256Hex(bytes: Buffer): string;
/** Moves a file. Across devices, where rename refuses, the file is copied and the source removed. */
export declare function moveFile(from: string, to: string): void;
export declare function archiveStamp(now: number): string;
export declare function listArchived(): string[];
/**
 * The latest ledger row that archived the skill at this absolute path, whether or not it was restored since. Keyed by
 * the path, not by the archive file name: nested skills (`<name>/SKILL.md`) all share the basename SKILL.md.
 * A copy that a purge removed is skipped, so an older surviving copy stays reachable; a copy a restore consumed is
 * still returned, so the command can report that the skill already exists instead of claiming there is no archive.
 * A copy an archive rolled back is not on disk and has no restore row, so it is skipped as well.
 */
export declare function latestArchiveOf(path: string): {
    path: string;
    archive: string;
} | null;
/** Runs skill creation under the same lock as archive/restore, so a new generation is never archived mid-write. */
export declare function withSkillLifecycleLock<T>(fn: () => T): T;
/** Moves an archived skill back to the path it was archived from. Never overwrites, and the move is retryable. */
export declare function restoreSkill(archive: string, path: string, now: number): void;
/** Removes an archived file for good. The only operation that deletes learned skill content. */
export declare function purgeArchived(archive: string, path: string, now: number): void;
/**
 * Moves a learned skill into the archive directory (outside every skill directory) and records it in the ledger.
 * Never deletes: the archive file keeps the exact bytes, and `restore` moves it back.
 */
export declare function archiveSkill(path: string, now: number, options?: {
    requireIdle?: boolean;
    trackingStartedAt?: number;
}): string;
/** Applies a plan: archives the `archive` entries and updates the stale state of the others. */
export declare function applyCuration(entries: CurationEntry[], now: number, trackingStartedAt?: number): CurationResult;
/** Sets a policy flag (pinned, locked, adopted) of a skill and records the change in the ledger. */
export declare function setSkillFlag(path: string, flag: 'pinned' | 'locked' | 'adopted', value: boolean, now: number): void;
export declare function isSkillLocked(path: string): boolean;
/** A curation pass runs at most once in this interval. */
export declare const CURATION_INTERVAL_MS: number;
/** The previous session must have started at least this long before the run, so a pass never starts during an active session. */
export declare const SESSION_IDLE_MS: number;
export interface CuratorSchedule {
    /** Epoch milliseconds of the last curation pass, or null before the first observation. */
    lastRunAt: number | null;
    /** Epoch milliseconds of the most recent injection observation (a session start while the switch is on). */
    sessionStartAt: number | null;
    /**
     * Epoch milliseconds of a skill injection seen while the switch was off. Usage is not recorded then, so the
     * observation run is broken: the next session start with the switch on begins a new one.
     */
    activityWhileDisabledAt?: number | null;
    /**
     * Epoch milliseconds where the current observation run starts. Usage is recorded only while the switch is on, so a
     * run ends at a gap (see isObservationGap), and the next session start with the switch on begins a new one.
     */
    trackingStartedAt: number | null;
}
export interface CuratorSessions {
    /** Open sessions keyed by session id, mapped to their start epoch ms. A session leaves on SessionEnd. */
    active: Record<string, number>;
    /** Session ends that arrived before their SessionStart child registered them; consumed on start. */
    ended: Record<string, number>;
    /** Boot identity of the host that wrote the active map; sessions from an earlier boot cannot still be alive. */
    bootId?: string;
    /** Host boot time estimate (epoch ms), used when the platform exposes no stable boot id. */
    bootTimeMs?: number;
}
export declare function readSchedule(): CuratorSchedule;
/**
 * Records that a skill was injected while the switch was off. Nothing is counted for curation then, so the observation
 * run cannot be trusted after this point (see isObservationGap). Best-effort and once per timestamp; the injection
 * hook must never fail because of it.
 */
export declare function noteActivityWhileDisabled(now: number): void;
/** A session start with the switch on older than this ends the observation run: the usage since then is not observed. */
export declare const OBSERVATION_GAP_MS: number;
export declare function readCuratorSessions(): CuratorSessions;
/**
 * True when no session start with the switch on was recorded within OBSERVATION_GAP_MS. Usage is recorded only while the
 * switch is on, so the time since such a gap must not count as idle time.
 */
export declare function isObservationGap(schedule: CuratorSchedule, now: number): boolean;
/**
 * Starts or continues the observation run on an injection event while the switch is on. The first injection opens the
 * run at `now`; later ones keep its start and only move `sessionStartAt`. An observation gap starts a new run, so time
 * that was never observed does not count as idle time.
 */
export declare function noteObservation(now: number): void;
/**
 * Start of the idle clock for a plan made outside a background pass: the
 * observation run start while the switch is on and no gap has been seen. With the switch off, or in a gap, now is
 * returned, so no skill counts as idle.
 */
export declare function idleClockStart(now: number): number;
export declare function writeSchedule(schedule: CuratorSchedule): void;
/**
 * Registers a live session with its own lock, so a busy curation pass can never drop a session registration. A
 * SessionEnd seen before this registration keeps the session out of the active set.
 */
export declare function registerSkillCuratorSession(sessionId: string | null | undefined, now: number): void;
/** Retires a session on SessionEnd, or records the end if its registration has not arrived yet. */
export declare function recordSkillCuratorSessionEnd(sessionId: string | null | undefined, now: number): void;
/**
 * Decides whether a background pass runs now. The first observation (no lastRunAt) only records the baseline and
 * answers false. Later: at least 7 days since the last pass, the previous session started at least 2 hours before
 * now, and no session other than the caller's is still active. SessionEnd removes a session from activeSessions, so
 * a session left open past SESSION_IDLE_MS still blocks the pass.
 */
export declare function shouldRun(schedule: {
    lastRunAt: number | null;
    previousSessionStartAt?: number | null;
    activeSessions?: Record<string, number>;
}, now: number, currentSessionId?: string): boolean;
/** Records that a curation pass ran now. */
export declare function markCurationRun(now: number): void;
