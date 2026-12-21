/**
 * Skill curator core for learned skills.
 *
 * Everything here is behind the switch OMC_SKILL_CURATOR=1 (default off). With the switch off, no usage is recorded.
 * State lives under the global OMC state directory, outside every skill directory, so the skill finder never sees it.
 */
import { appendFileSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, } from 'fs';
import { createHash } from 'crypto';
import { basename, dirname, join } from 'path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { ensureClaudeCodeUserSkillCompat, omcLearnedCompatName, removeClaudeCodeUserSkillCompat, removeEmptyOmcLearnedSourceDir, } from '../../utils/user-skill-compat.js';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Number of recent session IDs kept per skill for the once-per-session usage count. */
const SESSION_IDS_LIMIT = 64;
export function isSkillCuratorEnabled(env = process.env) {
    return env.OMC_SKILL_CURATOR === '1';
}
export function skillCuratorPaths() {
    const root = getGlobalOmcStatePath('skill-curator');
    return {
        root,
        usageFile: join(root, 'usage.json'),
        ledgerFile: join(root, 'ledger.jsonl'),
        stateFile: join(root, 'state.json'),
        archiveDir: join(root, 'archive'),
        backupsDir: join(root, 'backups'),
    };
}
/** The usage map. A missing file is an empty map; a file that exists but does not parse throws, so no write can erase it. */
export function readSkillUsage() {
    let text;
    try {
        text = readFileSync(skillCuratorPaths().usageFile, 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return {};
        throw error;
    }
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`skill curator usage file is not a JSON object: ${skillCuratorPaths().usageFile}`);
    }
    return parsed;
}
function writeSkillUsage(usage) {
    const { usageFile } = skillCuratorPaths();
    mkdirSync(dirname(usageFile), { recursive: true });
    atomicWriteJsonSync(usageFile, usage);
}
/**
 * One read-modify-write of usage.json under the file lock, so two hooks cannot drop each other's update.
 * Throws when the lock is not acquired or the existing file does not parse; nothing is written in that case.
 */
function updateUsage(change) {
    const { usageFile } = skillCuratorPaths();
    mkdirSync(dirname(usageFile), { recursive: true });
    return withFileLockSync(lockPathFor(usageFile), () => {
        const usage = readSkillUsage();
        const result = change(usage);
        writeSkillUsage(usage);
        return result;
    }, { timeoutMs: 2000 });
}
function newUsageRecord(now) {
    return {
        injections: 0,
        firstSeen: now,
        lastInjected: null,
        pinned: false,
        locked: false,
        adopted: false,
        state: 'active',
    };
}
/**
 * Counts one injection for each path once per session. Called by markSkillsInjected, and starts or continues the
 * observation run, so the idle clock has a start after the first injection. Without a session ID every call counts,
 * which keeps direct callers working.
 */
export function recordSkillUsage(paths, now, sessionId) {
    if (paths.length === 0)
        return;
    noteObservation(now);
    updateUsage((usage) => {
        for (const path of paths) {
            const record = usage[path] ?? newUsageRecord(now);
            const sessionIds = record.sessionIds ?? [];
            if (sessionId !== undefined && sessionIds.includes(sessionId)) {
                // The count is once per session, but the skill was used just now: keep idle time and state current.
                record.lastInjected = now;
                record.state = 'active';
                usage[path] = record;
                continue;
            }
            record.injections += 1;
            record.lastInjected = now;
            record.state = 'active';
            if (sessionId !== undefined)
                record.sessionIds = [...sessionIds, sessionId].slice(-SESSION_IDS_LIMIT);
            usage[path] = record;
        }
    });
}
export const DEFAULT_CURATION_CONFIG = { staleDays: 14, archiveDays: 30, graceDays: 14 };
/**
 * Plans one curation pass. Pure: reads no file and writes nothing.
 * Scope: user skills with source extracted or promoted, and manual skills the user adopted. Project skills and
 * other manual skills are reported only. A pinned or locked skill is skipped. Idle time counts from the last
 * injection, or from the file change when the skill was never injected or written since that injection, and never
 * before trackingStartedAt (the start of the observation run) or the last restore. Usage is not recorded outside an
 * observation run, so older time is not idle time.
 */
