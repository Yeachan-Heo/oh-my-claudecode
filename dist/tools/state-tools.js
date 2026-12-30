/**
 * State Management MCP Tools
 *
 * Provides tools for reading, writing, and managing mode state files.
 * All paths are validated to stay within the worktree boundary.
 */
import { z } from 'zod';
import { createHash } from 'crypto';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync, constants as fsConstants } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { ensureOmcDir, resolveStateWorkingDirectory, isSensitiveStateLocation, probeGitTopLevel, resolveSessionStatePaths, ensureSessionStateDir, listSessionIds, validateSessionId, getOmcRoot, findGitMetadataDir, withWorktreePathRenderScope, ForeignWorkingDirectoryError, getCanonicalWorkingDirectoryRoots, OmcPaths, } from '../lib/worktree-paths.js';
import { resolveSessionId } from '../lib/session-id.js';
import { validatePayload } from '../lib/payload-limits.js';
import { canClearStateForSession, findCompletedSessionStateFiles, findCompletedSessionStateCandidates, findSessionOwnedStateCandidates, findSessionOwnedStateCandidatesForSessions, getStateSessionOwner, writeStateFileLocked, writeStateFileLockedIf, writeStateFileLockedCreateIf, withStateFileMutationLock, clearStateFileLockedIf, emergencyMutateStateFileIf, recoverEmergencyStateFile, getStateMutationLockDiagnostic, getStateMutationLockFailureMessage, observeStateFileActivation, } from '../lib/mode-state-io.js';
import { isModeActive, getActiveModes, getAllModeStatuses, clearModeState, getStateFilePath, MODE_CONFIGS, getActiveSessionsForMode } from '../hooks/mode-registry/index.js';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { clearPromptPrerequisiteState } from '../hooks/prompt-prerequisites/index.js';
import { namedWorkflowRuntimeSupported, validateNamedWorkflowStateStructure } from '../hooks/autopilot/named-workflow-resume-validator.js';
import { withProcessIdentityFileLock, withProcessIdentityFileLockSync } from '../team/process-identity-lock.js';
import { guardTeamPhase } from '../hooks/team-pipeline/phase-guard.js';
import { readTaskFiles } from '../hooks/todo-continuation/index.js';
const MAX_MIGRATION_FILE_BYTES = 1_048_576;
const REFUSE_SYMLINK_ANCESTORS_ENV = 'OMC_STATE_MIGRATE_REFUSE_SYMLINK_ANCESTORS';
/**
 * mkdir(recursive) would follow a symlinked ancestor of the root. Opt-in with OMC_STATE_MIGRATE_REFUSE_SYMLINK_ANCESTORS=1:
 * refuses a symlink between the home directory and the root, which also refuses a ~/.omc that links to another disk.
 */
function refuseSymlinkedAncestorsUnderHome(rootResolved) {
    const home = resolve(homedir());
    const fromHome = relative(home, rootResolved);
    if (fromHome === '' || fromHome === '..' || fromHome.startsWith(`..${sep}`) || isAbsolute(fromHome))
        return;
    let cursor = home;
    for (const segment of fromHome.split(/[\\/]+/).filter(Boolean)) {
        cursor = join(cursor, segment);
        let stat;
        try {
            stat = lstatSync(cursor);
        }
        catch {
            return; // first missing component: everything below it is created fresh
        }
        if (stat.isSymbolicLink()) {
            throw new Error('state_migrate_non_git refuses symlinked migration roots');
        }
    }
}
function ensureMigrationDirectoryTree(root, target) {
    const rootResolved = resolve(root);
    const targetResolved = resolve(target);
    const suffix = relative(rootResolved, targetResolved);
    if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
        throw new Error('state_migrate_non_git refuses a destination outside the canonical root');
    }
    if (process.env[REFUSE_SYMLINK_ANCESTORS_ENV] === '1')
        refuseSymlinkedAncestorsUnderHome(rootResolved);
    if (!existsSync(rootResolved))
        mkdirSync(rootResolved, { recursive: true });
    const rootStat = lstatSync(rootResolved);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error('state_migrate_non_git refuses symlinked migration roots');
    }
    let cursor = rootResolved;
    for (const segment of suffix.split(/[\\/]+/).filter(Boolean)) {
        cursor = join(cursor, segment);
        if (existsSync(cursor)) {
            const stat = lstatSync(cursor);
            if (stat.isSymbolicLink() || !stat.isDirectory()) {
                throw new Error('state_migrate_non_git refuses symlinked migration roots');
            }
            continue;
        }
        mkdirSync(cursor);
        const created = lstatSync(cursor);
        if (created.isSymbolicLink() || !created.isDirectory()) {
            throw new Error('state_migrate_non_git refuses symlinked migration roots');
        }
    }
}
// Canonical execution modes from mode-registry (deep-interview and self-improve
// are first-class modes with dedicated MODE_CONFIGS entries; ralplan remains an
// extra state-only mode handled via the registry-fallback path).
const EXECUTION_MODES = [
    'autopilot', 'autoresearch', 'team', 'ralph', 'deep-interview', 'self-improve'
];
// ultrawork and ultraqa were retired; their state stays read/clear-eligible for
// bounded cleanup of pre-existing retired state, but is not write-eligible.
const RETIRED_STATE_MODES = ['ultrawork', 'ultraqa'];
const STATE_TOOL_MODES = [
    ...EXECUTION_MODES,
    ...RETIRED_STATE_MODES,
    'ralplan',
    'omc-teams',
    'skill-active',
    // Runtime guard mode for $ultragoal; not MODE_CONFIGS-backed (#3630).
    'ultragoal',
    // Spec approval recorded by deep-interview's Crystallize step; kept apart from deep-interview state, whose release write replaces it.
    'spec-approval',
];
const STATE_WRITE_MODES = [
    ...EXECUTION_MODES,
    'ralplan',
    'omc-teams',
    'skill-active',
    'spec-approval',
];
const EXTRA_STATE_ONLY_MODES = ['ralplan', 'omc-teams', 'skill-active', 'ultragoal'];
const CANCEL_SIGNAL_TTL_MS = 30_000;
const MAX_REPORTED_STATE_CLEAR_PATHS = 10;
const TEAM_RUNTIME_PRESERVATION_NOTE = 'Native team runtimes and cleanup evidence are not removed by state_clear; use instance-validated team shutdown/job cleanup.';
const OWNER_SESSION_FALLBACK_MODES = new Set(['ralph']);
const CONVERGED_STATE_PATH_MODES = new Set(['ralph', 'ultrawork']);
const RETIRED_WORKFLOW_MODES = new Set(['ultrawork']);
function isRetiredWorkflowMode(mode) {
    return RETIRED_WORKFLOW_MODES.has(mode);
}
function getStateFileName(mode) {
    const normalizedName = mode.endsWith('-state') ? mode : `${mode}-state`;
    return `${normalizedName}.json`;
}
function readJsonRecord(filePath) {
    try {
        return JSON.parse(readFileSync(filePath, 'utf-8'));
    }
    catch {
        return null;
    }
}
function isJsonRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function omitUndefinedFields(record) {
    return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}
/**
 * With agent teams on, Claude Code keeps the task list under the first 8 characters of the session id;
 * the full id is the fallback. The records keep every field the task file has at runtime.
 */
function readSessionTasks(sessionId) {
    const tasks = readTaskFiles(`session-${sessionId.slice(0, 8)}`);
    return tasks.length > 0 ? tasks : readTaskFiles(sessionId);
}
function teamStateLockPath(statePath) {
    return `${statePath}.team-state.lock`;
}
/**
 * Team state is updated incrementally by the resume/monitor boundary. Keep
 * that update inside the portable Team lock and the canonical mode-state
 * mutation lock so a clear cannot remove the file between the read and
 * publication, even on platforms without flock.
 */
