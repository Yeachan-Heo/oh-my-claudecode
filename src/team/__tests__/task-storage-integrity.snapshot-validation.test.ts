import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createTaskStorageFixture,
  restoreImportEnvironment,
  snapshot,
  teamName,
  teamRoot,
  timestamp,
} from './helpers/task-storage-integrity-fixture.js';
import { teamReadMonitorSnapshot, teamWriteMonitorSnapshot } from '../team-ops.js';
import type { TeamMonitorSnapshotState } from '../types.js';

describe('team task storage integrity', () => {
  let cwd: string;
  const fixture = createTaskStorageFixture((value) => { cwd = value; });
  beforeEach(fixture.beforeEach);
  afterEach(fixture.afterEach);

  const validWorkerActivity = { 'worker-1': { digest: 'digest-1', changed_at: timestamp, status: 'working' } };
  const invalidWorkerActivityCases: Array<[string, unknown]> = [
    ['an array', [validWorkerActivity['worker-1']]],
    ['text', 'worker-1'],
    ['null', null],
    ['a text entry', { 'worker-1': 'digest-1' }],
    ['a null entry', { 'worker-1': null }],
    ['an entry without digest', { 'worker-1': { changed_at: timestamp } }],
    ['an entry without changed_at', { 'worker-1': { digest: 'digest-1' } }],
    ['an entry with a numeric digest', { 'worker-1': { digest: 1, changed_at: timestamp } }],
    ['an entry with a numeric changed_at', { 'worker-1': { digest: 'digest-1', changed_at: 1 } }],
    ['an entry with a numeric status', { 'worker-1': { digest: 'digest-1', changed_at: timestamp, status: 1 } }],
    ['an entry with an object status', { 'worker-1': { digest: 'digest-1', changed_at: timestamp, status: {} } }],
    ['an entry with a null status', { 'worker-1': { digest: 'digest-1', changed_at: timestamp, status: null } }],
  ];

  function snapshotWithWorkerActivity(workerActivityByName: unknown): TeamMonitorSnapshotState {
    return { ...snapshot(), workerActivityByName } as unknown as TeamMonitorSnapshotState;
  }

  it('accepts a valid workerActivityByName entry on write and read', async () => {
    await teamWriteMonitorSnapshot(teamName, snapshotWithWorkerActivity(validWorkerActivity), cwd);

    await expect(teamReadMonitorSnapshot(teamName, cwd)).resolves.toMatchObject({
      workerActivityByName: validWorkerActivity,
    });
  });

  it('reads a snapshot file written without workerActivityByName', async () => {
    await mkdir(teamRoot(cwd), { recursive: true });
    await writeFile(join(teamRoot(cwd), 'monitor-snapshot.json'), JSON.stringify(snapshot()), 'utf8');

    const result = await teamReadMonitorSnapshot(teamName, cwd);
    expect(result).toMatchObject({ completedEventTaskIds: {} });
    expect(result).not.toHaveProperty('workerActivityByName');
  });

  it.each(invalidWorkerActivityCases)('reads a snapshot whose workerActivityByName is %s as null', async (_label, workerActivityByName) => {
    await mkdir(teamRoot(cwd), { recursive: true });
    const snapshotPath = join(teamRoot(cwd), 'monitor-snapshot.json');
    await writeFile(snapshotPath, JSON.stringify({ ...snapshot(), workerActivityByName }, null, 2), 'utf8');

    await expect(teamReadMonitorSnapshot(teamName, cwd)).resolves.toBeNull();
  });

  it.each(invalidWorkerActivityCases)('rejects a write whose workerActivityByName is %s and leaves the file byte-identical', async (_label, workerActivityByName) => {
    const snapshotPath = join(teamRoot(cwd), 'monitor-snapshot.json');
    await teamWriteMonitorSnapshot(teamName, snapshotWithWorkerActivity(validWorkerActivity), cwd);
    const before = await readFile(snapshotPath, 'utf8');

    await expect(teamWriteMonitorSnapshot(teamName, snapshotWithWorkerActivity(workerActivityByName), cwd))
      .rejects.toThrow(/^invalid_persisted_state:schema:.*monitor-snapshot\.json$/);
    expect(await readFile(snapshotPath, 'utf8')).toBe(before);
  });

  const validWorkerTurnBaseline = { 'worker-1': { task_id: '1', turn_count: 4 } };
  const invalidWorkerTurnBaselineCases: Array<[string, unknown]> = [
    ['an array', [validWorkerTurnBaseline['worker-1']]],
    ['null', null],
    ['a text entry', { 'worker-1': 'task-1' }],
    ['an entry without task_id', { 'worker-1': { turn_count: 4 } }],
    ['an entry without turn_count', { 'worker-1': { task_id: '1' } }],
    ['an entry with a null turn_count', { 'worker-1': { task_id: '1', turn_count: null } }],
  ];

  function snapshotWithWorkerTurnBaseline(workerTurnBaselineByName: unknown): TeamMonitorSnapshotState {
    return { ...snapshot(), workerTurnBaselineByName } as unknown as TeamMonitorSnapshotState;
  }

  it('accepts a valid workerTurnBaselineByName entry on write and read', async () => {
    await teamWriteMonitorSnapshot(teamName, snapshotWithWorkerTurnBaseline(validWorkerTurnBaseline), cwd);

    await expect(teamReadMonitorSnapshot(teamName, cwd)).resolves.toMatchObject({
      workerTurnBaselineByName: validWorkerTurnBaseline,
    });
  });

  it.each(invalidWorkerTurnBaselineCases)('reads a snapshot whose workerTurnBaselineByName is %s as null', async (_label, workerTurnBaselineByName) => {
    await mkdir(teamRoot(cwd), { recursive: true });
    const snapshotPath = join(teamRoot(cwd), 'monitor-snapshot.json');
    await writeFile(snapshotPath, JSON.stringify({ ...snapshot(), workerTurnBaselineByName }, null, 2), 'utf8');

    await expect(teamReadMonitorSnapshot(teamName, cwd)).resolves.toBeNull();
  });

  it.each([['NaN', NaN], ['Infinity', Infinity]] as Array<[string, number]>)('rejects a write whose workerTurnBaselineByName has a %s turn_count and leaves the file byte-identical', async (_label, turnCount) => {
    const snapshotPath = join(teamRoot(cwd), 'monitor-snapshot.json');
    await teamWriteMonitorSnapshot(teamName, snapshotWithWorkerTurnBaseline(validWorkerTurnBaseline), cwd);
    const before = await readFile(snapshotPath, 'utf8');

    await expect(teamWriteMonitorSnapshot(teamName, snapshotWithWorkerTurnBaseline({
      'worker-1': { task_id: '1', turn_count: turnCount },
    }), cwd)).rejects.toThrow(/^invalid_persisted_state:schema:.*monitor-snapshot\.json$/);
    expect(await readFile(snapshotPath, 'utf8')).toBe(before);
  });
});

afterAll(async () => {
  await restoreImportEnvironment();
});