export function planCuration(now, skills, usage, trackingStartedAt, config = DEFAULT_CURATION_CONFIG) {
    return skills.map((skill) => {
        const record = usage[skill.path];
        const lastUsed = record?.lastInjected ?? null;
        // A file written after the last injection is a new generation at this path; the old use must not archive it.
        const newGeneration = lastUsed === null || skill.mtimeMs > lastUsed;
        const idleFrom = Math.max(newGeneration ? skill.mtimeMs : lastUsed, record?.restoredAt ?? 0, trackingStartedAt);
        const idleDays = (now - idleFrom) / DAY_MS;
        const entry = (decision, reason) => ({
            path: skill.path,
            decision,
            idleDays,
            reason,
        });
        if (skill.scope !== 'user')
            return entry('report', 'project skill is reported only');
        const curated = skill.source === 'extracted' || skill.source === 'promoted';
        if (!curated && !record?.adopted)
            return entry('report', 'manual skill is reported until adopted');
        if (record?.pinned)
            return entry('skipped', 'pinned');
        if (record?.locked)
            return entry('skipped', 'locked');
        if (newGeneration && now - skill.mtimeMs < config.graceDays * DAY_MS) {
            return entry('active', 'within the grace period after the file change');
        }
        if (idleDays >= config.archiveDays)
            return entry('archive', `idle for ${Math.floor(idleDays)} days`);
        if (idleDays >= config.staleDays)
            return entry('stale', `idle for ${Math.floor(idleDays)} days`);
        return entry('active', 'recently used');
    });
}
export function readLedger() {
    let text;
    try {
        text = readFileSync(skillCuratorPaths().ledgerFile, 'utf8');
    }
    catch {
        return [];
    }
    // Appends are not atomic across processes: a torn final line must not hide the valid history before it.
    const rows = [];
    for (const line of text.split('\n')) {
        if (line.trim() === '')
            continue;
        try {
            rows.push(JSON.parse(line));
        }
        catch {
            // Skip the malformed record; the other rows stay readable.
        }
    }
    return rows;
}
function appendLedger(row) {
    const { ledgerFile } = skillCuratorPaths();
    mkdirSync(dirname(ledgerFile), { recursive: true });
    let prefix = '';
    try {
        const text = readFileSync(ledgerFile, 'utf8');
        // A torn last record has no newline: start the new one on a fresh line so it is not read as part of it.
        if (text.length > 0 && !text.endsWith('\n'))
            prefix = '\n';
    }
    catch {
        // No ledger yet.
    }
    appendFileSync(ledgerFile, `${prefix}${JSON.stringify(row)}\n`);
}
export function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}
/** Moves a file. Across devices, where rename refuses, the file is copied and the source removed. */
export function moveFile(from, to) {
    mkdirSync(dirname(to), { recursive: true });
    try {
        renameSync(from, to);
    }
    catch (error) {
        if (error.code !== 'EXDEV')
            throw error;
        copyFileSync(from, to);
        unlinkSync(from);
    }
}
/**
 * Moves a file without ever replacing an existing destination. A hard link is atomic and refuses an existing file; across
 * devices, where a link is impossible, the destination is created exclusively before the copy.
 */
function moveFileNoClobber(from, to) {
    mkdirSync(dirname(to), { recursive: true });
    try {
        linkSync(from, to);
        unlinkSync(from);
        return;
    }
    catch (error) {
        if (error.code !== 'EXDEV')
            throw error;
    }
    closeSync(openSync(to, 'wx'));
    try {
        copyFileSync(from, to);
    }
    catch (error) {
        unlinkSync(to);
        throw error;
    }
    unlinkSync(from);
}
export function archiveStamp(now) {
    return new Date(now).toISOString().replace(/[:.]/g, '-');
}
/** Archive file name: `<stamp>_<skill file name>`, with `-<n>` before the underscore when the stamp repeats. */
const ARCHIVE_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z(?:-\d+)?_(.+\.md)$/;
export function listArchived() {
    const { archiveDir } = skillCuratorPaths();
    try {
        return readdirSync(archiveDir).filter((name) => ARCHIVE_NAME.test(name)).sort();
    }
    catch {
        return [];
    }
}
/**
 * The latest ledger row that archived the skill at this absolute path, whether or not it was restored since. Keyed by
 * the path, not by the archive file name: nested skills (`<name>/SKILL.md`) all share the basename SKILL.md.
 * A copy that a purge removed is skipped, so an older surviving copy stays reachable; a copy a restore consumed is
 * still returned, so the command can report that the skill already exists instead of claiming there is no archive.
 */