async function writeTeamState(statePath, sessionId, patch, phaseGuard) {
    return withProcessIdentityFileLock(teamStateLockPath(statePath), () => {
        if (!recoverEmergencyStateFile(statePath)) {
            const existing = existsSync(statePath) ? readJsonRecordStrict(statePath) : undefined;
            if (existing === null)
                return { result: 'corrupt' };
            if (sessionId && existing && getStateSessionOwner(existing) !== undefined && getStateSessionOwner(existing) !== sessionId) {
                return { result: 'foreign' };
            }
            return { result: 'failed' };
        }
        const transaction = withStateFileMutationLock(statePath, () => {
            const exists = existsSync(statePath);
            const current = exists ? readJsonRecordStrict(statePath) : {};
            if (current === null)
                return { result: 'corrupt' };
            if (sessionId) {
                const ownerSessionId = getStateSessionOwner(current);
                if (ownerSessionId && ownerSessionId !== sessionId)
                    return { result: 'foreign' };
            }
            let next = patch;
            let notice;
            if (phaseGuard) {
                const verdict = guardTeamPhase(current, patch, phaseGuard.tasks);
                if (verdict.action === 'refuse')
                    return { result: 'refused', reason: verdict.reason };
                next = verdict.patch;
                notice = verdict.notice;
            }
            if (!exists) {
                try {
                    atomicWriteJsonSync(statePath, next);
                    observeStateFileActivation(statePath, null, next);
                    return { result: 'written', state: next, notice };
                }
                catch (error) {
                    return { result: 'failed', error };
                }
            }
            const merged = {
                ...current,
                ...next,
                _meta: {
                    ...(isJsonRecord(current._meta) ? current._meta : {}),
                    ...(isJsonRecord(next._meta) ? next._meta : {}),
                },
            };
            try {
                atomicWriteJsonSync(statePath, merged);
                observeStateFileActivation(statePath, current, merged);
                return { result: 'written', state: merged, notice };
            }
            catch (error) {
                return { result: 'failed', error };
            }
        });
        return transaction.acquired
            ? transaction.value ?? { result: 'failed' }
            : { result: 'failed' };
    });
}
/** Distinguishes a missing file from malformed or non-object JSON. */
function readJsonRecordStrict(filePath) {
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
        return isJsonRecord(parsed) ? parsed : null;
    }
    catch {
        return null;
    }
}
const NAMED_WORKFLOW_MARKERS = ['workflow', 'workflowRunId', 'pipelineTracking'];
function hasOwnProperty(record, key) {
    return Object.prototype.hasOwnProperty.call(record, key);
}
/** Any own named-workflow marker, including a falsy value, makes the record runtime-owned. */
function hasNamedWorkflowMarker(record) {
    if (!record)
        return false;
    return NAMED_WORKFLOW_MARKERS.some((marker) => hasOwnProperty(record, marker));
}
function hasValidatedNamedWorkflowTuple(record) {
    if (!NAMED_WORKFLOW_MARKERS.every((marker) => hasOwnProperty(record, marker)))
        return false;
    const sessionId = getStateSessionOwner(record);
    return typeof sessionId === 'string' && validateNamedWorkflowStateStructure(record, sessionId) !== null;
}
/** A named pause request is an exact capability, not a state replay payload. */
function isExactNamedPauseRequest(record) {
    const allowed = new Set(['active', 'workflowRunId', 'target_state_sha256']);
    return record.active === false &&
        typeof record.workflowRunId === 'string' &&
        Object.keys(record).every((key) => allowed.has(key)) &&
        (!hasOwnProperty(record, 'target_state_sha256') ||
            (typeof record.target_state_sha256 === 'string' && /^[a-f0-9]{64}$/.test(record.target_state_sha256)));
}
function matchesNamedPauseTarget(current, sessionId, workflowRunId, stateDigest) {
    return current.active === true &&
        current.workflowRunId === workflowRunId &&
        hasValidatedNamedWorkflowTuple(current) &&
        getStateSessionOwner(current) === sessionId &&
        (stateDigest === undefined || createHash('sha256').update(JSON.stringify(current)).digest('hex') === stateDigest);
}
function listSessionIdsUnderOmcRoot(omcRoot) {
    const sessionsDir = join(omcRoot, 'state', 'sessions');
    if (!existsSync(sessionsDir)) {
        return [];
    }
    try {
        return readdirSync(sessionsDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .filter((name) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(name));
    }
    catch {
        return [];
    }
}
function getConvergedOmcRoots(root) {
    const canonicalRoot = getOmcRoot(root);
    if (process.env.OMC_STATE_DIR)
        return [canonicalRoot];
    if (probeGitTopLevel(root).status !== 'ok')
        return [canonicalRoot];
    const roots = new Set([canonicalRoot]);
    roots.add(join(root, OmcPaths.ROOT));
    roots.add(join(homedir(), OmcPaths.ROOT));
    return [...roots];
}
function getConvergedStateCandidates(mode, root, sessionId) {
    if (!CONVERGED_STATE_PATH_MODES.has(mode)) {
        return [];
    }
    const filename = getStateFileName(mode);
    const paths = new Set();
    for (const omcRoot of getConvergedOmcRoots(root)) {
        const stateDir = join(omcRoot, 'state');
        if (sessionId) {
            paths.add(join(stateDir, 'sessions', sessionId, filename));
            for (const sid of listSessionIdsUnderOmcRoot(omcRoot)) {
                const candidatePath = join(stateDir, 'sessions', sid, filename);
                const raw = readJsonRecord(candidatePath);
                if (raw && getStateSessionOwner(raw) === sessionId) {
                    paths.add(candidatePath);
                }
            }
        }
        else {
            for (const sid of listSessionIdsUnderOmcRoot(omcRoot)) {
                paths.add(join(stateDir, 'sessions', sid, filename));
            }
        }
        paths.add(join(stateDir, filename));
        paths.add(join(omcRoot, filename));
    }
    return [...paths];
}
function isConvergedCandidateActiveForSession(mode, root, statePath, sessionId) {
    const raw = readJsonRecord(statePath);
    if (!raw || raw.active !== true) {
        return false;
    }
    if (!isStateCandidateForProject(mode, statePath, raw, root)) {
        return false;
    }
    if (!sessionId) {
        return true;
    }
    return canClearStateForSession(raw, sessionId);
}
function emergencyRecoveryOptionsForProject(mode, path, root) {
    if (mode !== 'autopilot' || !isSharedHomeAutopilotCandidate(path, root))
        return undefined;
    return { authorizeState: (state) => isStateCandidateForProject(mode, path, state, root) };
}
function clearDiscoveredStateCandidate(candidate, predicate, recoveryOptions, teamState = false) {
    const sessionPathMatch = candidate.path.replaceAll('\\', '/').match(/\/state\/sessions\/([^/]+)\/[^/]+$/);
    const pathSessionId = sessionPathMatch?.[1];
    const ownerSessionId = candidate.completedSessionId ?? candidate.ownerSessionId;
    const ownerRecovery = ownerSessionId && ownerSessionId !== pathSessionId
        ? { authorizeState: (state) => getStateSessionOwner(state) === ownerSessionId }
        : undefined;
    const effectiveRecovery = ownerRecovery && recoveryOptions
        ? { authorizeState: (state) => ownerRecovery.authorizeState(state) && recoveryOptions.authorizeState(state) }
        : ownerRecovery ?? recoveryOptions;
    const clear = () => clearStateFileLockedIf(candidate.path, (current) => predicate(current) && JSON.stringify(current) === candidate.snapshot, effectiveRecovery);
    if (!teamState)
        return clear();
    try {
        return withProcessIdentityFileLockSync(teamStateLockPath(candidate.path), clear);
    }
    catch {
        return 'failed';
    }
}
function isStateCandidateForMode(mode, candidate) {
    // mode-state-io intentionally keeps its historical permissive JSON cast.
    // Team state has a stricter publication contract: arrays and null are
    // corrupt bytes, never deletion candidates.
    return mode !== 'team' || isJsonRecord(candidate.state);
}
function clearAutopilotMarkerCandidate(candidate, root) {
    // A marker-bearing record may be malformed, but a clear is an exact deletion
    // capability over the discovered bytes after ownership/project filtering.
    // It must never become a pause, resume, or replacement write.
    const predicate = (current) => isStateCandidateForProject('autopilot', candidate.path, current, root) &&
        JSON.stringify(current) === candidate.snapshot;
    const sessionPathMatch = candidate.path.replaceAll('\\', '/').match(/\/state\/sessions\/([^/]+)\/[^/]+$/);
    const pathSessionId = sessionPathMatch?.[1];
    const ownerSessionId = candidate.completedSessionId ?? candidate.ownerSessionId;
    const projectRecovery = emergencyRecoveryOptionsForProject('autopilot', candidate.path, root);
    const recoveryOptions = ownerSessionId && ownerSessionId !== pathSessionId
        ? { authorizeState: (state) => isStateCandidateForProject('autopilot', candidate.path, state, root) && getStateSessionOwner(state) === ownerSessionId }
        : projectRecovery;
    if (!namedWorkflowRuntimeSupported()) {
        return emergencyMutateStateFileIf(candidate.path, predicate, null, recoveryOptions);
    }
    return clearStateFileLockedIf(candidate.path, predicate, recoveryOptions) === 'cleared';
}
function discoverStatePaths(paths, mode) {
    const discovered = [];
    for (const path of paths) {
        const state = readJsonRecord(path);
        if (!state || (mode === 'team' && !isJsonRecord(state)))
            continue;
        discovered.push({
            path,
            state,
            snapshot: JSON.stringify(state),
            ownerSessionId: getStateSessionOwner(state),
            workflowRunId: typeof state.workflowRunId === 'string' ? state.workflowRunId : undefined,
        });
    }
    return discovered;
}
function teamSessionIdForCandidate(candidate, fallbackSessionId) {
    const pathSessionId = candidate.path.replaceAll('\\', '/').match(/\/state\/sessions\/([^/]+)\/[^/]+$/)?.[1];
    if (candidate.completedSessionId || candidate.completionEvidencePath) {
        return candidate.completedSessionId ?? candidate.ownerSessionId ?? pathSessionId ?? fallbackSessionId;
    }
    return fallbackSessionId ?? pathSessionId ?? candidate.ownerSessionId;
}
function clearStateCandidates(mode, discovered, predicate, recovery, teamCleanup) {
    let cleared = 0;
    let hadFailure = false;
    for (const candidate of discovered) {
        if (!isStateCandidateForMode(mode, candidate))
            continue;
        const result = clearDiscoveredStateCandidate(candidate, (current) => predicate(candidate, current), recovery?.(candidate), mode === 'team');
        if (result === 'cleared') {
            if (mode === 'team' && teamCleanup) {
                const ownerSessionId = teamSessionIdForCandidate(candidate, teamCleanup.requesterSessionId);
                if (ownerSessionId)
                    teamCleanup.clearedSessions.add(ownerSessionId);
            }
            cleared++;
        }
        else {
            if (result === 'failed')
                hadFailure = true;
            recordTeamClearFailure(mode, candidate, result, teamCleanup);
        }
    }
    return { cleared, hadFailure };
}
function clearConvergedStateCandidates(mode, root, sessionId, discovered = discoverStatePaths(getConvergedStateCandidates(mode, root, sessionId), mode), teamCleanup) {
    return clearStateCandidates(mode, discovered, (candidate, current) => isStateCandidateForProject(mode, candidate.path, current, root) &&
        (!sessionId || canClearStateForSession(current, sessionId)), undefined, teamCleanup);
}
function hasActiveConvergedState(mode, root, sessionId) {
    return getConvergedStateCandidates(mode, root, sessionId)
        .some((statePath) => isConvergedCandidateActiveForSession(mode, root, statePath, sessionId));
}
function recordTeamClearFailure(mode, candidate, result, teamCleanup) {
    if (mode !== 'team' || !teamCleanup || result === 'cleared' || !existsSync(candidate.path))
        return;
    // A surviving Team state must prevent broad cleanup of shared artifacts.
    // Native team runtime records are never owned by this state tool.
    teamCleanup.blocked = true;
}
function blockForeignTeamPrimary(root, requesterSessionId, teamCleanup) {
    // Candidate discovery intentionally omits a foreign canonical primary;
    // observe it separately so shared artifact cleanup remains conservative.
    if (!requesterSessionId)
        return;
    const statePath = getSessionStatePath('team', root, requesterSessionId);
    const state = readJsonRecordStrict(statePath);
    if (!state)
        return;
    const ownerSessionId = getStateSessionOwner(state);
    if (ownerSessionId && ownerSessionId !== requesterSessionId) {
        teamCleanup.blocked = true;
    }
}
function formatStateClearCleanupNote(legacyCleared, completedCleared, sessionCleared, localCleared, convergedCleared, runtimeCleared, ownerSessionId) {
    const parts = [
        legacyCleared > 0 ? 'ghost legacy file also removed' : '',
        completedCleared > 0 ? `removed ${completedCleared} completed-session orphan file${completedCleared === 1 ? '' : 's'}` : '',
        sessionCleared > 0 ? `removed ${sessionCleared} recovered session file${sessionCleared === 1 ? '' : 's'}` : '',
        localCleared > 0 ? `removed ${localCleared} workingDirectory-local state file${localCleared === 1 ? '' : 's'}` : '',
        convergedCleared > 0 ? `removed ${convergedCleared} converged state file${convergedCleared === 1 ? '' : 's'}` : '',
        runtimeCleared > 0 ? `removed ${runtimeCleared} runtime artifact${runtimeCleared === 1 ? '' : 's'}` : '',
        ownerSessionId ? `cleared owning session: ${ownerSessionId}` : '',
    ].filter(Boolean);
    return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}
/**
 * Get the state file path for any mode (including swarm and ralplan).
 *
 * - For registry modes (8 modes): uses getStateFilePath from mode-registry
 * - For ralplan (not in registry): uses resolveSessionStatePaths from worktree-paths
 *
 * This handles swarm's SQLite (.db) file transparently.
 */
function getSessionStatePath(mode, root, sessionId) {
    return mode === 'team'
        ? resolveSessionStatePaths('team', sessionId, root).sessionScoped
        : MODE_CONFIGS[mode]
            ? getStateFilePath(root, mode, sessionId)
            : resolveSessionStatePaths(mode, sessionId, root).sessionScoped;
}
function clearModePrimaryWithTeamLock(mode, statePath, clear, captured = true) {
    if (mode !== 'team')
        return clear();
    try {
        return withProcessIdentityFileLockSync(teamStateLockPath(statePath), () => captured ? clear() : !existsSync(statePath));
    }
    catch {
        // A busy Team primary is reported as a partial clear; other captured
        // session candidates may still be cleaned safely.
        return false;
    }
}
function getStatePath(mode, root) {
    if (mode === 'team')
        return resolveSessionStatePaths('team', undefined, root).legacy;
    if (MODE_CONFIGS[mode]) {
        return getStateFilePath(root, mode);
    }
    // Fallback for modes not in registry (e.g., ralplan)
    return resolveSessionStatePaths(mode, undefined, root).legacy;
}
function getLegacyStateFileCandidates(mode, root) {
    const normalizedName = mode.endsWith('-state') ? mode : `${mode}-state`;
    const candidates = [
        getStatePath(mode, root),
        join(getOmcRoot(root), `${normalizedName}.json`),
    ];
    if (mode === 'autopilot' && probeGitTopLevel(root).status === 'ok')
        candidates.push(join(homedir(), '.omc', 'state', 'autopilot-state.json'));
    return [...new Set(candidates)];
}
function isPathWithin(ancestor, descendant) {
    const fromAncestor = relative(ancestor, descendant);
    return fromAncestor === '' || (!fromAncestor.startsWith(`..${sep}`) && fromAncestor !== '..' && !isAbsolute(fromAncestor));
}
function isSharedHomeAutopilotCandidate(path, root) {
    const sharedHomeStateRoot = resolve(homedir(), '.omc', 'state');
    const candidatePath = resolve(path);
    const canonicalStateRoot = resolve(getOmcRoot(root), 'state');
    return !isPathWithin(canonicalStateRoot, candidatePath) && isPathWithin(sharedHomeStateRoot, candidatePath);
}
/** Converged ralph and ultrawork files under ~/.omc are shared by every git repository. */
function isSharedHomeConvergedCandidate(path, root) {
    const candidatePath = resolve(path);
    return !isPathWithin(resolve(getOmcRoot(root)), candidatePath) && isPathWithin(resolve(homedir(), '.omc'), candidatePath);
}
function isStateCandidateForProject(mode, path, state, root) {
    const sharedHome = mode === 'autopilot'
        ? isSharedHomeAutopilotCandidate(path, root)
        : CONVERGED_STATE_PATH_MODES.has(mode) && isSharedHomeConvergedCandidate(path, root);
    if (!sharedHome)
        return true;
    return typeof state.project_path === 'string' && resolve(state.project_path) === resolve(root);
}
function isAutopilotRecoveryCandidateForProject(path, root) {
    if (!isSharedHomeAutopilotCandidate(path, root))
        return true;
    const primary = readJsonRecord(path);
    if (primary)
        return isStateCandidateForProject('autopilot', path, primary, root);
    const artifactPrefix = `${basename(path)}.emergency-quarantine.`;
    let artifacts;
    try {
        artifacts = readdirSync(dirname(path)).filter((name) => name.startsWith(artifactPrefix) && (name.endsWith('.payload') || /^[0-9a-f-]{36}$/i.test(name.slice(artifactPrefix.length))));
    }
    catch {
        return false;
    }
    if (artifacts.length === 0)
        return false;
    return artifacts.every((name) => {
        const state = readJsonRecord(join(dirname(path), name));
        return state !== null && isStateCandidateForProject('autopilot', path, state, root);
    });
}
function getWorkingDirectoryLocalOmcRoot(root) {
    return join(root, OmcPaths.ROOT);
}
function shouldCheckWorkingDirectoryLocalState(root) {
    // Non-git state uses a canonical user/central root. Do not probe or mutate
    // `{workingDirectory}/.omc` implicitly; legacy recovery requires an explicit
    // migration path so unrelated directories cannot be swept together.
    if (probeGitTopLevel(root).status !== 'ok')
        return false;
    return getWorkingDirectoryLocalOmcRoot(root) !== getOmcRoot(root);
}
function getWorkingDirectoryLocalSessionStatePath(mode, root, sessionId) {
    const normalizedName = mode.endsWith('-state') ? mode : `${mode}-state`;
    return join(getWorkingDirectoryLocalOmcRoot(root), 'state', 'sessions', sessionId, `${normalizedName}.json`);
}
function getWorkingDirectoryLocalLegacyStateFileCandidates(mode, root) {
    const normalizedName = mode.endsWith('-state') ? mode : `${mode}-state`;
    return [
        join(getWorkingDirectoryLocalOmcRoot(root), 'state', `${normalizedName}.json`),
        join(getWorkingDirectoryLocalOmcRoot(root), `${normalizedName}.json`),
    ];
}
function getWorkingDirectoryLocalStateClearCandidates(mode, root, sessionId) {
    if (!shouldCheckWorkingDirectoryLocalState(root)) {
        return [];
    }
    const paths = new Set();
    if (sessionId) {
        paths.add(getWorkingDirectoryLocalSessionStatePath(mode, root, sessionId));
    }
    for (const legacyPath of getWorkingDirectoryLocalLegacyStateFileCandidates(mode, root)) {
        paths.add(legacyPath);
    }
    return [...paths];
}
function clearWorkingDirectoryLocalStateCandidates(mode, root, sessionId, discovered = discoverStatePaths(getWorkingDirectoryLocalStateClearCandidates(mode, root, sessionId), mode), teamCleanup) {
    const localLegacyPaths = new Set(getWorkingDirectoryLocalLegacyStateFileCandidates(mode, root));
    return clearStateCandidates(mode, discovered, (candidate, current) => !sessionId || !localLegacyPaths.has(candidate.path) || canClearStateForSession(current, sessionId), undefined, teamCleanup);
}
function clearLegacyStateCandidates(mode, root, sessionId, discovered = discoverStatePaths(getLegacyStateFileCandidates(mode, root), mode), teamCleanup) {
    return clearStateCandidates(mode, discovered, (candidate, current) => isStateCandidateForProject(mode, candidate.path, current, root) &&
        (!sessionId || canClearStateForSession(current, sessionId)), (candidate) => emergencyRecoveryOptionsForProject(mode, candidate.path, root), teamCleanup);
}
function clearSessionOwnedStateCandidates(mode, root, sessionId, discovered = findSessionOwnedStateCandidates(mode, sessionId, root), teamCleanup) {
    return clearStateCandidates(mode, discovered, (candidate, current) => isStateCandidateForProject(mode, candidate.path, current, root) &&
        canClearStateForSession(current, sessionId), (candidate) => emergencyRecoveryOptionsForProject(mode, candidate.path, root), teamCleanup);
}
// Compares project roots by their git root, else by their real location: a project_path inside a repository names that
// repository, and a symlinked project_path names the directory it points at.
function canonicalProjectRoot(path) {
    const real = realpathOrSelf(resolve(path));
    const probe = probeGitTopLevel(real);
    return probe.status === 'ok' ? realpathOrSelf(probe.root) : real;
}
function realpathOrSelf(path) {
    try {
        return realpathSync(path);
    }
    catch {
        return path;
    }
}
// A ralph state of this session can live under another project root: the converged copy under ~/.omc names that root in
// project_path. isStateCandidateForProject hides such a copy from this root, so the roots are read from the same-session
// copies before that filter applies.
function collectRalphSessionProjectRoots(sessionCopies, root) {
    const current = canonicalProjectRoot(root);
    const roots = new Set();
    for (const copy of sessionCopies) {
        const projectPath = copy.state.project_path;
        if (typeof projectPath !== 'string' || projectPath.trim().length === 0)
            continue;
        const projectRoot = canonicalProjectRoot(projectPath);
        if (projectRoot === current)
            continue;
        if (probeGitTopLevel(projectRoot).status !== 'ok')
            continue;
        roots.add(projectRoot);
    }
    return [...roots];
}
// Clears this session's ralph copies under each foreign project root. A copy is removed only while it is still the snapshot
// that was read and still owned by this session, so another session's state is never touched.
function clearRalphSessionStateInProjectRoots(projectRoots, sessionId) {
    let cleared = 0;
    let hadFailure = false;
    for (const projectRoot of projectRoots) {
        const copies = discoverStatePaths(getConvergedStateCandidates('ralph', projectRoot, sessionId), 'ralph')
            .filter((copy) => getStateSessionOwner(copy.state) === sessionId &&
            typeof copy.state.project_path === 'string' && canonicalProjectRoot(copy.state.project_path) === projectRoot);
        if (copies.length === 0)
            continue;
        const signalSource = copies.find((copy) => copy.path === getSessionStatePath('ralph', projectRoot, sessionId)) ?? copies[0];
        try {
            writeSessionCancelSignal(projectRoot, sessionId, 'ralph', signalSource);
        }
        catch { /* clearing still proceeds */ }
        for (const copy of copies) {
            const outcome = clearStateFileLockedIf(copy.path, (current) => JSON.stringify(current) === copy.snapshot && getStateSessionOwner(current) === sessionId);
            if (outcome === 'cleared')
                cleared += 1;
            else if (existsSync(copy.path))
                hadFailure = true;
        }
    }
    return { cleared, hadFailure };
}
// The proof that a foreign ralph clear is meant: this session's own ralph state in the start directory, for that directory's project.
// A session id named by the caller is not proof on its own.
function trustedRalphStateOwnsSession(sessionId, trustedRoot) {
    const trustedProjectRoot = canonicalProjectRoot(trustedRoot);
    return discoverStatePaths(getConvergedStateCandidates('ralph', trustedRoot, sessionId), 'ralph')
        .some((copy) => getStateSessionOwner(copy.state) === sessionId &&
        typeof copy.state.project_path === 'string' && canonicalProjectRoot(copy.state.project_path) === trustedProjectRoot);
}
// Resolves the root of a state_clear. A ralph clear named at another repository continues in the start directory only when
// trustedRalphStateOwnsSession holds; then this session's copies under that repository are cleared first. Any other case rethrows
// the original refusal.
function resolveStateClearRoot(mode, workingDirectory, sessionId) {
    try {
        return resolveStateWorkingDirectory(workingDirectory);
    }
    catch (error) {
        if (!(error instanceof ForeignWorkingDirectoryError) || mode !== 'ralph' || !sessionId)
            throw error;
        try {
            validateSessionId(sessionId);
        }
        catch {
            throw error;
        }
        let trustedRoot;
        try {
            trustedRoot = resolveStateWorkingDirectory();
        }
        catch {
            throw error;
        }
        if (!trustedRalphStateOwnsSession(sessionId, trustedRoot))
            throw error;
        const foreignRoot = getCanonicalWorkingDirectoryRoots(error).providedRoot;
        const cleanup = clearRalphSessionStateInProjectRoots([foreignRoot], sessionId);
        if (cleanup.hadFailure || cleanup.cleared === 0) {
            throw new Error(`ralph state of session ${sessionId} under '${workingDirectory}' could not be cleared; state under the start directory was left unchanged`);
        }
        return trustedRoot;
    }
}
function clearCompletedSessionStateCandidates(mode, root, requesterSessionId, discovered = findCompletedSessionStateCandidates(mode, root, requesterSessionId), teamCleanup) {
    return clearStateCandidates(mode, discovered, (candidate, current) => current.active === true &&
        candidate.ownerSessionId === candidate.completedSessionId &&
        getStateSessionOwner(current) === candidate.completedSessionId &&
        Boolean(candidate.completionEvidencePath && existsSync(candidate.completionEvidencePath)), (candidate) => emergencyRecoveryOptionsForProject(mode, candidate.path, root), teamCleanup);
}
function getStateClearCheckedPaths(mode, root, sessionId) {
    const paths = new Set();
    if (sessionId) {
        paths.add(getSessionStatePath(mode, root, sessionId));
        if (CONVERGED_STATE_PATH_MODES.has(mode)) {
            for (const omcRoot of getConvergedOmcRoots(root)) {
                paths.add(join(omcRoot, 'state', 'sessions', sessionId, getStateFileName(mode)));
            }
        }
        if (shouldCheckWorkingDirectoryLocalState(root)) {
            paths.add(getWorkingDirectoryLocalSessionStatePath(mode, root, sessionId));
        }
        return [...paths];
    }
    paths.add(getStatePath(mode, root));
    for (const legacyPath of getLegacyStateFileCandidates(mode, root)) {
        paths.add(legacyPath);
    }
    for (const localPath of getWorkingDirectoryLocalStateClearCandidates(mode, root)) {
        paths.add(localPath);
    }
    for (const sid of listSessionIds(root)) {
        paths.add(getSessionStatePath(mode, root, sid));
    }
    return [...paths];
}
function formatStateClearNoopMessage(mode, root, sessionId) {
    const scope = sessionId ? ` in session: ${sessionId}` : '';
    const checkedPaths = getStateClearCheckedPaths(mode, root, sessionId);
    const displayedPaths = checkedPaths.slice(0, MAX_REPORTED_STATE_CLEAR_PATHS);
    const omittedPathCount = checkedPaths.length - displayedPaths.length;
    const checked = checkedPaths.length > 0
        ? `\n- Checked paths:\n${displayedPaths.map((statePath) => `  - ${statePath}`).join('\n')}${omittedPathCount > 0 ? `\n  - ... and ${omittedPathCount} more checked paths` : ''}`
        : '';
    return `No state found to clear for mode: ${mode}${scope}${checked}`;
}
function getModeRuntimeArtifactPaths(mode, root, sessionIds, includeLegacy = true) {
    const stateRoot = join(getOmcRoot(root), 'state');
    const names = [`${mode}-stop-breaker.json`, `${mode}-last-steer-at`, `${mode}-continue-steer.lock`];
    const dirs = new Set([
        ...(includeLegacy ? [stateRoot] : []),
        ...[...(sessionIds ?? listSessionIds(root))].map((sid) => join(stateRoot, 'sessions', sid)),
    ]);
    return [...dirs].flatMap((dir) => names.map((name) => join(dir, name)));
}
function captureTeamRuntimeArtifacts(root) {
    const captured = new Map();
    for (const path of getModeRuntimeArtifactPaths('team', root))
        try {
            const stat = lstatSync(path);
            if (stat.isFile())
                captured.set(path, { bytes: readFileSync(path), identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` });
        }
        catch {
            // Missing or unreadable artifacts are not cleanup targets.
        }
    return captured;
}
function clearRuntimeArtifactPaths(paths, captured) {
    let cleared = 0, hadFailure = false;
    for (const artifactPath of paths) {
        const expected = captured?.get(artifactPath);
        if (!existsSync(artifactPath) || (captured && !expected))
            continue;
        if (expected) {
            try {
                const stat = lstatSync(artifactPath);
                if (!stat.isFile() ||
                    `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` !== expected.identity ||
                    !readFileSync(artifactPath).equals(expected.bytes))
                    continue;
            }
            catch {
                continue;
            }
        }
        try {
            unlinkSync(artifactPath);
            cleared++;
        }
        catch {
            hadFailure = true;
        }
    }
    return { cleared, hadFailure };
}
function clearModeRuntimeArtifacts(mode, root, sessionId) {
    return clearRuntimeArtifactPaths(getModeRuntimeArtifactPaths(mode, root, sessionId ? [sessionId] : undefined));
}
function clearTeamRuntimeArtifacts(root, sessionIds, captured, includeLegacy = false) {
    // These are session marker artifacts (stop breakers/steer locks), not the
    // native Team state tree or provider cleanup evidence.
    return clearRuntimeArtifactPaths(getModeRuntimeArtifactPaths('team', root, sessionIds, includeLegacy), captured);
}
function writeSessionCancelSignal(root, sessionId, mode, candidate) {
    ensureSessionStateDir(sessionId, root);
    const now = Date.now();
    const cancelSignalPath = resolveSessionStatePaths('cancel-signal', sessionId, root).sessionScoped;
    const payload = {
        active: true,
        requested_at: new Date(now).toISOString(),
        expires_at: new Date(now + CANCEL_SIGNAL_TTL_MS).toISOString(),
        mode,
        source: 'state_clear',
        ...(candidate?.workflowRunId ? { target_workflow_run_id: candidate.workflowRunId } : {}),
        ...(candidate ? { target_state_sha256: createHash('sha256').update(candidate.snapshot).digest('hex') } : {}),
    };
    if (!writeStateFileLocked(cancelSignalPath, payload)) {
        throw new Error(`${getStateMutationLockFailureMessage()} for cancel signal: ${cancelSignalPath}`);
    }
}
function isSessionModeActive(mode, root, sessionId) {
    if (MODE_CONFIGS[mode]) {
        return isModeActive(mode, root, sessionId);
    }
    const statePath = resolveSessionStatePaths(mode, sessionId, root).sessionScoped;
    if (!existsSync(statePath)) {
        return false;
    }
    try {
        const state = JSON.parse(readFileSync(statePath, 'utf-8'));
        return state.active === true;
    }
    catch {
        return false;
    }
}
function findSingleOwningSessionForMode(mode, root, requesterSessionId) {
    const owningSessions = listSessionIds(root).filter((sid) => (sid !== requesterSessionId && isSessionModeActive(mode, root, sid)));
    return owningSessions.length === 1 ? owningSessions[0] : undefined;
}
function canonicalWorkflowJson(value) {
    if (Array.isArray(value))
        return `[${value.map(canonicalWorkflowJson).join(',')}]`;
    if (value && typeof value === 'object') {
        const record = value;
        return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalWorkflowJson(record[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}
function isValidPublicWorkflowDescriptor(descriptor) {
    const stages = descriptor.stages;
    if (descriptor.descriptorVersion !== 1 || descriptor.profileVersion !== 1 || typeof descriptor.workflowName !== 'string' || !Array.isArray(stages) || !stages.every(stage => typeof stage === 'string') || typeof descriptor.profileHash !== 'string')
        return false;
    const allowed = new Set(['ralplan,execution', 'ralplan,execution,ralph', 'ralplan,execution,qa', 'ralplan,execution,ralph,qa']);
    if (!allowed.has(stages.join(',')))
        return false;
    const canonical = canonicalWorkflowJson({ descriptorVersion: 1, workflowName: descriptor.workflowName, profileVersion: 1, stages });
    return createHash('sha256').update(canonical).digest('hex') === descriptor.profileHash;
}
export function redactAutopilotPublicState(state) {
    if (!state || typeof state !== 'object') {
        return state;
    }
    const record = state;
    if (!hasNamedWorkflowMarker(record)) {
        return state;
    }
    const workflow = record.workflow;
    if (!hasValidatedNamedWorkflowTuple(record) || !workflow || typeof workflow !== 'object') {
        return { name: 'invalid', version: 1, shortHash: 'invalid', stages: [], currentStage: null, status: 'workflow_descriptor_integrity_failed', progress: '0/0' };
    }
    const descriptor = workflow;
    if (!isValidPublicWorkflowDescriptor(descriptor)) {
        return { name: 'invalid', version: 1, shortHash: 'invalid', stages: [], currentStage: null, status: 'workflow_descriptor_integrity_failed', progress: '0/0' };
    }
    const stages = Array.isArray(descriptor.stages) && descriptor.stages.every((stage) => typeof stage === 'string')
        ? descriptor.stages
        : [];
    const pipelineTracking = record.pipelineTracking && typeof record.pipelineTracking === 'object'
        ? record.pipelineTracking
        : undefined;
    const currentStageIndex = typeof pipelineTracking?.currentStageIndex === 'number'
        ? pipelineTracking.currentStageIndex
        : -1;
    const pipelineStages = Array.isArray(pipelineTracking?.stages) ? pipelineTracking.stages : [];
    const terminal = record.active === false && record.phase === 'complete' && currentStageIndex === stages.length;
    const currentPipelineStage = terminal ? undefined : pipelineStages[currentStageIndex];
    const currentStage = currentPipelineStage && typeof currentPipelineStage === 'object'
        && typeof currentPipelineStage.id === 'string'
        ? currentPipelineStage.id
        : null;
    const currentStageStatus = currentPipelineStage && typeof currentPipelineStage === 'object'
        && typeof currentPipelineStage.status === 'string'
        ? currentPipelineStage.status
        : null;
    const safeState = {
        name: typeof descriptor.workflowName === 'string' ? descriptor.workflowName.slice(0, 32) : 'invalid',
        workflowRunId: record.workflowRunId,
        version: typeof descriptor.profileVersion === 'number' ? descriptor.profileVersion : 1,
        shortHash: typeof descriptor.profileHash === 'string' ? descriptor.profileHash.slice(0, 12) : 'invalid',
        stages,
        currentStage,
        status: terminal ? 'complete' : currentStageStatus,
        progress: currentStageIndex >= 0 ? `${Math.min(currentStageIndex + 1, stages.length)}/${stages.length}` : `0/${stages.length}`,
    };
    return safeState;
}
function publicStateForMode(mode, state) {
    if (mode === 'autopilot') {
        return redactAutopilotPublicState(state);
    }
    return state;
}
// ============================================================================
// state_read - Read state for a mode
// ============================================================================
export const stateReadTool = {
    name: 'state_read',
    description: 'Read the current state for a specific mode (ralph, ultrawork, autopilot, etc.). Returns the JSON state data or indicates if no state exists.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
        mode: z.enum(STATE_TOOL_MODES).describe('The mode to read state for'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
        session_id: z.string().optional().describe('Session ID for session-scoped state isolation. When provided, the tool operates only within that session. When omitted, the tool aggregates legacy state plus all session-scoped state (may include other sessions).'),
    },
    // The aggregate branch resolves a state path per session twice (existence check, then the read).
    // The scope memoizes git probes and project ids for this call only.
    handler: (args) => withWorktreePathRenderScope(async () => {
        const { mode, workingDirectory, session_id } = args;
        try {
            const root = resolveStateWorkingDirectory(workingDirectory);
            const sessionId = session_id;
            // If session_id provided, read from session-scoped path
            if (sessionId) {
                validateSessionId(sessionId);
                const statePath = getSessionStatePath(mode, root, sessionId);
                if (!existsSync(statePath)) {
                    const completedSessionPaths = findCompletedSessionStateFiles(mode, root, sessionId);
                    if (completedSessionPaths.length > 0) {
                        const orphanList = completedSessionPaths
                            .map((orphanPath) => {
                            const sessionMarker = `${join('state', 'sessions')}/`;
                            const markerIndex = orphanPath.indexOf(sessionMarker);
                            if (markerIndex === -1)
                                return `- ${orphanPath}`;
                            const rest = orphanPath.slice(markerIndex + sessionMarker.length);
                            const orphanSessionId = rest.split(/[\\/]/)[0] || 'unknown';
                            return `- session: ${orphanSessionId}\n  path: ${orphanPath}`;
                        })
                            .join('\n');
                        return {
                            content: [{
                                    type: 'text',
                                    text: `No state found for mode: ${mode} in session: ${sessionId}\nExpected path: ${statePath}\n\nDiscovered ${completedSessionPaths.length} completed-session orphan state file${completedSessionPaths.length === 1 ? '' : 's'} for this mode:\n${orphanList}\n\nRun state_clear(mode="${mode}", session_id="${sessionId}") to clear the current session plus these completed-session orphan files.`
                                }]
                        };
                    }
                    return {
                        content: [{
                                type: 'text',
                                text: `No state found for mode: ${mode} in session: ${sessionId}\nExpected path: ${statePath}`
                            }]
                    };
                }
                const content = readFileSync(statePath, 'utf-8');
                let state;
                try {
                    state = JSON.parse(content);
                }
                catch (error) {
                    if (mode === 'team')
                        throw new Error('team state is corrupt; existing bytes preserved');
                    throw error;
                }
                if (mode === 'team' && !isJsonRecord(state)) {
                    throw new Error('team state is corrupt; expected a JSON object; existing bytes preserved');
                }
                const ownerSessionId = getStateSessionOwner(isJsonRecord(state) ? state : null);
                if (ownerSessionId && ownerSessionId !== sessionId) {
                    return {
                        content: [{
                                type: 'text',
                                text: `No state found for mode: ${mode} in session: ${sessionId}\nExpected path: ${statePath}`
                            }]
                    };
                }
                return {
                    content: [{
                            type: 'text',
                            text: `## State for ${mode} (session: ${sessionId})\n\nPath: ${statePath}\n\n\`\`\`json\n${JSON.stringify(publicStateForMode(mode, state), null, 2)}\n\`\`\``
                        }]
                };
            }
            // No session_id: scan all sessions and legacy path
            const statePath = getStatePath(mode, root);
            const legacyExists = existsSync(statePath);
            const sessionIds = listSessionIds(root);
            const activeSessions = [];
            for (const sid of sessionIds) {
                const sessionStatePath = getSessionStatePath(mode, root, sid);
                if (existsSync(sessionStatePath)) {
                    activeSessions.push(sid);
                }
            }
            if (!legacyExists && activeSessions.length === 0) {
                return {
                    content: [{
                            type: 'text',
                            text: `No state found for mode: ${mode}\nExpected legacy path: ${statePath}\nNo active sessions found.\n\nNote: Reading from legacy/aggregate path (no session_id). This may include state from other sessions.`
                        }]
                };
            }
            let output = `## State for ${mode}\n\nNote: Reading from legacy/aggregate path (no session_id). This may include state from other sessions.\n\n`;
            let teamReadError = false;
            // Show legacy state if exists
            if (legacyExists) {
                try {
                    const content = readFileSync(statePath, 'utf-8');
                    const state = JSON.parse(content);
                    if (mode === 'team' && !isJsonRecord(state)) {
                        throw new Error('team state is corrupt; expected a JSON object');
                    }
                    output += `### Legacy Path (shared)\nPath: ${statePath}\n\n\`\`\`json\n${JSON.stringify(publicStateForMode(mode, state), null, 2)}\n\`\`\`\n\n`;
                }
                catch (error) {
                    if (mode === 'team')
                        teamReadError = true;
                    output += `### Legacy Path (shared)\nPath: ${statePath}\n*Error reading state file${mode === 'team' ? `: ${error instanceof Error ? error.message : String(error)}` : ''}*\n\n`;
                }
            }
            // Show active sessions
            if (activeSessions.length > 0) {
                output += `### Active Sessions (${activeSessions.length})\n\n`;
                for (const sid of activeSessions) {
                    const sessionStatePath = getSessionStatePath(mode, root, sid);
                    try {
                        const content = readFileSync(sessionStatePath, 'utf-8');
                        const state = JSON.parse(content);
                        if (mode === 'team' && !isJsonRecord(state)) {
                            throw new Error('team state is corrupt; expected a JSON object');
                        }
                        output += `**Session: ${sid}**\nPath: ${sessionStatePath}\n\n\`\`\`json\n${JSON.stringify(publicStateForMode(mode, state), null, 2)}\n\`\`\`\n\n`;
                    }
                    catch (error) {
                        if (mode === 'team')
                            teamReadError = true;
                        output += `**Session: ${sid}**\nPath: ${sessionStatePath}\n*Error reading state file${mode === 'team' ? `: ${error instanceof Error ? error.message : String(error)}` : ''}*\n\n`;
                    }
                }
            }
            return {
                content: [{
                        type: 'text',
                        text: output
                    }],
                ...(teamReadError ? { isError: true } : {}),
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error reading state for ${mode}: ${error instanceof Error ? error.message : String(error)}`
                    }],
                isError: true
            };
        }
    }),
};
// ============================================================================
// state_write - Write state for a mode
// ============================================================================
// A spec is a few kilobytes, and the deep-interview skill writes specs only under <project>/.omc/specs/.
const SPEC_APPROVAL_MAX_BYTES = 1024 * 1024;
/**
 * The fields of a spec approval. The hash is computed here from the file as it is now: a hash the model copies from a shell
 * is never trusted. The file must be a regular file of at most 1 MB under <project>/.omc/specs/, so a device, a FIFO, a
 * huge file or a file elsewhere is refused before anything is read. A path that does not qualify is refused at approval time,
 * not at every later execution skill.
 */
function specApprovalFields(path, root) {
    if (typeof path !== 'string' || !isAbsolute(path)) {
        throw new Error('spec-approval needs approved_spec_path: the absolute path of the spec file.');
    }
    const specsDir = join(OmcPaths.ROOT, 'specs');
    let content;
    try {
        const realPath = realpathSync(path);
        const relativeToSpecs = relative(realpathSync(join(root, specsDir)), realPath);
        if (relativeToSpecs === '' || relativeToSpecs === '..' || relativeToSpecs.startsWith(`..${sep}`) || isAbsolute(relativeToSpecs)) {
            throw new Error('outside the specs directory');
        }
        const stats = statSync(realPath);
        if (!stats.isFile() || stats.size > SPEC_APPROVAL_MAX_BYTES)
            throw new Error('not a regular file of at most 1 MB');
        content = readFileSync(realPath);
    }
    catch {
        throw new Error(`spec-approval: ${path} is not a spec file: it must be a regular file of at most 1 MB under ${specsDir}.`);
    }
    return { approved_spec_path: path, approved_spec_sha256: createHash('sha256').update(content).digest('hex') };
}
// Whether an active ralph write starts a new run, which then starts from zero. Any other ralph write is an update of the active run.
// Only an explicit `active: true` starts one, with a start marker: a prompt or task_description other than the run's (a field the write does
// not name counts as other at iteration 1 without session_id; an anonymous start does not take an old run's owner), or iteration 1 after a later
// iteration. With session_id a start also needs iteration 1, so the owner refining the task at a later iteration keeps the run and its fields.
function startsNewRalphRun(current, next, hasSessionId) {
    if (next.active !== true)
        return false;
    const differs = (key) => next[key] !== undefined
        ? next[key] !== current[key]
        : !hasSessionId && next.iteration === 1 && current[key] !== undefined;
    const otherRun = differs('prompt') || differs('task_description');
    const restarted = next.iteration === 1 && typeof current.iteration === 'number' && current.iteration > 1;
    if (hasSessionId)
        return next.iteration === 1 && (otherRun || restarted);
    return otherRun || restarted;
}
export const stateWriteTool = {
    name: 'state_write',
    description: 'Write/update state for a specific mode. Creates the state file and directories if they do not exist. Common fields (active, iteration, phase, etc.) can be set directly as parameters. Additional custom fields can be passed via the optional `state` parameter. A write merges into the active run of the same session: fields it does not name are kept. A ralph write continues an active ralph run as an update, whatever the owner, but an active ralph write that starts a new run (another prompt or task_description than that of the active run, or iteration 1 after a later iteration; with session_id only at iteration 1) starts from zero. A finished run, or a state with an owner when the write has no session_id (other than ralph), is replaced, so a new run starts from zero. A write with session_id to state owned by another session is rejected with an error in every mode. An active write records started_at and, with session_id, the owning session; autopilot always merges and records no started_at, and team uses its own write path. A field set to null is cleared to null; to remove the whole state use state_clear. Note: swarm uses SQLite and cannot be written via this tool.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
        mode: z.enum(STATE_WRITE_MODES).describe('The mode to write state for'),
        active: z.boolean().optional().describe('Whether the mode is currently active'),
        iteration: z.number().optional().describe('Current iteration number'),
        max_iterations: z.number().optional().describe('Maximum iterations allowed'),
        current_phase: z.string().max(200).optional().describe('Current execution phase'),
        task_description: z.string().max(2000).optional().describe('Description of the task being executed'),
        plan_path: z.string().max(500).optional().describe('Path to the plan file'),
        started_at: z.string().max(100).optional().describe('ISO timestamp when the mode started'),
        completed_at: z.string().max(100).optional().describe('ISO timestamp when the mode completed'),
        error: z.string().max(2000).optional().describe('Error message if the mode failed'),
        state: z.record(z.string(), z.unknown()).optional().describe('Additional custom state fields (merged with explicit parameters)'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
        session_id: z.string().optional().describe('Session ID for session-scoped state isolation. When provided, the tool operates only within that session. When omitted, the tool aggregates legacy state plus all session-scoped state (may include other sessions).'),
    },
    handler: async (args) => {
        const { mode, active, iteration, max_iterations, current_phase, task_description, plan_path, started_at, completed_at, error, state, workingDirectory, session_id } = args;
        try {
            const root = resolveStateWorkingDirectory(workingDirectory);
            const sessionId = session_id;
            // Validate custom state payload size if provided
            if (state) {
                const validation = validatePayload(state);
                if (!validation.valid) {
                    return {
                        content: [{
                                type: 'text',
                                text: `Error: state payload rejected — ${validation.error}`
                            }],
                        isError: true
                    };
                }
            }
            // Determine state path based on session_id
            let statePath;
            if (sessionId) {
                validateSessionId(sessionId);
                ensureSessionStateDir(sessionId, root);
                statePath = getSessionStatePath(mode, root, sessionId);
            }
            else {
                ensureOmcDir('state', root);
                statePath = getStatePath(mode, root);
            }
            if (mode !== 'team' && sessionId && existsSync(statePath)) {
                const existingState = readJsonRecord(statePath);
                const ownerSessionId = existingState ? getStateSessionOwner(existingState) : undefined;
                if (ownerSessionId && ownerSessionId !== sessionId) {
                    throw new Error(`state is owned by session '${ownerSessionId}' and cannot be modified by session '${sessionId}'`);
                }
            }
            // Build state from explicit params + custom state
            const builtState = {};
            // Add explicit params (only if provided)
            if (active !== undefined)
                builtState.active = active;
            if (iteration !== undefined)
                builtState.iteration = iteration;
            if (max_iterations !== undefined)
                builtState.max_iterations = max_iterations;
            if (current_phase !== undefined)
                builtState.current_phase = current_phase;
            if (task_description !== undefined)
                builtState.task_description = task_description;
            if (plan_path !== undefined)
                builtState.plan_path = plan_path;
            if (started_at !== undefined)
                builtState.started_at = started_at;
            if (completed_at !== undefined)
                builtState.completed_at = completed_at;
            if (error !== undefined)
                builtState.error = error;
            // Ralph's Stop hook reads the owner and start time from the file itself, so ralph state stores both (D066-N1).
            if (sessionId && mode === 'ralph')
                builtState.session_id = sessionId;
            // Merge custom state fields (explicit params take precedence)
            if (state) {
                for (const [key, value] of Object.entries(state)) {
                    if (!(key in builtState)) {
                        builtState[key] = value;
                    }
                }
            }
            // A ralph state records its project, so state_clear from another directory can find it (see clearRalphSessionStateInProjectRoots).
            if (mode === 'ralph' && typeof builtState.project_path !== 'string')
                builtState.project_path = resolve(root);
            if (isRetiredWorkflowMode(mode) && builtState.active === true) {
                throw new Error('ultrawork is retired and cannot be activated via state_write; use state_clear to remove legacy state');
            }
            // The ralplan intent stage is opt-in: without OMC_RALPLAN_INTENT=1 the phase is refused, so the default flow never enters it.
            if (mode === 'ralplan' && builtState.current_phase === 'intent' && process.env.OMC_RALPLAN_INTENT !== '1') {
                throw new Error('the ralplan intent phase is opt-in: set OMC_RALPLAN_INTENT=1 to use the intent stage');
            }
            if (mode === 'spec-approval')
                Object.assign(builtState, specApprovalFields(builtState.approved_spec_path, root));
            const requestedRunId = typeof builtState.workflowRunId === 'string' ? builtState.workflowRunId : undefined;
            const requestedStateDigest = typeof builtState.target_state_sha256 === 'string' ? builtState.target_state_sha256 : undefined;
            const isExactNamedPause = isExactNamedPauseRequest(builtState);
            if (mode === 'autopilot' && (hasNamedWorkflowMarker(builtState) || hasOwnProperty(builtState, 'target_state_sha256')) && !isExactNamedPause) {
                throw new Error('named autopilot workflow markers are runtime-owned; only active:false with an exact workflowRunId and optional state digest may pause a run');
            }
            // Add metadata
            const stateWithMeta = {
                ...builtState,
                _meta: {
                    mode,
                    sessionId: sessionId || null,
                    updatedAt: new Date().toISOString(),
                    updatedBy: 'state_write_tool'
                }
            };
            let writtenState = stateWithMeta;
            let namedPauseCommitted = false;
            let teamPhaseNotice;
            if (mode === 'team') {
                // The phase guard is opt-in; the task list is read only for a move into team-verify, the one rule that needs it.
                const phaseGuard = process.env.OMC_TEAM_PHASE_GUARD === '1'
                    ? { tasks: builtState.current_phase === 'team-verify' && sessionId ? readSessionTasks(sessionId) : [] }
                    : undefined;
                const teamMutation = await writeTeamState(statePath, sessionId, omitUndefinedFields(stateWithMeta), phaseGuard);
                if (teamMutation.result !== 'written') {
                    const message = teamMutation.result === 'refused'
                        ? teamMutation.reason ?? 'team phase guard refused the write'
                        : teamMutation.result === 'corrupt'
                            ? 'team state is corrupt; existing bytes preserved'
                            : teamMutation.result === 'foreign'
                                ? `state is owned by another session and cannot be modified by session '${sessionId ?? 'legacy'}'`
                                : teamMutation.error
                                    ? `state publication failed: ${teamMutation.error instanceof Error ? teamMutation.error.message : String(teamMutation.error)}`
                                    : 'state mutation lock unavailable';
                    throw new Error(message);
                }
                writtenState = teamMutation.state ?? stateWithMeta;
                teamPhaseNotice = teamMutation.notice;
            }
            else if (mode === 'autopilot' && builtState.active === false) {
                let currentState = null;
                try {
                    currentState = JSON.parse(readFileSync(statePath, 'utf8'));
                }
                catch { /* missing or malformed state is handled below */ }
                if (hasNamedWorkflowMarker(currentState ?? {})) {
                    if (!isExactNamedPause || !requestedRunId) {
                        throw new Error('named autopilot workflow state requires active:false with its exact workflowRunId');
                    }
                    if (namedWorkflowRuntimeSupported()) {
                        const result = writeStateFileLockedIf(statePath, (current) => matchesNamedPauseTarget(current, sessionId, requestedRunId, requestedStateDigest), (current) => ({ ...current, active: false }));
                        if (result !== 'written') {
                            throw new Error(result === 'failed'
                                ? getStateMutationLockFailureMessage()
                                : 'named autopilot run changed, is stale, or failed integrity validation');
                        }
                        namedPauseCommitted = true;
                    }
                    else {
                        const snapshot = JSON.stringify(currentState);
                        const written = emergencyMutateStateFileIf(statePath, (current) => JSON.stringify(current) === snapshot &&
                            matchesNamedPauseTarget(current, sessionId, requestedRunId, requestedStateDigest), (current) => ({ ...current, active: false }));
                        if (!written)
                            throw new Error('autopilot run changed before deactivation');
                        namedPauseCommitted = true;
                    }
                }
                else {
                    // A named pause needs an existing named run; it must not seed plain state with runtime markers.
                    if (isExactNamedPause)
                        throw new Error('named autopilot pause requires an existing named workflow run');
                    const result = writeStateFileLockedCreateIf(statePath, (current) => (!sessionId || !current || canClearStateForSession(current, sessionId)) && !hasNamedWorkflowMarker(current), (current) => {
                        writtenState = { ...(current ?? {}), ...stateWithMeta };
                        return writtenState;
                    });
                    if (result !== 'written')
                        throw new Error(result === 'failed' ? getStateMutationLockFailureMessage() : 'autopilot run changed before deactivation');
                }
            }
            else if (mode === 'autopilot') {
                let namedWorkflowExists = false;
                const result = writeStateFileLockedCreateIf(statePath, (current) => {
                    if (sessionId && current && !canClearStateForSession(current, sessionId))
                        return false;
                    if (!hasNamedWorkflowMarker(current))
                        return true;
                    namedWorkflowExists = true;
                    return false;
                }, (current) => {
                    writtenState = { ...(current ?? {}), ...stateWithMeta };
                    return writtenState;
                });
                if (result !== 'written') {
                    if (namedWorkflowExists)
                        throw new Error('named autopilot workflow state is runtime-owned; only exact-run deactivation is allowed');
                    throw new Error(result === 'failed' ? getStateMutationLockFailureMessage() : 'autopilot state changed before write');
                }
            }
            else {
                const result = writeStateFileLockedCreateIf(statePath, (current) => !sessionId || !current || canClearStateForSession(current, sessionId), (current) => {
                    // Merge only into the active run of the same session; a finished or foreign run is replaced, so a new run starts from zero.
                    // A ralph write without session_id continues an active ralph run as an update, so the fields it does not name are kept (D066-N1,
                    // from #6171). A ralph write that starts a new run starts from zero and takes no field of the old run.
                    const sameActiveRun = current?.active === true && (mode === 'ralph'
                        ? !startsNewRalphRun(current, stateWithMeta, Boolean(sessionId))
                        : getStateSessionOwner(current) === sessionId);
                    writtenState = { ...(sameActiveRun ? current : {}), ...omitUndefinedFields(stateWithMeta) };
                    if (writtenState.active === true) {
                        // An active run always records when it started and which session owns it.
                        if (writtenState.started_at === undefined)
                            writtenState.started_at = new Date().toISOString();
                        if (sessionId && writtenState.session_id === undefined)
                            writtenState.session_id = sessionId;
                    }
                    return writtenState;
                });
                if (result !== 'written') {
                    throw new Error(result === 'failed'
                        ? getStateMutationLockFailureMessage()
                        : `state is owned by another session and cannot be modified by session '${sessionId ?? 'legacy'}'`);
                }
            }
            const sessionInfo = sessionId ? ` (session: ${sessionId})` : ' (legacy path)';
            const warningMessage = sessionId ? '' : '\n\nWARNING: No session_id provided. State written to legacy shared path which may leak across parallel sessions. Pass session_id for session-scoped isolation.';
            const nativeBindingWarning = getStateMutationLockDiagnostic();
            const nativeBindingWarningMessage = nativeBindingWarning ? `\n\nWARNING: ${nativeBindingWarning}` : '';
            const teamPhaseNoticeMessage = teamPhaseNotice ? `\n\nNOTICE: ${teamPhaseNotice}` : '';
            return {
                content: [{
                        type: 'text',
                        text: namedPauseCommitted
                            ? `Paused named autopilot workflow${sessionInfo}. Resume state is preserved.${nativeBindingWarningMessage}`
                            : `Successfully wrote state for ${mode}${sessionInfo}\nPath: ${statePath}\n\n\`\`\`json\n${JSON.stringify(writtenState, null, 2)}\n\`\`\`${warningMessage}${teamPhaseNoticeMessage}${nativeBindingWarningMessage}`
                    }]
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error writing state for ${mode}: ${error instanceof Error ? error.message : String(error)}`
                    }],
                isError: true
            };
        }
    }
};
// ============================================================================
// state_clear - Clear state for a mode
// ============================================================================
function getAllRootSessionStatePaths(mode, root) {
    const paths = new Set();
    const roots = new Set(getConvergedOmcRoots(root));
    if (shouldCheckWorkingDirectoryLocalState(root))
        roots.add(getWorkingDirectoryLocalOmcRoot(root));
    roots.add(getOmcRoot(root));
    for (const omcRoot of roots) {
        for (const sid of listSessionIdsUnderOmcRoot(omcRoot)) {
            paths.add(join(omcRoot, 'state', 'sessions', sid, getStateFileName(mode)));
        }
    }
    return [...paths];
}
function discoverAllRootSessionStateCandidates(mode, root) {
    return discoverStatePaths(getAllRootSessionStatePaths(mode, root), mode);
}
function findUnresolvedTeamStatePaths(paths) {
    return [...new Set(paths)].filter((path) => {
        if (!existsSync(path))
            return false;
        if (readJsonRecordStrict(path) !== null)
            return false;
        return existsSync(path);
    });
}
function recoverAutopilotEmergencyTransactions(root, sessionId) {
    const broadPaths = new Set([
        ...getLegacyStateFileCandidates('autopilot', root),
        ...getWorkingDirectoryLocalStateClearCandidates('autopilot', root),
        ...getConvergedStateCandidates('autopilot', root),
    ]);
    if (shouldCheckWorkingDirectoryLocalState(root)) {
        const localOmcRoot = getWorkingDirectoryLocalOmcRoot(root);
        for (const sid of listSessionIdsUnderOmcRoot(localOmcRoot)) {
            broadPaths.add(join(localOmcRoot, 'state', 'sessions', sid, getStateFileName('autopilot')));
        }
    }
    for (const omcRoot of getConvergedOmcRoots(root)) {
        for (const sid of listSessionIdsUnderOmcRoot(omcRoot)) {
            broadPaths.add(join(omcRoot, 'state', 'sessions', sid, getStateFileName('autopilot')));
        }
    }
    const directSessionPaths = new Set();
    if (sessionId) {
        directSessionPaths.add(resolveSessionStatePaths('autopilot', sessionId, root).sessionScoped);
        if (shouldCheckWorkingDirectoryLocalState(root))
            directSessionPaths.add(getWorkingDirectoryLocalSessionStatePath('autopilot', root, sessionId));
        for (const omcRoot of getConvergedOmcRoots(root)) {
            directSessionPaths.add(join(omcRoot, 'state', 'sessions', sessionId, getStateFileName('autopilot')));
        }
        for (const path of directSessionPaths)
            broadPaths.add(path);
    }
    for (const path of broadPaths) {
        let recoveryOptions = emergencyRecoveryOptionsForProject('autopilot', path, root);
        if (!isAutopilotRecoveryCandidateForProject(path, root))
            continue;
        if (!directSessionPaths.has(path)) {
            const visibleOwner = getStateSessionOwner(readJsonRecord(path) ?? {});
            const journal = readJsonRecord(`${path}.emergency-journal.json`);
            const journalOwner = typeof journal?.sessionOwner === 'string' ? journal.sessionOwner : undefined;
            const pathSessionId = path.replaceAll('\\', '/').match(/\/state\/sessions\/([^/]+)\/[^/]+$/)?.[1];
            const ownerSessionId = sessionId ?? visibleOwner ?? journalOwner;
            if (sessionId && visibleOwner !== sessionId && journalOwner !== sessionId)
                continue;
            if (ownerSessionId && ownerSessionId !== pathSessionId) {
                recoveryOptions = {
                    authorizeState: (state) => isStateCandidateForProject('autopilot', path, state, root)
                        && getStateSessionOwner(state) === ownerSessionId,
                };
            }
        }
        if (!recoverEmergencyStateFile(path, recoveryOptions))
            throw new Error(`workflow_emergency_recovery_failed: ${path}`);
        if (recoveryOptions && !isAutopilotRecoveryCandidateForProject(path, root))
            continue;
        const artifactPrefix = `${basename(path)}.emergency-`;
        let artifacts;
        try {
            artifacts = readdirSync(dirname(path)).filter((name) => name.startsWith(artifactPrefix) && !name.endsWith('.recovery.guard'));
        }
        catch {
            artifacts = [];
        }
        if (artifacts.length > 0)
            throw new Error(`workflow_emergency_recovery_failed: ${path}`);
    }
}
// Prompt prerequisites are per session. state_clear ends them for the session it names. Without a session it ends them for every session of
// the root, but only for the run modes below, the ones whose runs the prerequisites belong to; another mode leaves every session alone.
// The list is the one the keyword hook writes run state for (stateModes in scripts/keyword-detector.mjs); the default executionKeywords
// are a part of it. A session with no state file is not touched: nothing is created, locked or removed there, and a symlink is never removed.
const PROMPT_RUN_MODES = ['ralph', 'autopilot', 'ultragoal', 'ralplan'];
function clearPromptPrerequisitesForStateClear(root, mode, sessionId) {
    const sessionIds = sessionId
        ? [sessionId]
        : PROMPT_RUN_MODES.includes(mode)
            ? [...new Set([...getConvergedOmcRoots(root), getOmcRoot(root)].flatMap((omcRoot) => listSessionIdsUnderOmcRoot(omcRoot)))]
            : [];
    for (const sid of sessionIds) {
        try {
            if (!isRegularStateFile(resolveSessionStatePaths('prompt-prerequisites', sid, root).sessionScoped))
                continue;
            clearPromptPrerequisiteState(root, sid);
        }
        catch {
            // An id that is not a valid session has no prompt prerequisites to clear.
        }
    }
}
function isRegularStateFile(path) {
    try {
        return lstatSync(path).isFile();
    }
    catch {
        return false;
    }
}
export const stateClearTool = {
    name: 'state_clear',
    description: 'Clear/delete orchestration state for a specific mode. Removes the state file and any associated marker files, but does not remove native Team runtimes or cleanup evidence.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    schema: {
        mode: z.enum(STATE_TOOL_MODES).describe('The mode to clear state for'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
        session_id: z.string().optional().describe('Session ID for session-scoped state isolation. When provided, the tool operates only within that session. When omitted, the tool aggregates legacy state plus all session-scoped state (may include other sessions).'),
    },
    // Both clear branches resolve a state path per session (the broad branch per session x session).
    // The scope memoizes git probes and project ids for this call only.
    handler: (args) => withWorktreePathRenderScope(async () => {
        const { mode, workingDirectory, session_id } = args;
        try {
            const root = resolveStateClearRoot(mode, workingDirectory, session_id);
            const sessionId = session_id;
            // The spec approval is a plain record, not a running mode. Clearing it writes no cancel signal: a signal is valid for 30
            // seconds and makes the stop hook stop enforcing, which would leave a mode started right after the clear unprotected.
            const signalsCancel = mode !== 'spec-approval';
            if (mode === 'ultrawork') {
                try {
                    if (lstatSync(join(resolve(root), OmcPaths.ROOT)).isSymbolicLink()) {
                        return { content: [{ type: 'text', text: `No state found to clear for mode: ${mode}` }] };
                    }
                }
                catch {
                    // Missing roots follow the normal no-state path.
                }
            }
            // Runs after the ultrawork symlink guard above, so a symlinked state root is not written through by that path.
            clearPromptPrerequisitesForStateClear(root, mode, sessionId);
            if (mode === 'autopilot')
                recoverAutopilotEmergencyTransactions(root, sessionId);
            const teamCleanup = {
                blocked: false,
                clearedSessions: new Set(),
                requesterSessionId: sessionId,
            };
            const teamRuntimeSnapshots = mode === 'team'
                ? captureTeamRuntimeArtifacts(root)
                : undefined;
            let teamLegacyCleared = false;
            // If session_id provided, clear only session-specific state
            if (sessionId) {
                validateSessionId(sessionId);
                if (mode === 'team')
                    blockForeignTeamPrimary(root, sessionId, teamCleanup);
                const requestedSessionCandidates = findSessionOwnedStateCandidates(mode, sessionId, root)
                    .filter((candidate) => isStateCandidateForMode(mode, candidate) &&
                    isStateCandidateForProject(mode, candidate.path, candidate.state, root) &&
                    canClearStateForSession(candidate.state, sessionId));
                const requestedSessionOwnedPaths = requestedSessionCandidates.map((candidate) => candidate.path);
                const completedCandidates = findCompletedSessionStateCandidates(mode, root, sessionId)
                    .filter((candidate) => isStateCandidateForMode(mode, candidate) &&
                    isStateCandidateForProject(mode, candidate.path, candidate.state, root));
                const legacyCandidates = discoverStatePaths(getLegacyStateFileCandidates(mode, root), mode)
                    .filter((candidate) => isStateCandidateForProject(mode, candidate.path, candidate.state, root));
                const localCandidates = discoverStatePaths(getWorkingDirectoryLocalStateClearCandidates(mode, root, sessionId), mode)
                    .filter((candidate) => isStateCandidateForProject(mode, candidate.path, candidate.state, root));
                const convergedCandidates = discoverStatePaths(getConvergedStateCandidates(mode, root, sessionId), mode)
                    .filter((candidate) => isStateCandidateForProject(mode, candidate.path, candidate.state, root));
                const operationCandidates = [...new Map([
                        ...requestedSessionCandidates,
                        ...completedCandidates,
                        ...legacyCandidates.filter((candidate) => canClearStateForSession(candidate.state, sessionId)),
                        ...localCandidates.filter((candidate) => canClearStateForSession(candidate.state, sessionId)),
                        ...convergedCandidates.filter((candidate) => canClearStateForSession(candidate.state, sessionId)),
                    ].map((candidate) => [candidate.path, candidate])).values()];
                const directStatePath = getSessionStatePath(mode, root, sessionId);
                const directCandidate = requestedSessionCandidates.find((candidate) => candidate.path === directStatePath) ?? requestedSessionCandidates[0];
                // Foreign project roots are cleared before any state under this root: if that fails, the local state stays as it was.
                const foreignRalphProjectRoots = mode === 'ralph'
                    ? collectRalphSessionProjectRoots(discoverStatePaths(getConvergedStateCandidates(mode, root, sessionId), mode)
                        .filter((candidate) => getStateSessionOwner(candidate.state) === sessionId), root)
                    : [];
                const crossProjectCleanup = foreignRalphProjectRoots.length > 0
                    ? clearRalphSessionStateInProjectRoots(foreignRalphProjectRoots, sessionId)
                    : { cleared: 0, hadFailure: false };
                if (crossProjectCleanup.hadFailure) {
                    throw new Error(`ralph state under another project root could not be cleared for session ${sessionId}; state under ${root} was left unchanged`);
                }
                const namedPrimaries = mode === 'autopilot' ? operationCandidates.filter((candidate) => hasNamedWorkflowMarker(candidate.state)) : [];
                const namedPrimaryPaths = new Set(namedPrimaries.map((candidate) => candidate.path));
                let directCleared = 0;
                for (const candidate of namedPrimaries) {
                    const success = clearAutopilotMarkerCandidate(candidate, root);
                    if (!success || existsSync(candidate.path))
                        throw new Error(`primary state mutation failed; dependent state preserved: ${candidate.path}`);
                    directCleared += 1;
                }
                const completedSessionCleanup = clearCompletedSessionStateCandidates(mode, root, sessionId, completedCandidates.filter((candidate) => !namedPrimaryPaths.has(candidate.path)), teamCleanup);
                const runtimeCleanup = mode === 'team'
                    ? { cleared: 0, hadFailure: false }
                    : clearModeRuntimeArtifacts(mode, root, sessionId);
                const sessionSignalCandidates = signalsCancel ? operationCandidates.filter((candidate) => !hasNamedWorkflowMarker(candidate.state)) : [];
                const signaledCandidateDirs = new Set();
                for (const candidate of sessionSignalCandidates) {
                    const signalDir = dirname(candidate.path);
                    if (signaledCandidateDirs.has(signalDir))
                        continue;
                    signaledCandidateDirs.add(signalDir);
                    const now = Date.now();
                    const signalPath = join(signalDir, 'cancel-signal-state.json');
                    const payload = {
                        active: true,
                        requested_at: new Date(now).toISOString(),
                        expires_at: new Date(now + CANCEL_SIGNAL_TTL_MS).toISOString(),
                        mode,
                        source: 'state_clear',
                        ...(candidate.workflowRunId ? { target_workflow_run_id: candidate.workflowRunId } : {}),
                        target_state_sha256: createHash('sha256').update(candidate.snapshot).digest('hex'),
                    };
                    try {
                        writeStateFileLocked(signalPath, payload);
                    }
                    catch { /* best-effort */ }
                }
                if (signalsCancel && sessionSignalCandidates.length === 0 && namedPrimaries.length === 0)
                    writeSessionCancelSignal(root, sessionId, mode, directCandidate);
                const sessionCleanup = clearSessionOwnedStateCandidates(mode, root, sessionId, requestedSessionCandidates, teamCleanup);
                const legacyCleanup = clearLegacyStateCandidates(mode, root, sessionId, legacyCandidates, teamCleanup);
                const shouldUseLocalFallback = requestedSessionOwnedPaths.length === 0 &&
                    completedSessionCleanup.cleared === 0 &&
                    sessionCleanup.cleared === 0 &&
                    legacyCleanup.cleared === 0;
                const workingDirectoryLocalCleanup = shouldUseLocalFallback
                    ? clearWorkingDirectoryLocalStateCandidates(mode, root, sessionId, localCandidates, teamCleanup)
                    : { cleared: 0, hadFailure: false };
                const convergedCleanup = clearConvergedStateCandidates(mode, root, sessionId, convergedCandidates, teamCleanup);
                let primarySuccess = true;
                let ownerSessionId;
                let ownerSessionCleanup = { cleared: 0, hadFailure: false };
                let ownerLegacyCleanup = { cleared: 0, hadFailure: false };
                if (MODE_CONFIGS[mode]) {
                    const expectedDirectState = directCandidate?.state;
                    const clearPrimary = () => clearModeState(mode, root, sessionId, expectedDirectState);
                    const directCaptured = directCandidate?.path === directStatePath;
                    primarySuccess = clearModePrimaryWithTeamLock(mode, directStatePath, clearPrimary, directCaptured);
                    if (directCaptured && primarySuccess && !existsSync(directStatePath)) {
                        directCleared = 1;
                        if (mode === 'team' && directCandidate)
                            teamCleanup.clearedSessions.add(sessionId);
                    }
                    else if (mode === 'team' && directCaptured && directCandidate) {
                        recordTeamClearFailure(mode, directCandidate, primarySuccess ? 'skipped' : 'failed', teamCleanup);
                    }
                    if (OWNER_SESSION_FALLBACK_MODES.has(mode) &&
                        requestedSessionOwnedPaths.length === 0 &&
                        completedCandidates.length === 0 &&
                        legacyCandidates.length === 0 &&
                        completedSessionCleanup.cleared === 0 &&
                        sessionCleanup.cleared === 0 &&
                        legacyCleanup.cleared === 0 &&
                        convergedCleanup.cleared === 0 &&
                        workingDirectoryLocalCleanup.cleared === 0) {
                        ownerSessionId = findSingleOwningSessionForMode(mode, root, sessionId);
                        if (ownerSessionId !== sessionId)
                            ownerSessionId = undefined;
                        if (ownerSessionId) {
                            const ownerCandidates = findSessionOwnedStateCandidates(mode, ownerSessionId, root)
                                .filter((candidate) => isStateCandidateForMode(mode, candidate));
                            const ownerStatePath = getSessionStatePath(mode, root, ownerSessionId);
                            const ownerDirectCandidate = ownerCandidates.find((candidate) => candidate.path === ownerStatePath) ?? ownerCandidates[0];
                            const ownerNamedPrimary = mode === 'autopilot' && ownerDirectCandidate && hasNamedWorkflowMarker(ownerDirectCandidate.state) ? ownerDirectCandidate : undefined;
                            if (ownerNamedPrimary) {
                                const success = clearAutopilotMarkerCandidate(ownerNamedPrimary, root);
                                if (!success || existsSync(ownerNamedPrimary.path))
                                    throw new Error('primary state mutation failed; dependent state preserved');
                            }
                            else {
                                if (signalsCancel)
                                    writeSessionCancelSignal(root, ownerSessionId, mode, ownerDirectCandidate);
                                clearModeState(mode, root, ownerSessionId, ownerDirectCandidate?.state);
                            }
                            const ownerRuntimeCleanup = clearModeRuntimeArtifacts(mode, root, ownerSessionId);
                            runtimeCleanup.cleared += ownerRuntimeCleanup.cleared;
                            runtimeCleanup.hadFailure ||= ownerRuntimeCleanup.hadFailure;
                            ownerSessionCleanup = clearSessionOwnedStateCandidates(mode, root, ownerSessionId, ownerCandidates.filter((candidate) => candidate.path !== ownerNamedPrimary?.path));
                            ownerLegacyCleanup = clearLegacyStateCandidates(mode, root, ownerSessionId);
                        }
                    }
                }
                if (mode === 'team' && teamRuntimeSnapshots) {
                    const safeTeamSessions = new Set([...teamCleanup.clearedSessions].filter((sid) => !operationCandidates.some((candidate) => teamSessionIdForCandidate(candidate, sessionId) === sid && existsSync(candidate.path))));
                    const eligibleTeamSessions = new Set([...safeTeamSessions].filter((sid) => !existsSync(getSessionStatePath('team', root, sid))));
                    const teamRuntimeCleanup = clearTeamRuntimeArtifacts(root, eligibleTeamSessions, teamRuntimeSnapshots);
                    runtimeCleanup.cleared += teamRuntimeCleanup.cleared;
                    runtimeCleanup.hadFailure ||= teamRuntimeCleanup.hadFailure;
                }
                // Re-check after candidate clears so a canonical replacement cannot
                // authorize cleanup of foreign Team state.
                if (mode === 'team')
                    blockForeignTeamPrimary(root, sessionId, teamCleanup);
                const ghostNote = formatStateClearCleanupNote(legacyCleanup.cleared, completedSessionCleanup.cleared, sessionCleanup.cleared, workingDirectoryLocalCleanup.cleared, convergedCleanup.cleared, runtimeCleanup.cleared, ownerSessionId);
                const clearedStateOrArtifacts = directCleared + crossProjectCleanup.cleared + completedSessionCleanup.cleared +
                    sessionCleanup.cleared +
                    legacyCleanup.cleared +
                    convergedCleanup.cleared +
                    workingDirectoryLocalCleanup.cleared +
                    ownerSessionCleanup.cleared +
                    ownerLegacyCleanup.cleared +
                    runtimeCleanup.cleared;
                // Every mode needs this backstop: a captured candidate can be skipped
                // without any cleanup reporting a failure (its owning cleanup never
                // runs, or its snapshot predicate no longer matches) and still be left
                // on disk. Reporting success there hides a half-cancelled mode. The one
                // survivor that is not this caller's failure is a path another session
                // now owns: those bytes are a replacement run, not leftover state.
                const capturedCleanupIncomplete = operationCandidates.some((candidate) => {
                    if (!existsSync(candidate.path))
                        return false;
                    if (mode === 'team')
                        return true;
                    const current = readJsonRecordStrict(candidate.path);
                    if (!current)
                        return true;
                    const survivorOwner = getStateSessionOwner(current);
                    return !(survivorOwner !== undefined && survivorOwner !== sessionId);
                });
                const hadFailure = !primarySuccess || capturedCleanupIncomplete ||
                    legacyCleanup.hadFailure || sessionCleanup.hadFailure ||
                    workingDirectoryLocalCleanup.hadFailure || convergedCleanup.hadFailure ||
                    completedSessionCleanup.hadFailure || ownerSessionCleanup.hadFailure ||
                    ownerLegacyCleanup.hadFailure || runtimeCleanup.hadFailure;
                if (!ownerSessionId && clearedStateOrArtifacts === 0 && !hadFailure) {
                    return {
                        content: [{
                                type: 'text',
                                text: formatStateClearNoopMessage(mode, root, sessionId)
                            }]
                    };
                }
                return {
                    content: [{
                            type: 'text',
                            text: `${hadFailure ? 'Warning: Some files could not be removed' : 'Successfully cleared state'} for mode: ${mode} in session: ${sessionId}${ghostNote}${mode === 'team' ? ` (${TEAM_RUNTIME_PRESERVATION_NOTE})` : ''}`
                        }],
                    ...(hadFailure ? { isError: true } : {}),
                };
            }
            // No session_id: clear from all locations (legacy + all sessions)
            // Write cancel signals FIRST (before deleting files) so the stop hook's
            // isSessionCancelInProgress check sees the signal during the deletion window.
            // Mirrors the session_id path at line ~403. (patch: fix missing cancel signal)
            const broadUnresolvedTeamStatePaths = mode === 'team'
                ? findUnresolvedTeamStatePaths([
                    ...getLegacyStateFileCandidates(mode, root),
                    ...getWorkingDirectoryLocalStateClearCandidates(mode, root),
                    ...getConvergedStateCandidates(mode, root),
                    ...getAllRootSessionStatePaths(mode, root),
                ])
                : [];
            const broadLegacyCandidates = discoverStatePaths([
                ...getLegacyStateFileCandidates(mode, root),
                ...getWorkingDirectoryLocalStateClearCandidates(mode, root),
            ], mode)
                .filter((candidate) => isStateCandidateForProject(mode, candidate.path, candidate.state, root));
            const broadSessionCandidates = [...new Map([
                    ...findSessionOwnedStateCandidatesForSessions(mode, listSessionIds(root), root),
                    ...discoverAllRootSessionStateCandidates(mode, root),
                ].map((candidate) => [candidate.path, candidate])).values()]
                .filter((candidate) => isStateCandidateForMode(mode, candidate) &&
                isStateCandidateForProject(mode, candidate.path, candidate.state, root));
            const broadConvergedCandidates = discoverStatePaths(getConvergedStateCandidates(mode, root), mode)
                .filter((candidate) => isStateCandidateForProject(mode, candidate.path, candidate.state, root));
            const broadOperationCandidates = [...new Map([
                    ...broadLegacyCandidates,
                    ...broadSessionCandidates,
                    ...broadConvergedCandidates,
                ].map((candidate) => [candidate.path, candidate])).values()];
            const broadNamedPrimaries = mode === 'autopilot' ? broadOperationCandidates.filter((candidate) => hasNamedWorkflowMarker(candidate.state)) : [];
            for (const candidate of broadNamedPrimaries) {
                const success = clearAutopilotMarkerCandidate(candidate, root);
                if (!success || existsSync(candidate.path))
                    throw new Error(`primary state mutation failed; dependent state preserved: ${candidate.path}`);
            }
            const broadLegacySignalCandidates = signalsCancel ? broadLegacyCandidates.filter((candidate) => !hasNamedWorkflowMarker(candidate.state)) : [];
            const broadSessionSignalCandidates = signalsCancel ? broadSessionCandidates.filter((candidate) => !hasNamedWorkflowMarker(candidate.state)) : [];
            if (broadLegacySignalCandidates.length > 0 || broadSessionSignalCandidates.length > 0) {
                const now = Date.now();
                const cancelSignalPayload = {
                    active: true,
                    requested_at: new Date(now).toISOString(),
                    expires_at: new Date(now + CANCEL_SIGNAL_TTL_MS).toISOString(),
                    mode,
                    source: 'state_clear',
                };
                const signaledLegacyDirs = new Set();
                for (const legacyCandidate of broadLegacySignalCandidates) {
                    const signalDir = dirname(legacyCandidate.path);
                    if (signaledLegacyDirs.has(signalDir))
                        continue;
                    signaledLegacyDirs.add(signalDir);
                    const legacySignalPath = join(signalDir, 'cancel-signal-state.json');
                    const legacyPayload = {
                        ...cancelSignalPayload,
                        ...(legacyCandidate.workflowRunId ? { target_workflow_run_id: legacyCandidate.workflowRunId } : {}),
                        target_state_sha256: createHash('sha256').update(legacyCandidate.snapshot).digest('hex'),
                    };
                    try {
                        writeStateFileLocked(legacySignalPath, legacyPayload);
                    }
                    catch { /* best-effort */ }
                }
                // Session signals are written where the stop hook reads them: `<omc root>/state/sessions/<owner>/`.
                // A state file in `<omc root>/state/sessions/<dir>/` is signaled under its owner's directory in the same root;
                // any other location keeps its own directory. A session found under another root gets no directory in the start root.
                const signaledSessionDirs = new Set();
                for (const candidate of broadSessionSignalCandidates) {
                    if (!candidate.ownerSessionId)
                        continue;
                    try {
                        const stateDir = dirname(candidate.path);
                        const sessionsDir = dirname(stateDir);
                        let signalDir = stateDir;
                        if (basename(sessionsDir) === 'sessions' && basename(dirname(sessionsDir)) === 'state') {
                            validateSessionId(candidate.ownerSessionId);
                            signalDir = join(sessionsDir, candidate.ownerSessionId);
                        }
                        if (signaledSessionDirs.has(signalDir))
                            continue;
                        signaledSessionDirs.add(signalDir);
                        const sessionSignalPayload = {
                            ...cancelSignalPayload,
                            ...(candidate.workflowRunId ? { target_workflow_run_id: candidate.workflowRunId } : {}),
                            target_state_sha256: createHash('sha256').update(candidate.snapshot).digest('hex'),
                        };
                        writeStateFileLocked(join(signalDir, 'cancel-signal-state.json'), sessionSignalPayload);
                    }
                    catch { /* best-effort */ }
                }
            }
            const runtimeCleanup = mode === 'team'
                ? { cleared: 0, hadFailure: false }
                : clearModeRuntimeArtifacts(mode, root);
            let clearedCount = 0;
            const errors = broadUnresolvedTeamStatePaths.map((path) => `unresolved Team state: ${path}`);
            // Clear legacy path
            if (MODE_CONFIGS[mode]) {
                const primaryLegacyStatePath = getStatePath(mode, root);
                const primaryCandidate = broadLegacyCandidates.find((candidate) => candidate.path === primaryLegacyStatePath);
                if (primaryCandidate) {
                    const clearPrimary = () => clearModeState(mode, root, undefined, primaryCandidate.state);
                    const success = clearModePrimaryWithTeamLock(mode, primaryLegacyStatePath, clearPrimary);
                    if (success && !existsSync(primaryCandidate.path)) {
                        clearedCount++;
                        if (mode === 'team') {
                            teamLegacyCleared = true;
                            const ownerSessionId = teamSessionIdForCandidate(primaryCandidate);
                            if (ownerSessionId)
                                teamCleanup.clearedSessions.add(ownerSessionId);
                        }
                    }
                    else if (existsSync(primaryCandidate.path)) {
                        if (mode === 'team') {
                            recordTeamClearFailure(mode, primaryCandidate, success ? 'skipped' : 'failed', teamCleanup);
                        }
                        errors.push('legacy path skipped');
                    }
                    else if (!success) {
                        errors.push('legacy path');
                    }
                }
            }
            const extraLegacyCleanup = clearLegacyStateCandidates(mode, root, undefined, broadLegacyCandidates, teamCleanup);
            clearedCount += extraLegacyCleanup.cleared;
            if (extraLegacyCleanup.hadFailure) {
                errors.push('legacy path');
            }
            const convergedCleanup = clearConvergedStateCandidates(mode, root, undefined, broadConvergedCandidates, teamCleanup);
            clearedCount += convergedCleanup.cleared;
            if (convergedCleanup.hadFailure) {
                errors.push('converged paths');
            }
            clearedCount += runtimeCleanup.cleared;
            if (runtimeCleanup.hadFailure) {
                errors.push('runtime artifacts');
            }
            const processedBroadPaths = new Set([
                ...broadLegacyCandidates.map((candidate) => candidate.path),
                ...broadConvergedCandidates.map((candidate) => candidate.path),
            ]);
            // Clear each captured session candidate by its exact discovered path.
            for (const candidate of broadSessionCandidates) {
                if (processedBroadPaths.has(candidate.path))
                    continue;
                processedBroadPaths.add(candidate.path);
                const result = clearDiscoveredStateCandidate(candidate, (current) => isStateCandidateForProject(mode, candidate.path, current, root), emergencyRecoveryOptionsForProject(mode, candidate.path, root), mode === 'team');
                if (result === 'cleared') {
                    clearedCount++;
                    if (mode === 'team') {
                        const ownerSessionId = teamSessionIdForCandidate(candidate);
                        if (ownerSessionId)
                            teamCleanup.clearedSessions.add(ownerSessionId);
                    }
                }
                else if (result === 'failed' || existsSync(candidate.path)) {
                    recordTeamClearFailure(mode, candidate, result, teamCleanup);
                    errors.push(`session candidate: ${candidate.path}`);
                }
            }
            const broadCapturedCandidates = [...new Map([
                    ...broadLegacyCandidates,
                    ...broadConvergedCandidates,
                    ...broadSessionCandidates,
                ].map((candidate) => [candidate.path, candidate])).values()];
            const capturedCleanupIncomplete = broadCapturedCandidates.some((candidate) => existsSync(candidate.path));
            if (mode === 'team' && teamRuntimeSnapshots) {
                const safeTeamSessions = new Set([...teamCleanup.clearedSessions].filter((sid) => !broadCapturedCandidates.some((candidate) => teamSessionIdForCandidate(candidate) === sid && existsSync(candidate.path))));
                const eligibleTeamSessions = new Set([...safeTeamSessions].filter((sid) => !existsSync(getSessionStatePath('team', root, sid))));
                const teamRuntimeCleanup = clearTeamRuntimeArtifacts(root, eligibleTeamSessions, teamRuntimeSnapshots);
                runtimeCleanup.cleared += teamRuntimeCleanup.cleared;
                runtimeCleanup.hadFailure ||= teamRuntimeCleanup.hadFailure;
                if ((teamLegacyCleared || broadCapturedCandidates.length > 0) &&
                    !teamCleanup.blocked && errors.length === 0 && !capturedCleanupIncomplete) {
                    const sharedRuntimeCleanup = clearTeamRuntimeArtifacts(root, [], teamRuntimeSnapshots, true);
                    runtimeCleanup.cleared += sharedRuntimeCleanup.cleared;
                    runtimeCleanup.hadFailure ||= sharedRuntimeCleanup.hadFailure;
                }
            }
            if (runtimeCleanup.hadFailure && !errors.includes('runtime artifacts')) {
                errors.push('runtime artifacts');
            }
            for (const candidate of broadCapturedCandidates) {
                if (existsSync(candidate.path) && !errors.some((error) => error.includes(candidate.path))) {
                    errors.push(`captured candidate survived: ${candidate.path}`);
                }
            }
            clearedCount = broadCapturedCandidates.filter((candidate) => !existsSync(candidate.path)).length + runtimeCleanup.cleared;
            if (clearedCount === 0 && errors.length === 0) {
                return {
                    content: [{
                            type: 'text',
                            text: formatStateClearNoopMessage(mode, root)
                        }]
                };
            }
            let message = `Cleared state for mode: ${mode}\n- Locations cleared: ${clearedCount}`;
            if (errors.length > 0) {
                message += `\n- Errors: ${errors.join(', ')}`;
            }
            if (mode === 'team') {
                message += `\n- ${TEAM_RUNTIME_PRESERVATION_NOTE}`;
            }
            message += '\nWARNING: No session_id provided. Cleared legacy plus all session-scoped state; this is a broad operation that may affect other sessions.';
            return {
                content: [{
                        type: 'text',
                        text: message
                    }],
                ...(errors.length > 0 ? { isError: true } : {})
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error clearing state for ${mode}: ${error instanceof Error ? error.message : String(error)}`
                    }],
                isError: true
            };
        }
    }),
};
// ============================================================================
// state_list_active - List all active modes
// ============================================================================
export const stateListActiveTool = {
    name: 'state_list_active',
    description: 'List all currently active modes. By default, scopes to the current session (OMC_SESSION_ID). Pass all:true to list active modes across all sessions.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
        session_id: z.string().optional().describe('Explicit session ID to scope the listing. Overrides OMC_SESSION_ID when provided.'),
        all: z.boolean().optional().describe('When true, list active modes across all sessions (legacy + every session-scoped dir). Overrides the default current-session scope.'),
    },
    // Aggregate reads resolve a state path per session x mode.
    // The scope memoizes git probes and project ids for this call only.
    handler: (args) => withWorktreePathRenderScope(async () => {
        const { workingDirectory, session_id, all } = args;
        try {
            const root = resolveStateWorkingDirectory(workingDirectory);
            // Resolve the effective session ID:
            //   1. Explicit session_id arg wins (back-compat for callers that pass it directly).
            //   2. all:true opts out of session scoping entirely → show everything.
            //   3. Otherwise default to the current session via resolveSessionId({context:'cli'}).
            const explicitSessionId = session_id;
            const showAll = all === true;
            const sessionId = explicitSessionId
                ?? (showAll ? undefined : resolveSessionId({ context: 'cli' }));
            // If session_id resolved (explicit or current session), show modes for that session
            if (sessionId) {
                validateSessionId(sessionId);
                // Get active modes from registry for this session
                const activeModes = [...getActiveModes(root, sessionId)]
                    .filter((activeMode) => !isRetiredWorkflowMode(activeMode));
                for (const mode of EXTRA_STATE_ONLY_MODES) {
                    try {
                        const statePath = resolveSessionStatePaths(mode, sessionId, root).sessionScoped;
                        if (existsSync(statePath)) {
                            const content = readFileSync(statePath, 'utf-8');
                            const state = JSON.parse(content);
                            if (state.active && canClearStateForSession(state, sessionId)) {
                                activeModes.push(mode);
                            }
                        }
                    }
                    catch {
                        // Ignore parse errors
                    }
                }
                for (const mode of CONVERGED_STATE_PATH_MODES) {
                    if (isRetiredWorkflowMode(mode))
                        continue;
                    if (!activeModes.includes(mode) && hasActiveConvergedState(mode, root, sessionId)) {
                        activeModes.push(mode);
                    }
                }
                if (activeModes.length === 0) {
                    return {
                        content: [{
                                type: 'text',
                                text: `## Active Modes (session: ${sessionId})\n\nNo modes are currently active in this session.`
                            }]
                    };
                }
                const modeList = activeModes.map(mode => `- **${mode}**`).join('\n');
                return {
                    content: [{
                            type: 'text',
                            text: `## Active Modes (session: ${sessionId}, ${activeModes.length})\n\n${modeList}`
                        }]
                };
            }
            // No session_id: show all active modes across all sessions
            const modeSessionMap = new Map();
            // Check legacy paths
            const legacyActiveModes = [...getActiveModes(root)]
                .filter((activeMode) => !isRetiredWorkflowMode(activeMode));
            for (const mode of EXTRA_STATE_ONLY_MODES) {
                const statePath = getStatePath(mode, root);
                if (existsSync(statePath)) {
                    try {
                        const content = readFileSync(statePath, 'utf-8');
                        const state = JSON.parse(content);
                        if (state.active) {
                            legacyActiveModes.push(mode);
                        }
                    }
                    catch {
                        // Ignore parse errors
                    }
                }
            }
            for (const mode of CONVERGED_STATE_PATH_MODES) {
                if (isRetiredWorkflowMode(mode))
                    continue;
                if (!legacyActiveModes.includes(mode) && hasActiveConvergedState(mode, root)) {
                    legacyActiveModes.push(mode);
                }
            }
            for (const mode of legacyActiveModes) {
                if (!modeSessionMap.has(mode)) {
                    modeSessionMap.set(mode, []);
                }
                modeSessionMap.get(mode).push('legacy');
            }
            // Check all sessions
            const sessionIds = listSessionIds(root);
            for (const sid of sessionIds) {
                const sessionActiveModes = [...getActiveModes(root, sid)]
                    .filter((activeMode) => !isRetiredWorkflowMode(activeMode));
                for (const mode of EXTRA_STATE_ONLY_MODES) {
                    try {
                        const statePath = resolveSessionStatePaths(mode, sid, root).sessionScoped;
                        if (existsSync(statePath)) {
                            const content = readFileSync(statePath, 'utf-8');
                            const state = JSON.parse(content);
                            if (state.active && canClearStateForSession(state, sid)) {
                                sessionActiveModes.push(mode);
                            }
                        }
                    }
                    catch {
                        // Ignore parse errors
                    }
                }
                for (const mode of sessionActiveModes) {
                    if (!modeSessionMap.has(mode)) {
                        modeSessionMap.set(mode, []);
                    }
                    modeSessionMap.get(mode).push(sid);
                }
            }
            if (modeSessionMap.size === 0) {
                return {
                    content: [{
                            type: 'text',
                            text: '## Active Modes\n\nNo modes are currently active.'
                        }]
                };
            }
            const lines = [`## Active Modes (${modeSessionMap.size})\n`];
            for (const [mode, sessions] of Array.from(modeSessionMap.entries())) {
                lines.push(`- **${mode}** (${sessions.join(', ')})`);
            }
            return {
                content: [{
                        type: 'text',
                        text: lines.join('\n')
                    }]
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error listing active modes: ${error instanceof Error ? error.message : String(error)}`
                    }],
                isError: true
            };
        }
    })
};
// ============================================================================
// state_get_status - Get detailed status for a mode
// ============================================================================
export const stateGetStatusTool = {
    name: 'state_get_status',
    description: 'Get detailed status for a specific mode or all modes. Shows active status, file paths, and state contents.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
        mode: z.enum(STATE_TOOL_MODES).optional().describe('Specific mode to check (omit for all modes)'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
        session_id: z.string().optional().describe('Session ID for session-scoped state isolation. When provided, the tool operates only within that session. When omitted, the tool aggregates legacy state plus all session-scoped state (may include other sessions).'),
    },
    // Same per-call git probe memo as state_list_active.
    handler: (args) => withWorktreePathRenderScope(async () => {
        const { mode, workingDirectory, session_id } = args;
        try {
            const root = resolveStateWorkingDirectory(workingDirectory);
            const sessionId = session_id;
            if (mode) {
                // Single mode status
                const lines = [`## Status: ${mode}\n`];
                if (sessionId) {
                    // Session-specific status
                    validateSessionId(sessionId);
                    const statePath = getSessionStatePath(mode, root, sessionId);
                    const active = !isRetiredWorkflowMode(mode) && (MODE_CONFIGS[mode]
                        ? isModeActive(mode, root, sessionId)
                        : existsSync(statePath) && (() => {
                            try {
                                const content = readFileSync(statePath, 'utf-8');
                                const state = JSON.parse(content);
                                return state.active === true && canClearStateForSession(state, sessionId);
                            }
                            catch {
                                return false;
                            }
                        })());
                    let statePreview = 'No state file';
                    if (existsSync(statePath)) {
                        try {
                            const content = readFileSync(statePath, 'utf-8');
                            const state = JSON.parse(content);
                            const owner = getStateSessionOwner(state);
                            if (!owner || owner === sessionId) {
                                statePreview = JSON.stringify(publicStateForMode(mode, state), null, 2).slice(0, 500);
                            }
                            if (statePreview.length >= 500)
                                statePreview += '\n...(truncated)';
                        }
                        catch {
                            statePreview = 'Error reading state file';
                        }
                    }
                    lines.push(`### Session: ${sessionId}`);
                    const visible = !existsSync(statePath) || statePreview !== 'No state file' && !statePreview.includes('Error reading state file');
                    lines.push(`- **Active:** ${visible && active ? 'Yes' : 'No'}`);
                    lines.push(`- **State Path:** ${statePath}`);
                    lines.push(`- **Exists:** ${visible && existsSync(statePath) ? 'Yes' : 'No'}`);
                    lines.push(`\n### State Preview\n\`\`\`json\n${statePreview}\n\`\`\``);
                    return {
                        content: [{
                                type: 'text',
                                text: lines.join('\n')
                            }]
                    };
                }
                // No session_id: show all sessions + legacy
                const legacyPath = getStatePath(mode, root);
                const legacyActive = !isRetiredWorkflowMode(mode) && (MODE_CONFIGS[mode]
                    ? isModeActive(mode, root)
                    : existsSync(legacyPath) && (() => {
                        try {
                            const content = readFileSync(legacyPath, 'utf-8');
                            const state = JSON.parse(content);
                            return state.active === true;
                        }
                        catch {
                            return false;
                        }
                    })());
                lines.push(`### Legacy Path`);
                lines.push(`- **Active:** ${legacyActive ? 'Yes' : 'No'}`);
                lines.push(`- **State Path:** ${legacyPath}`);
                lines.push(`- **Exists:** ${existsSync(legacyPath) ? 'Yes' : 'No'}\n`);
                // Show active sessions for this mode
                const activeSessions = isRetiredWorkflowMode(mode) ? [] : MODE_CONFIGS[mode]
                    ? getActiveSessionsForMode(mode, root)
                    : listSessionIds(root).filter(sid => {
                        try {
                            const sessionPath = resolveSessionStatePaths(mode, sid, root).sessionScoped;
                            if (existsSync(sessionPath)) {
                                const content = readFileSync(sessionPath, 'utf-8');
                                const state = JSON.parse(content);
                                return state.active === true && canClearStateForSession(state, sid);
                            }
                            return false;
                        }
                        catch {
                            return false;
                        }
                    });
                if (activeSessions.length > 0) {
                    lines.push(`### Active Sessions (${activeSessions.length})`);
                    for (const sid of activeSessions) {
                        lines.push(`- ${sid}`);
                    }
                }
                else {
                    lines.push(`### Active Sessions\nNo active sessions for this mode.`);
                }
                return {
                    content: [{
                            type: 'text',
                            text: lines.join('\n')
                        }]
                };
            }
            // All modes status
            const statuses = getAllModeStatuses(root, sessionId).map((status) => isRetiredWorkflowMode(status.mode) ? { ...status, active: false } : status);
            const lines = sessionId
                ? [`## All Mode Statuses (session: ${sessionId})\n`]
                : ['## All Mode Statuses\n'];
            for (const status of statuses) {
                const icon = status.active ? '[ACTIVE]' : '[INACTIVE]';
                lines.push(`${icon} **${status.mode}**: ${status.active ? 'Active' : 'Inactive'}`);
                lines.push(`   Path: \`${status.stateFilePath}\``);
                // Show active sessions if no specific session_id
                if (!sessionId && !isRetiredWorkflowMode(status.mode) && MODE_CONFIGS[status.mode]) {
                    const activeSessions = getActiveSessionsForMode(status.mode, root);
                    if (activeSessions.length > 0) {
                        lines.push(`   Active sessions: ${activeSessions.join(', ')}`);
                    }
                }
            }
            // Also check extra state-only modes (not in MODE_CONFIGS)
            for (const mode of EXTRA_STATE_ONLY_MODES) {
                const statePath = sessionId
                    ? resolveSessionStatePaths(mode, sessionId, root).sessionScoped
                    : getStatePath(mode, root);
                let active = false;
                if (existsSync(statePath)) {
                    try {
                        const content = readFileSync(statePath, 'utf-8');
                        const state = JSON.parse(content);
                        active = state.active === true && (!sessionId || canClearStateForSession(state, sessionId));
                    }
                    catch {
                        // Ignore parse errors
                    }
                }
                const icon = active ? '[ACTIVE]' : '[INACTIVE]';
                lines.push(`${icon} **${mode}**: ${active ? 'Active' : 'Inactive'}`);
                lines.push(`   Path: \`${statePath}\``);
            }
            return {
                content: [{
                        type: 'text',
                        text: lines.join('\n')
                    }]
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error getting status: ${error instanceof Error ? error.message : String(error)}`
                    }],
                isError: true
            };
        }
    })
};
const stateMigrateNonGitTool = {
    name: 'state_migrate_non_git',
    description: 'Explicitly copy session-owned JSON state from a legacy non-git .omc root into the canonical non-git state root without overwriting or deleting source files.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
        workingDirectory: z.string().optional().describe('Legacy non-git working directory containing .omc/state/sessions/<session_id>'),
        session_id: z.string().describe('Exact session owner to migrate'),
    },
    handler: async (args) => {
        try {
            if (!args.session_id)
                throw new Error('session_id is required');
            validateSessionId(args.session_id);
            const sourceRoot = realpathSync(resolve(args.workingDirectory || process.cwd()));
            const trustedWorkingDirectory = realpathSync(resolve(process.cwd()));
            const sourceFromTrustedCwd = relative(trustedWorkingDirectory, sourceRoot);
            if (sourceFromTrustedCwd === '..' || sourceFromTrustedCwd.startsWith(`..${sep}`) || isAbsolute(sourceFromTrustedCwd)) {
                throw new Error('state_migrate_non_git refuses a source outside the trusted session working directory');
            }
            const gitProbe = probeGitTopLevel(sourceRoot);
            if (gitProbe.status === 'ok')
                throw new Error('state_migrate_non_git only accepts a non-git source directory');
            if (findGitMetadataDir(sourceRoot))
                throw new Error('state_migrate_non_git refuses a directory with Git metadata');
            if (gitProbe.status !== 'not_a_repository')
                throw new Error('state_migrate_non_git refused a failed Git probe');
            const authorizedHome = realpathSync(homedir());
            const sourceFromHome = relative(authorizedHome, sourceRoot);
            if (sourceFromHome === '..' || sourceFromHome.startsWith(`..${sep}`) || isAbsolute(sourceFromHome)) {
                throw new Error('state_migrate_non_git refuses a source outside the authorized home boundary');
            }
            if (isSensitiveStateLocation(sourceRoot))
                throw new Error('state_migrate_non_git refuses sensitive source directories');
            // Keep the validated non-Git source as the identity input. Replacing it
            // with HOME would let a Git checkout at HOME change the centralized
            // namespace on the second root-resolution pass.
            const canonicalOmc = getOmcRoot(sourceRoot);
            const sourceDir = join(sourceRoot, OmcPaths.ROOT, 'state', 'sessions', args.session_id);
            const destinationDir = join(canonicalOmc, 'state', 'sessions', args.session_id);
            const report = { source: sourceDir, destination: destinationDir, copied: [], skipped: [], rejected: [] };
            const sourceOmc = join(sourceRoot, OmcPaths.ROOT);
            if (!existsSync(sourceOmc)) {
                return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
            }
            const sourceState = join(sourceOmc, 'state');
            const sourceSessions = join(sourceState, 'sessions');
            for (const path of [sourceOmc, sourceState, sourceSessions]) {
                if (!existsSync(path)) {
                    return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
                }
                if (lstatSync(path).isSymbolicLink())
                    throw new Error('state_migrate_non_git refuses symlinked legacy state paths');
            }
            if (!existsSync(sourceDir)) {
                return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
            }
            const destinationState = join(canonicalOmc, 'state');
            const destinationSessions = join(destinationState, 'sessions');
            const migrationRoots = [canonicalOmc, destinationState, destinationSessions, destinationDir];
            if (lstatSync(sourceDir).isSymbolicLink() || migrationRoots.some((path) => existsSync(path) && lstatSync(path).isSymbolicLink())) {
                throw new Error('state_migrate_non_git refuses symlinked migration roots');
            }
            ensureMigrationDirectoryTree(canonicalOmc, destinationDir);
            for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
                if (!entry.isFile() || !entry.name.endsWith('.json'))
                    continue;
                const sourcePath = join(sourceDir, entry.name);
                const sourceFd = openSync(sourcePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
                let sourceBytes;
                try {
                    const sourceStat = fstatSync(sourceFd);
                    if (!sourceStat.isFile())
                        throw new Error('state_migrate_non_git refuses a non-file source entry');
                    if (sourceStat.size > MAX_MIGRATION_FILE_BYTES) {
                        report.rejected.push(entry.name);
                        continue;
                    }
                    sourceBytes = Buffer.alloc(sourceStat.size);
                    const bytesRead = sourceStat.size === 0 ? 0 : readSync(sourceFd, sourceBytes, 0, sourceStat.size, 0);
                    if (bytesRead !== sourceStat.size) {
                        report.rejected.push(entry.name);
                        continue;
                    }
                }
                finally {
                    closeSync(sourceFd);
                }
                let state = null;
                try {
                    state = JSON.parse(sourceBytes.toString('utf8'));
                }
                catch { /* rejected below */ }
                if (!state || getStateSessionOwner(state) !== args.session_id) {
                    report.rejected.push(entry.name);
                    continue;
                }
                const destinationPath = join(destinationDir, entry.name);
                ensureMigrationDirectoryTree(canonicalOmc, destinationDir);
                if (existsSync(destinationPath)) {
                    report.skipped.push(entry.name);
                    continue;
                }
                try {
                    writeFileSync(destinationPath, sourceBytes, { flag: 'wx', mode: 0o600 });
                    report.copied.push(entry.name);
                }
                catch (error) {
                    if (error.code === 'EEXIST')
                        report.skipped.push(entry.name);
                    else
                        throw error;
                }
            }
            return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
        }
        catch (error) {
            return { content: [{ type: 'text', text: `Error migrating non-git state: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
        }
    },
};
/**
 * All state tools for registration
 */
export const stateTools = [
    stateReadTool,
    stateWriteTool,
    stateClearTool,
    stateListActiveTool,
    stateGetStatusTool,
    stateMigrateNonGitTool,
];
