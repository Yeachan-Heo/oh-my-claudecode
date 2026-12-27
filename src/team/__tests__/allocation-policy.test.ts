import { describe, it, expect } from 'vitest';
import { allocateTasksToWorkers } from '../allocation-policy.js';
import type { TaskAllocationInput, WorkerAllocationInput } from '../allocation-policy.js';

function makeTask(id: string, role?: string): TaskAllocationInput {
  return { id, subject: `Task ${id}`, description: `Description for task ${id}`, role };
}

function makeWorker(name: string, role: string, currentLoad = 0): WorkerAllocationInput {
  return { name, role, currentLoad };
}

describe('allocation-policy', () => {
  describe('allocateTasksToWorkers', () => {
    it('returns empty array when no tasks', () => {
      const workers = [makeWorker('w1', 'executor')];
      expect(allocateTasksToWorkers([], workers)).toEqual([]);
    });

    it('returns empty array when no workers', () => {
      const tasks = [makeTask('t1')];
      expect(allocateTasksToWorkers(tasks, [])).toEqual([]);
    });

    describe('uniform role pool (round-robin)', () => {
      it('distributes 3 tasks evenly across 3 executor workers', () => {
        const tasks = [makeTask('t1'), makeTask('t2'), makeTask('t3')];
        const workers = [
          makeWorker('w1', 'executor'),
          makeWorker('w2', 'executor'),
          makeWorker('w3', 'executor'),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        expect(results).toHaveLength(3);

        const assignees = results.map(r => r.workerName);
        const uniqueAssignees = new Set(assignees);
        // Each of the 3 workers should get exactly 1 task
        expect(uniqueAssignees.size).toBe(3);
      });

      it('respects existing load in round-robin (assigns first to least loaded)', () => {
        const tasks = [makeTask('t1'), makeTask('t2')];
        const workers = [
          makeWorker('w1', 'executor', 3), // heavily loaded
          makeWorker('w2', 'executor', 0), // idle
          makeWorker('w3', 'executor', 1),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        // w2 (load=0) should get the first task
        expect(results[0].workerName).toBe('w2');
      });

      it('does not pile all tasks on worker-1 with equal load', () => {
        const tasks = [makeTask('t1'), makeTask('t2'), makeTask('t3'), makeTask('t4')];
        const workers = [
          makeWorker('w1', 'executor'),
          makeWorker('w2', 'executor'),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        expect(results).toHaveLength(4);

        const w1Count = results.filter(r => r.workerName === 'w1').length;
        const w2Count = results.filter(r => r.workerName === 'w2').length;
        // Should be spread 2/2
        expect(w1Count).toBe(2);
        expect(w2Count).toBe(2);
      });
    });

    describe('mixed role pool', () => {
      it('routes test task to test-engineer over executor', () => {
        const tasks = [makeTask('t1', 'test-engineer')];
        const workers = [
          makeWorker('w1', 'executor'),
          makeWorker('w2', 'test-engineer'),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        expect(results).toHaveLength(1);
        expect(results[0].workerName).toBe('w2');
      });

      it('routes implementation task to executor', () => {
        const tasks = [makeTask('t1', 'executor')];
        const workers = [
          makeWorker('w1', 'executor'),
          makeWorker('w2', 'test-engineer'),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        expect(results).toHaveLength(1);
        expect(results[0].workerName).toBe('w1');
      });

      it('distributes tasks with no role hint neutrally', () => {
        const tasks = [makeTask('t1'), makeTask('t2')]; // no role hint
        const workers = [
          makeWorker('w1', 'executor'),
          makeWorker('w2', 'test-engineer'),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        expect(results).toHaveLength(2);
        // Both workers should be used (load balancing distributes neutrally)
        const assignees = new Set(results.map(r => r.workerName));
        expect(assignees.size).toBe(2);
      });

      it('2 executors + 1 test-engineer: test task goes to test-engineer', () => {
        const tasks = [makeTask('t1', 'test-engineer')];
        const workers = [
          makeWorker('w1', 'executor'),
          makeWorker('w2', 'executor'),
          makeWorker('w3', 'test-engineer'),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        expect(results[0].workerName).toBe('w3');
      });

      it('prefers less-loaded worker of matching role', () => {
        const tasks = [makeTask('t1', 'executor')];
        const workers = [
          makeWorker('w1', 'executor', 5),  // loaded
          makeWorker('w2', 'executor', 0),  // idle
          makeWorker('w3', 'test-engineer', 0),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        expect(results[0].workerName).toBe('w2');
      });

      it('breaks an exact score tie by array order, with no role preference (integer scores keep the tie exact)', () => {
        // Both workers score exactly -2 with integer scores:
        // w1 = 10 - 6 * 2, w2 = 0 - 1 * 2.
        const tasks = [makeTask('t1', 'executor')];
        const workers = [
          makeWorker('w1', 'executor', 6),
          makeWorker('w2', 'test-engineer', 1),
        ];

        const results = allocateTasksToWorkers(tasks, workers);
        expect(results[0].workerName).toBe('w1');

        // Reversed order: the first worker wins the tie even though it does not match the role.
        // A role-based tie-break would pick w1 here and fail this check.
        const reversed = allocateTasksToWorkers(tasks, [workers[1], workers[0]]);
        expect(reversed[0].workerName).toBe('w2');
      });
    });

    describe('worker profiles', () => {
      it('routes by handled keywords in a uniform pool when profiles exist', () => {
        const workers: WorkerAllocationInput[] = [
          { name: 'w1', role: 'executor', currentLoad: 0, profile: { handles: ['css'] } },
          { name: 'w2', role: 'executor', currentLoad: 0, profile: { handles: ['sql'] } },
        ];

        const sql = allocateTasksToWorkers(
          [{ id: 't1', subject: 'fix sql migration', description: 'fix sql migration' }],
          workers,
        );
        expect(sql[0].workerName).toBe('w2');

        const css = allocateTasksToWorkers(
          [{ id: 't1', subject: 'css grid', description: 'css grid' }],
          workers,
        );
        expect(css[0].workerName).toBe('w1');
      });

      it('penalises a worker whose does_not_handle matches the task', () => {
        const workers: WorkerAllocationInput[] = [
          { name: 'w1', role: 'executor', currentLoad: 0, profile: { does_not_handle: ['sql'] } },
          { name: 'w2', role: 'executor', currentLoad: 0 },
        ];

        const results = allocateTasksToWorkers(
          [{ id: 't1', subject: 'fix sql migration', description: 'fix sql migration' }],
          workers,
        );
        expect(results[0].workerName).toBe('w2');
      });

      it('keeps sending two sql tasks to the worker that handles sql as load grows', () => {
        const workers: WorkerAllocationInput[] = [
          { name: 'w1', role: 'executor', currentLoad: 0, profile: { handles: ['sql'] } },
          { name: 'w2', role: 'executor', currentLoad: 0 },
        ];

        // Scores with the current weights: w1 = 5 + 4 = 9, then 5 - 2 + 4 = 7; w2 = 5 both times.
        const results = allocateTasksToWorkers(
          [
            { id: 't1', subject: 'fix sql migration', description: 'fix sql migration' },
            { id: 't2', subject: 'fix sql migration', description: 'fix sql migration' },
          ],
          workers,
        );
        expect(results.map(r => r.workerName)).toEqual(['w1', 'w1']);
      });
    });

    describe('trust routing', () => {
      const workers: WorkerAllocationInput[] = [
        { name: 'w1', role: 'executor', currentLoad: 0, trust: 'proven' },
        { name: 'w2', role: 'executor', currentLoad: 0, trust: 'tentative' },
      ];

      it('sends a critical task to the proven worker', () => {
        const results = allocateTasksToWorkers(
          [{ id: 't1', subject: 'Migrate schema', description: 'Migrate schema', risk: 'critical' }],
          workers,
        );
        expect(results[0].workerName).toBe('w1');
      });

      it('sends a critical task to the proven worker even when it stands second and carries load', () => {
        // Scores with the current weights: w1 tentative = 5; w2 proven = 5 - 2 + 5 = 8.
        const results = allocateTasksToWorkers(
          [{ id: 't1', subject: 'Migrate schema', description: 'Migrate schema', risk: 'critical' }],
          [
            { name: 'w1', role: 'executor', currentLoad: 0, trust: 'tentative' },
            { name: 'w2', role: 'executor', currentLoad: 1, trust: 'proven' },
          ],
        );
        expect(results[0].workerName).toBe('w2');
      });

      it('sends a low-risk task to the tentative worker', () => {
        const results = allocateTasksToWorkers(
          [{ id: 't1', subject: 'Rename label', description: 'Rename label', risk: 'low' }],
          workers,
        );
        expect(results[0].workerName).toBe('w2');
      });

      it('falls back to the best worker and names the gap when no worker is proven', () => {
        const unproven: WorkerAllocationInput[] = [
          { name: 'w1', role: 'executor', currentLoad: 0, trust: 'tentative' },
          { name: 'w2', role: 'executor', currentLoad: 0, trust: 'operational' },
        ];
        const results = allocateTasksToWorkers(
          [{ id: 't1', subject: 'Migrate schema', description: 'Migrate schema', risk: 'critical' }],
          unproven,
        );
        expect(results[0].workerName).toBe('w1');
        expect(results[0].reason).toContain('no_proven_worker');
      });
    });

    it('includes reason string in all results', () => {
      const tasks = [makeTask('t1'), makeTask('t2', 'executor')];
      const workers = [makeWorker('w1', 'executor'), makeWorker('w2', 'test-engineer')];

      const results = allocateTasksToWorkers(tasks, workers);
      for (const r of results) {
        expect(typeof r.reason).toBe('string');
        expect(r.reason.length).toBeGreaterThan(0);
      }
    });
  });
});