export function latestArchiveOf(path) {
    const rows = readLedger();
    const consumedByRestore = new Set(rows.flatMap((row) => row.action === 'restore' && row.archive !== undefined ? [row.archive] : []));
    for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index];
        if (row.action === 'archive'
            && row.path === path
            && row.archive !== undefined
            && (existsSync(row.archive) || consumedByRestore.has(row.archive))) {
            return { path: row.path, archive: row.archive };
        }
    }
    return null;
}
/** One lifecycle operation at a time: archive, restore, purge and flag changes share this lock. */
function withCuratorLock(fn) {
    const { root } = skillCuratorPaths();
    mkdirSync(root, { recursive: true });
    return withFileLockSync(lockPathFor(join(root, 'lifecycle')), fn, { timeoutMs: 2000 });
}
/** Runs skill creation under the same lock as archive/restore, so a new generation is never archived mid-write. */
export function withSkillLifecycleLock(fn) {
    return withCuratorLock(fn);
}
/** Moves an archived skill back to the path it was archived from. Never overwrites, and the move is retryable. */
export function restoreSkill(archive, path, now) {
    withCuratorLock(() => {
        if (existsSync(path))
            throw new Error(`already exists: ${path}`);
        moveFileNoClobber(archive, path);
        try {
            updateUsage((usage) => {
                const record = usage[path] ?? newUsageRecord(now);
                record.state = 'active';
                record.restoredAt = now;
                usage[path] = record;
            });
        }
        catch (error) {
            // A restore the usage file does not record would be archived again on the next pass, so the file goes back.
            try {
                moveFileNoClobber(path, archive);
            }
            catch {
                // The file stays restored; the caller still sees why the state update failed.
            }
            throw error;
        }
        const compatName = omcLearnedCompatName(path);
        if (compatName !== null)
            ensureClaudeCodeUserSkillCompat(compatName, path);
        appendLedger({ action: 'restore', path, archive, at: now });
    });
}
/** Removes an archived file for good. The only operation that deletes learned skill content. */
export function purgeArchived(archive, path, now) {
    withCuratorLock(() => {
        const sha256 = sha256Hex(readFileSync(archive));
        unlinkSync(archive);
        appendLedger({ action: 'purge', path, archive, sha256, at: now });
    });
}
export function setUsageState(path, state) {
    updateUsage((usage) => {
        const record = usage[path];
        if (record)
            record.state = state;
    });
}
/**
 * Moves a learned skill into the archive directory (outside every skill directory) and records it in the ledger.
 * Never deletes: the archive file keeps the exact bytes, and `restore` moves it back.
 */
export function archiveSkill(path, now, options = {}) {
    return withCuratorLock(() => {
        // Recheck the protection flags under the lifecycle lock: a pin or lock that lands after planning must win.
        const record = readSkillUsage()[path];
        if (record?.pinned)
            throw new Error(`pinned skills are not archived: ${path}`);
        if (record?.locked)
            throw new Error(`locked skills are not archived: ${path}`);
        if (options.requireIdle) {
            // Recheck idle time under the same lock: an injection after planning keeps the skill active.
            const mtimeMs = statSync(path).mtimeMs;
            const lastUsed = record?.lastInjected ?? null;
            const newGeneration = lastUsed === null || mtimeMs > lastUsed;
            const idleFrom = Math.max(newGeneration ? mtimeMs : lastUsed, record?.restoredAt ?? 0, options.trackingStartedAt ?? 0);
            if ((now - idleFrom) / DAY_MS < DEFAULT_CURATION_CONFIG.archiveDays) {
                throw new Error(`no longer idle for archive: ${path}`);
            }
        }
        const { archiveDir } = skillCuratorPaths();
        const sha256 = sha256Hex(readFileSync(path));
        mkdirSync(archiveDir, { recursive: true });
        // Names stay unique across ledger history, not only current files: a concurrent restore can free a name whose
        // ledger rows still map another source path to it.
        const used = new Set(readLedger().flatMap((row) => (row.archive === undefined ? [] : [row.archive])));
        let candidate = join(archiveDir, `${archiveStamp(now)}_${basename(path)}`);
        for (let suffix = 1; existsSync(candidate) || used.has(candidate); suffix += 1) {
            candidate = join(archiveDir, `${archiveStamp(now)}-${suffix}_${basename(path)}`);
        }
        moveFile(path, candidate);
        try {
            appendLedger({ action: 'archive', path, archive: candidate, sha256, at: now });
        }
        catch (error) {
            // An archive the ledger does not record cannot be restored, so the file goes back where it was. A skill that a
            // concurrent learner recreated at that path is never overwritten; the archive copy is kept when the path is taken.
            try {
                moveFileNoClobber(candidate, path);
            }
            catch {
                // The path is occupied again: keep the archived copy and report the ledger failure.
            }
            throw error;
        }
        // The compat entry is the Claude Code copy of the skill; left in place, the archived skill stays live there.
        const compatName = omcLearnedCompatName(path);
        if (compatName !== null) {
            removeClaudeCodeUserSkillCompat(compatName, path, candidate);
            removeEmptyOmcLearnedSourceDir(path);
        }
        setUsageState(path, 'archived');
        return candidate;
    });
}
/** Applies a plan: archives the `archive` entries and updates the stale state of the others. */
export function applyCuration(entries, now, trackingStartedAt = 0) {
    const result = { archived: [], stale: [], failed: [] };
    for (const entry of entries) {
        if (entry.decision === 'stale')
            result.stale.push(entry.path);
    }
    if (entries.some((entry) => entry.decision === 'stale' || entry.decision === 'active')) {
        updateUsage((usage) => {
            for (const entry of entries) {
                const record = usage[entry.path];
                if (!record)
                    continue;
                if (entry.decision === 'stale')
                    record.state = 'stale';
                else if (entry.decision === 'active')
                    record.state = 'active';
            }
        });
    }
    for (const entry of entries) {
        if (entry.decision !== 'archive')
            continue;
        try {
            archiveSkill(entry.path, now, { requireIdle: true, trackingStartedAt });
            result.archived.push(entry.path);
        }
        catch (error) {
            result.failed.push({ path: entry.path, reason: error instanceof Error ? error.message : String(error) });
        }
    }
    return result;
}
/** Sets a policy flag (pinned, locked, adopted) of a skill and records the change in the ledger. */
export function setSkillFlag(path, flag, value, now) {
    withCuratorLock(() => {
        updateUsage((usage) => {
            const record = usage[path] ?? newUsageRecord(now);
            record[flag] = value;
            usage[path] = record;
        });
        appendLedger({ action: 'flag', path, at: now, flag, value });
    });
}
export function isSkillLocked(path) {
    return readSkillUsage()[path]?.locked === true;
}
// ---------------------------------------------------------------------------
// Run schedule
// ---------------------------------------------------------------------------
/** A curation pass runs at most once in this interval. */
export const CURATION_INTERVAL_MS = 7 * DAY_MS;
/** The previous session must have started at least this long before the run, so a pass never starts during an active session. */
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
export function readSchedule() {
    try {
        const parsed = JSON.parse(readFileSync(skillCuratorPaths().stateFile, 'utf8'));
        return {
            lastRunAt: typeof parsed.lastRunAt === 'number' ? parsed.lastRunAt : null,
            sessionStartAt: typeof parsed.sessionStartAt === 'number' ? parsed.sessionStartAt : null,
            trackingStartedAt: typeof parsed.trackingStartedAt === 'number' ? parsed.trackingStartedAt : null,
        };
    }
    catch {
        return { lastRunAt: null, sessionStartAt: null, trackingStartedAt: null };
    }
}
/** A session start with the switch on older than this ends the observation run: the usage since then is not observed. */
export const OBSERVATION_GAP_MS = CURATION_INTERVAL_MS;
/**
 * True when no session start with the switch on was recorded within OBSERVATION_GAP_MS. Usage is recorded only while the
 * switch is on, so the time since such a gap must not count as idle time.
 */
