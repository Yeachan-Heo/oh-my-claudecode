import { createHash } from 'node:crypto';
import { writeRecoveryPhase } from './recovery-request-store.js';
function failure(input, error, message, reservationsWritten = false) {
    return { outcome: 'failed', committed: false, error, message,
        ...(reservationsWritten ? { reservationsWritten: true } : {}),
        requestId: input.requestId, recoveryId: input.recoveryId, teamName: input.teamName, workerName: input.workerName,
        updatedAt: new Date().toISOString() };
}
/** Recovery-only transaction. It intentionally has no general worker scaling behavior. */
export async function runRecoverySaga(input, deps) {
    const persistPhase = (value, continuation, adoption, services = 'not_started') => {
        writeRecoveryPhase(deps.cwd, { schema_version: 1, kind: 'phase', request_id: input.requestId, recovery_id: input.recoveryId, team_name: input.teamName, worker_name: input.workerName, phase: value, continuation, adoption, services, manifest: 'not_started', updated_at: new Date().toISOString() });
    };
    const finalize = (result, _continuation, _adoption, _services = 'terminal_degraded') => result;
    const releaseClaimTasks = async (initial) => {
        const signature = (task) => `${task.version ?? 1}:${task.owner ?? ''}:${task.claim?.token ?? ''}`;
        const released = new Map();
        let pending = new Map(initial.map((task) => [task.id, task]));
        for (let pass = 0; pass < 3; pass += 1) {
            for (const task of await deps.listOwnedInProgressTasks(input.teamName, input.workerName))
                pending.set(task.id, task);
            for (const task of pending.values()) {
                const current = signature(task);
                if (released.get(task.id) === current)
                    continue;
                if (!(await deps.releaseReservation(input, task.id)))
                    return failure(input, 'worker_cleanup_incomplete');
                released.set(task.id, current);
            }
            const changed = new Map();
            for (const task of await deps.listOwnedInProgressTasks(input.teamName, input.workerName)) {
                if (released.get(task.id) !== signature(task))
                    changed.set(task.id, task);
            }
            if (changed.size === 0)
                return null;
            pending = changed;
            if (pass === 2)
                return failure(input, 'worker_cleanup_incomplete');
        }
        return failure(input, 'worker_cleanup_incomplete');
    };
    const liveness = await deps.getLiveness(input.teamName, input.workerName);
    const committedReplacement = liveness === 'alive'
        ? await deps.isCommittedReplacement?.(input) ?? false
        : false;
    if (liveness === 'unknown')
        return finalize(failure(input, 'worker_liveness_unknown'), 'none', 'not_started');
    if (liveness === 'alive' && !committedReplacement) {
        if (!input.originalPaneId?.trim())
            return finalize(failure(input, 'worker_liveness_unknown'), 'none', 'not_started');
        return finalize({ outcome: 'already_running', committed: true, oldPaneId: null, newPaneId: input.originalPaneId, requeuedTaskIds: [], continuationSequenceByTask: {}, stateRevision: 0, activation: 'active', manifestSync: 'synced', servicesSync: 'synced', warnings: [], requestId: input.requestId, recoveryId: input.recoveryId, teamName: input.teamName, workerName: input.workerName, updatedAt: new Date().toISOString() }, 'none', 'not_started', 'synced');
    }
    if (!input.originalPaneId?.trim())
        return finalize(failure(input, 'worker_liveness_unknown'), 'none', 'not_started');
    let refusal = await deps.refuseBeforeReservation?.(input);
    if (refusal && refusal !== 'refused_resources_held') {
        if (refusal === 'worker_binary_attestation_failed') {
            try {
                // A retry after the last release may still carry the previous attempt's reserved continuation in the phase log.
                persistPhase('reserved', 'none', 'not_started');
            }
            catch (error) {
                return finalize(failure(input, 'invalid_persisted_state', error instanceof Error ? error.message : String(error)), 'none', 'not_started');
            }
        }
        return finalize(failure(input, refusal), 'none', 'not_started');
    }
    let tasks = await deps.listOwnedInProgressTasks(input.teamName, input.workerName);
    if (!refusal) {
        const lateRefusal = await deps.refuseBeforeReservation?.(input);
        if (lateRefusal === 'refused_resources_held') {
            refusal = lateRefusal;
            tasks = await deps.listOwnedInProgressTasks(input.teamName, input.workerName);
        }
        else if (lateRefusal) {
            if (lateRefusal === 'worker_binary_attestation_failed') {
                try {
                    persistPhase('reserved', 'none', 'not_started');
                }
                catch (error) {
                    return finalize(failure(input, 'invalid_persisted_state', error instanceof Error ? error.message : String(error)), 'none', 'not_started');
                }
            }
            return finalize(failure(input, lateRefusal), 'none', 'not_started');
        }
    }
    if (refusal === 'refused_resources_held') {
        // Settle a known refusal without letting checkpoint validity defer or strand its pane and claims.
        const pane = await deps.spawnGatedPane(input, { cleanupOnly: true });
        if (!pane.ok && pane.error === 'worker_binary_attestation_failed') {
            const released = await releaseClaimTasks(tasks);
            if (released)
                return finalize(released, 'reserved', 'not_started');
            try {
                persistPhase('reserved', 'none', 'not_started');
            }
            catch (error) {
                return finalize(failure(input, 'invalid_persisted_state', error instanceof Error ? error.message : String(error)), 'none', 'not_started');
            }
            return finalize(failure(input, pane.error), 'none', 'not_started');
        }
        if (!pane.ok)
            return finalize(failure(input, pane.error), tasks.length ? 'reserved' : 'none', 'not_started');
        return finalize(failure(input, 'worker_cleanup_incomplete'), tasks.length ? 'reserved' : 'none', 'not_started');
    }
    // The idle branch is deliberately neutral: no checkpoint, reservation, or adoption.
    if (tasks.length === 0)
        persistPhase('reserved', 'none', 'not_started');
    const checks = await Promise.all(tasks.map(task => deps.validateCheckpoint(input.teamName, task)));
    const rejected = checks.find((check) => !check.ok);
    if (rejected)
        return finalize(failure(input, rejected.error), 'selected', 'not_started');
    persistPhase('reserved', tasks.length ? 'selected' : 'none', 'not_started');
    const adoptionTokenHash = createHash('sha256').update(input.adoptionToken).digest('hex');
    const sequences = {};
    for (const task of tasks) {
        const result = await deps.requeue(input, task.id, adoptionTokenHash);
        if (!result.ok)
            return finalize(failure(input, result.error, undefined, Object.keys(sequences).length > 0), 'reserved', 'not_started');
        sequences[task.id] = result.sequence;
        try {
            persistPhase('requeued', 'reserved', 'not_started');
        }
        catch (error) {
            return finalize(failure(input, 'invalid_persisted_state', error instanceof Error ? error.message : String(error), true), 'reserved', 'not_started');
        }
    }
    const pane = await deps.spawnGatedPane(input);
    if (!pane.ok && pane.error === 'worker_binary_attestation_failed') {
        // The refused binary never ran and its pane is settled. The reservations go back to the queue, where claims can take them again; the refusal is then final, since nothing is left to wait for.
        const released = await releaseClaimTasks(tasks);
        if (released)
            return finalize(released, 'reserved', 'not_started');
        try {
            persistPhase('reserved', 'none', 'not_started');
        }
        catch (error) {
            return finalize(failure(input, 'invalid_persisted_state', error instanceof Error ? error.message : String(error)), 'none', 'not_started');
        }
        return finalize(failure(input, pane.error), 'none', 'not_started');
    }
    if (!pane.ok)
        return finalize(failure(input, pane.error, undefined, Object.keys(sequences).length > 0), tasks.length ? 'reserved' : 'none', 'not_started');
    if (!pane.paneId.trim())
        return finalize(failure(input, 'spawn_failed', undefined, Object.keys(sequences).length > 0), tasks.length ? 'reserved' : 'none', 'not_started');
    let persisted;
    if (pane.committed) {
        persisted = { stateRevision: pane.stateRevision ?? 0, manifestSync: pane.manifestSync ?? 'repair_required' };
    }
    else {
        try {
            persisted = await deps.persistActive(input, pane.paneId);
        }
        catch (error) {
            await deps.killAttemptPane(pane.paneAttemptId);
            return finalize(failure(input, 'config_commit_failed', error instanceof Error ? error.message : String(error), Object.keys(sequences).length > 0), tasks.length ? 'reserved' : 'none', 'not_started');
        }
    }
    if (persisted.manifestSync !== 'synced') {
        return finalize({ ...failure(input, 'config_commit_failed', 'Replacement config committed but manifest projection requires repair.'), outcome: 'commit_unknown' }, tasks.length ? 'reserved' : 'none', tasks.length ? 'pending' : 'not_started');
    }
    const activated = await deps.activatePane(input, pane.paneAttemptId);
    if (!activated.ok) {
        return finalize({ ...failure(input, activated.error), outcome: 'commit_unknown', message: 'Replacement was committed but activation remains pending.' }, tasks.length ? 'reserved' : 'none', tasks.length ? 'pending' : 'not_started');
    }
    persistPhase('ready', tasks.length ? 'reserved' : 'none', tasks.length ? 'pending' : 'not_started');
    let continuations = [];
    if (tasks.length) {
        const adopted = await deps.adoptAll(input, { recoveryId: input.recoveryId, requestId: input.requestId, replacementGeneration: input.replacementGeneration, adoptionToken: input.adoptionToken }, tasks.map(task => task.id));
        if (!adopted.ok) {
            return finalize({ ...failure(input, adopted.error), outcome: 'commit_unknown', message: 'Replacement was committed but continuation adoption remains pending.' }, 'reserved', 'pending');
        }
        continuations = adopted.continuations;
        persistPhase('adopted', 'adopted', 'adopted');
    }
    const services = await deps.repairServices(input);
    if (services === 'synced') {
        await deps.writeRun(input, pane.paneAttemptId, continuations);
    }
    else {
        persistPhase('services_pending', tasks.length ? 'adopted' : 'none', tasks.length ? 'adopted' : 'not_started', 'repair_required');
    }
    const result = { outcome: 'recovered', committed: true, oldPaneId: input.originalPaneId, newPaneId: pane.paneId, requeuedTaskIds: tasks.map(task => task.id), continuationSequenceByTask: sequences, stateRevision: persisted.stateRevision, activation: services === 'synced' ? 'active' : 'services_pending', manifestSync: persisted.manifestSync, servicesSync: services, warnings: services === 'synced' ? [] : ['services_pending'], requestId: input.requestId, recoveryId: input.recoveryId, teamName: input.teamName, workerName: input.workerName, updatedAt: new Date().toISOString() };
    return finalize(result, tasks.length ? 'adopted' : 'none', tasks.length ? 'adopted' : 'not_started', services);
}
