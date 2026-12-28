// src/team/allocation-policy.ts

import type { TrustLevel } from './track-record.js';

/**
 * Task allocation policy for team worker assignment.
 *
 * Handles two distribution strategies:
 * - Uniform role pool: round-robin by current load (avoids piling on worker-1)
 * - Mixed roles: score by role match + load balancing
 */

export interface TaskAllocationInput {
  id: string;
  subject: string;
  description: string;
  /** Desired role hint (from role-router or explicit assignment) */
  role?: string;
  /** Task risk from `metadata.risk`; `critical` prefers a proven worker, `low` a tentative or operational one. */
  risk?: string;
}

/**
 * Declared capability of a worker (`.omc/team/profiles.json`). Keywords match the
 * task subject and description case-insensitively.
 */
export interface WorkerProfile {
  handles?: string[];
  does_not_handle?: string[];
  example_tasks?: string[];
  anti_examples?: string[];
}

export interface WorkerAllocationInput {
  name: string;
  role: string;
  currentLoad: number;
  profile?: WorkerProfile;
  /** Trust level from the team track record; absent when routing state is not loaded. */
  trust?: TrustLevel;
}

export interface AllocationResult {
  taskId: string;
  workerName: string;
  reason: string;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Allocate tasks to workers using role-aware load balancing.
 *
 * When all workers share the same role (uniform pool), tasks are distributed
 * round-robin ordered by current load so no single worker is overloaded.
 *
 * When the pool is mixed, tasks are scored by role match + load penalty.
 */
export function allocateTasksToWorkers(
  tasks: TaskAllocationInput[],
  workers: WorkerAllocationInput[]
): AllocationResult[] {
  if (tasks.length === 0 || workers.length === 0) return [];

  // Profiles or trust levels switch a uniform pool to point scoring, so they can separate equal workers.
  const scorePoints = !isUniformRolePool(workers)
    || workers.some(w => w.profile !== undefined || w.trust !== undefined);
  const results: AllocationResult[] = [];
  // Track in-flight assignments to keep load estimates current
  const loadMap = new Map<string, number>(workers.map(w => [w.name, w.currentLoad]));

  for (const task of tasks) {
    if (scorePoints) {
      const target = pickBestWorker(task, workers, loadMap);
      const profilePoints = profileScore(task, target.profile).toFixed(1);
      const noProvenWorker = task.risk === 'critical' && !workers.some(w => w.trust === 'proven')
        ? ', no_proven_worker'
        : '';
      results.push({
        taskId: task.id,
        workerName: target.name,
        reason: `role match (task.role=${task.role ?? 'any'}, worker.role=${target.role}, load=${loadMap.get(target.name)}, profile=${profilePoints}, trust=${target.trust ?? 'none'}${noProvenWorker})`,
      });
      loadMap.set(target.name, (loadMap.get(target.name) ?? 0) + 1);
    } else {
      const target = pickLeastLoaded(workers, loadMap);
      results.push({
        taskId: task.id,
        workerName: target.name,
        reason: `uniform pool round-robin (role=${target.role}, load=${loadMap.get(target.name)})`,
      });
      loadMap.set(target.name, (loadMap.get(target.name) ?? 0) + 1);
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Returns true when all workers share the same role.
 */
function isUniformRolePool(workers: WorkerAllocationInput[]): boolean {
  if (workers.length === 0) return true;
  const firstRole = workers[0].role;
  return workers.every(w => w.role === firstRole);
}

/**
 * Pick the worker with the lowest current load (ties broken by array order).
 */
function pickLeastLoaded(
  workers: WorkerAllocationInput[],
  loadMap: Map<string, number>
): WorkerAllocationInput {
  let best = workers[0];
  let bestLoad = loadMap.get(best.name) ?? 0;

  for (const w of workers) {
    const load = loadMap.get(w.name) ?? 0;
    if (load < bestLoad) {
      best = w;
      bestLoad = load;
    }
  }

  return best;
}

/**
 * Score each worker by role match + load penalty, pick the best.
 *
 * Scoring:
 * - Role exact match: +10
 * - No role hint on task (any worker acceptable): +5 base
 * - Load penalty: -2 per unit of current load
 *
 * Integer scores keep exact ties exact; fractional scores drift in floating point.
 */
function pickBestWorker(
  task: TaskAllocationInput,
  workers: WorkerAllocationInput[],
  loadMap: Map<string, number>
): WorkerAllocationInput {
  const scored = workers.map(w => {
    const load = loadMap.get(w.name) ?? 0;
    const roleScore = task.role
      ? w.role === task.role ? 10 : 0
      : 5; // no role hint — neutral
    const score = roleScore - load * 2 + profileScore(task, w.profile) + trustScore(task, w.trust);
    return { worker: w, score };
  });

  // Sort descending; stable tie-break by original array order (already stable in V8)
  scored.sort((a, b) => b.score - a.score);

  return scored[0].worker;
}

/** Critical tasks take a proven worker (+5); low-risk tasks take a tentative or operational one (+3). */
const CRITICAL_PROVEN_POINTS = 5;
const LOW_RISK_TRUSTED_POINTS = 3;

function trustScore(task: TaskAllocationInput, trust: TrustLevel | undefined): number {
  if (task.risk === 'critical') return trust === 'proven' ? CRITICAL_PROVEN_POINTS : 0;
  if (task.risk === 'low') {
    return trust === 'tentative' || trust === 'operational' ? LOW_RISK_TRUSTED_POINTS : 0;
  }
  return 0;
}

/** Each handled keyword found in the task adds 4 (capped at 8); each excluded keyword found subtracts 10. */
const HANDLES_POINTS_PER_HIT = 4;
const HANDLES_POINTS_CAP = 8;
const DOES_NOT_HANDLE_POINTS_PER_HIT = 10;

function profileScore(task: TaskAllocationInput, profile: WorkerProfile | undefined): number {
  if (!profile) return 0;
  const text = `${task.subject}\n${task.description}`.toLowerCase();
  const hits = (keywords: string[] | undefined): number =>
    (keywords ?? []).filter(keyword => keyword.trim() !== '' && text.includes(keyword.toLowerCase())).length;
  const handled = Math.min(HANDLES_POINTS_CAP, HANDLES_POINTS_PER_HIT * hits(profile.handles));
  return handled - DOES_NOT_HANDLE_POINTS_PER_HIT * hits(profile.does_not_handle);
}