export function isObservationGap(schedule, now) {
    return schedule.sessionStartAt === null || now - schedule.sessionStartAt > OBSERVATION_GAP_MS;
}
/**
 * Starts or continues the observation run on an injection event while the switch is on. The first injection opens the
 * run at `now`; later ones keep its start and only move `sessionStartAt`. An observation gap starts a new run, so time
 * that was never observed does not count as idle time.
 */
export function noteObservation(now) {
    if (!isSkillCuratorEnabled())
        return;
    const schedule = readSchedule();
    const trackingStartedAt = schedule.trackingStartedAt !== null && !isObservationGap(schedule, now) ? schedule.trackingStartedAt : now;
    writeSchedule({ ...schedule, sessionStartAt: now, trackingStartedAt });
}
/**
 * Start of the idle clock for a plan made outside a background pass: the
 * observation run start while the switch is on and no gap has been seen. With the switch off, or in a gap, now is
 * returned, so no skill counts as idle.
 */
export function idleClockStart(now) {
    const schedule = readSchedule();
    if (!isSkillCuratorEnabled() || schedule.trackingStartedAt === null || isObservationGap(schedule, now))
        return now;
    return schedule.trackingStartedAt;
}
export function writeSchedule(schedule) {
    const { stateFile } = skillCuratorPaths();
    mkdirSync(dirname(stateFile), { recursive: true });
    atomicWriteJsonSync(stateFile, schedule);
}
/**
 * Decides whether a background pass runs now. The first observation (no lastRunAt) only records the baseline and
 * answers false. Later: at least 7 days since the last pass, and the previous session started at least 2 hours
 * before now, so a pass never starts in the middle of a session that is still active.
 */
export function shouldRun(schedule, now) {
    if (schedule.lastRunAt === null) {
        writeSchedule({ ...readSchedule(), lastRunAt: now });
        return false;
    }
    if (now - schedule.lastRunAt < CURATION_INTERVAL_MS)
        return false;
    const previous = schedule.previousSessionStartAt;
    return typeof previous === 'number' && now - previous >= SESSION_IDLE_MS;
}
/** Records that a curation pass ran now. */
export function markCurationRun(now) {
    writeSchedule({ ...readSchedule(), lastRunAt: now });
}
