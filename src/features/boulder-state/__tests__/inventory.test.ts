import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import {
  archivePlan,
  listPlanInventory,
  PlanInventoryError,
  planHandoff,
  restorePlan,
} from '../inventory.js';

const OUTPUT_LIMIT_BYTES = 16384;
const NOW = Math.floor(Date.now() / 1000);

let dir: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;

// Outside a git checkout the ultragoal state root is the home directory, so HOME
// moves into the temp project: ultragoal plans then live at <dir>/.omc/ultragoal.
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'omc-plan-inventory-'));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  await rm(dir, { recursive: true, force: true });
});

async function writeAt(path: string, content: string, mtimeSeconds: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  await utimes(path, mtimeSeconds, mtimeSeconds);
}

function goalsJson(statuses: string[]): string {
  const stamp = '2026-12-01T00:00:00.000Z';
  return JSON.stringify({
    version: 1,
    createdAt: stamp,
    updatedAt: stamp,
    briefPath: '.omc/ultragoal/plans/u1/brief.md',
    goalsPath: '.omc/ultragoal/plans/u1/goals.json',
    ledgerPath: '.omc/ultragoal/plans/u1/ledger.jsonl',
    goals: statuses.map((status, index) => ({
      id: `G00${index + 1}`,
      title: `goal ${index + 1}`,
      objective: 'objective',
      status,
      attempt: 1,
      createdAt: stamp,
      updatedAt: stamp,
    })),
  });
}

async function seedScenario(): Promise<void> {
  await writeAt(join(dir, '.omc/plans/a.md'), '- [x] x\n- [ ] y\n', NOW - 3000);
  await writeAt(join(dir, '.omc/plans/b.md'), '- [x] z\n', NOW - 2000);
  await writeAt(
    join(dir, '.omc/boulder.json'),
    JSON.stringify({ active_plan: join(dir, '.omc/plans/a.md'), started_at: '', session_ids: [], plan_name: 'a', active: true, updatedAt: '' }),
    NOW - 1500,
  );
  await writeAt(join(dir, '.omc/ultragoal/plans/u1/goals.json'), goalsJson(['complete']), NOW - 1000);
}

describe('listPlanInventory', () => {
  it('lists planner and ultragoal plans newest first with pinned state and progress', async () => {
    await seedScenario();

    const inventory = await listPlanInventory(dir, {});

    expect(inventory.schema_version).toBe(1);
    expect(inventory.project).toBe(dir);
    expect(inventory.active_plan).toBe(join(dir, '.omc/plans/a.md'));
    expect(inventory.truncated).toBe(false);
    expect(inventory.candidates.map((candidate) => candidate.id)).toEqual(['u1', 'b', 'a']);
    expect(inventory.candidates.find((candidate) => candidate.id === 'a')).toMatchObject({
      kind: 'planner',
      path: '.omc/plans/a.md',
      status: 'open',
      checked: 1,
      total: 2,
      pinned: true,
    });
    expect(inventory.candidates.find((candidate) => candidate.id === 'b')).toMatchObject({
      kind: 'planner',
      status: 'complete',
      checked: 1,
      total: 1,
      pinned: false,
    });
    // The only ultragoal plan is the one the resolver selects, so it is pinned.
    expect(inventory.candidates.find((candidate) => candidate.id === 'u1')).toMatchObject({
      kind: 'ultragoal',
      path: '.omc/ultragoal/plans/u1',
      status: 'complete',
      checked: 1,
      total: 1,
      pinned: true,
    });
  });

  it('lists the legacy single-plan ultragoal layout as ultragoal:default', async () => {
    await writeAt(join(dir, '.omc/ultragoal/goals.json'), goalsJson(['pending']), NOW - 100);

    const inventory = await listPlanInventory(dir, {});

    expect(inventory.candidates).toEqual([
      expect.objectContaining({
        id: 'ultragoal:default',
        kind: 'ultragoal',
        path: '.omc/ultragoal/goals.json',
        status: 'open',
        checked: 0,
        total: 1,
        pinned: true,
      }),
    ]);
  });

  it('caps the default page at 20 candidates and reports truncation', async () => {
    for (let index = 0; index < 200; index += 1) {
      await writeAt(join(dir, `.omc/plans/plan-${String(index).padStart(3, '0')}.md`), '- [ ] x\n', NOW - index);
    }

    const inventory = await listPlanInventory(dir, {});

    expect(inventory.candidates).toHaveLength(20);
    expect(inventory.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(inventory))).toBeLessThanOrEqual(OUTPUT_LIMIT_BYTES);
  });

  it('pages with offset and clears truncation on the last page', async () => {
    for (let index = 0; index < 200; index += 1) {
      await writeAt(join(dir, `.omc/plans/plan-${String(index).padStart(3, '0')}.md`), '- [ ] x\n', NOW - index);
    }

    const last = await listPlanInventory(dir, { limit: 20, offset: 198 });

    expect(last.candidates.map((candidate) => candidate.id)).toEqual(['plan-198', 'plan-199']);
    expect(last.truncated).toBe(false);
  });

  it('drops trailing candidates so the output stays within 16384 bytes', async () => {
    const longName = 'x'.repeat(70);
    for (let index = 0; index < 100; index += 1) {
      await writeAt(join(dir, `.omc/plans/${longName}-${String(index).padStart(3, '0')}.md`), '- [ ] x\n', NOW - index);
    }

    const inventory = await listPlanInventory(dir, { limit: 100 });

    expect(inventory.candidates.length).toBeLessThan(100);
    expect(inventory.candidates.length).toBeGreaterThan(0);
    expect(inventory.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(inventory))).toBeLessThanOrEqual(OUTPUT_LIMIT_BYTES);
  });

  it('rejects limits outside 1 to 100', async () => {
    await expect(listPlanInventory(dir, { limit: 0 })).rejects.toBeInstanceOf(PlanInventoryError);
    await expect(listPlanInventory(dir, { limit: 101 })).rejects.toThrow(/limit/);
  });

  it('pins no ultragoal plan while several exist', async () => {
    await seedScenario();
    await writeAt(join(dir, '.omc/ultragoal/plans/u2/goals.json'), goalsJson(['complete']), NOW - 500);

    const inventory = await listPlanInventory(dir, {});

    expect(Object.fromEntries(inventory.candidates.filter((candidate) => candidate.kind === 'ultragoal').map((candidate) => [candidate.id, candidate.pinned]))).toEqual({ u1: false, u2: false });
  });

  it('lists ultragoal plans under OMC_STATE_DIR outside the project, and planner plans under the project', async () => {
    const state = `${dir}-central-state`;
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = state;
    try {
      await writeAt(join(dir, '.omc/plans/a.md'), '- [ ] x\n', NOW - 100);
      const omcRoot = getOmcRoot(dir);
      await writeAt(join(omcRoot, 'ultragoal/plans/c1/goals.json'), goalsJson(['pending']), NOW - 50);

      const inventory = await listPlanInventory(dir, {});

      expect(inventory.candidates.map((candidate) => [candidate.id, candidate.kind, candidate.path])).toEqual([
        ['c1', 'ultragoal', join(omcRoot, 'ultragoal/plans/c1')],
        ['a', 'planner', '.omc/plans/a.md'],
      ]);
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      await rm(state, { recursive: true, force: true });
    }
  });

  it('lists archived plans only when asked', async () => {
    await seedScenario();
    await archivePlan(dir, 'b', { yes: true });

    const active = await listPlanInventory(dir, {});
    const archived = await listPlanInventory(dir, { archived: true });

    expect(active.candidates.map((candidate) => candidate.id)).not.toContain('b');
    expect(archived.candidates.map((candidate) => candidate.id)).toEqual(['b']);
    expect(archived.candidates[0]).toMatchObject({ kind: 'planner', path: '.omc/plans/.archive/b.md', pinned: false });
  });

  it('lists an ultragoal plan with unreadable goals.json as unreadable and still lists the rest of the page', async () => {
    await seedScenario();
    await writeAt(join(dir, '.omc/ultragoal/plans/u3/goals.json'), '{not json', NOW - 200);

    const inventory = await listPlanInventory(dir, {});

    expect(inventory.candidates.find((candidate) => candidate.id === 'u3')).toMatchObject({
      kind: 'ultragoal',
      status: 'unreadable',
      checked: 0,
      total: 0,
    });
    expect(inventory.candidates.map((candidate) => candidate.id)).toEqual(expect.arrayContaining(['a', 'b', 'u1']));
  });

  it('lists an archived ultragoal plan only with archived:true, and keeps it off the active list', async () => {
    await seedScenario();
    await writeAt(join(dir, '.omc/ultragoal/plans/u2/goals.json'), goalsJson(['complete']), NOW - 500);
    await archivePlan(dir, 'u2', { yes: true });

    const archived = await listPlanInventory(dir, { archived: true });
    const active = await listPlanInventory(dir, {});

    expect(archived.candidates).toEqual([
      expect.objectContaining({
        id: 'u2',
        kind: 'ultragoal',
        path: '.omc/ultragoal/plans-archive/u2',
        status: 'complete',
        checked: 1,
        total: 1,
        pinned: false,
      }),
    ]);
    expect(active.candidates.map((candidate) => candidate.id)).not.toContain('u2');
  });

  it('names both kinds when a planner plan and an ultragoal plan share an id, and refuses to act on that id', async () => {
    await writeAt(join(dir, '.omc/plans/shared.md'), '- [ ] x\n', NOW - 100);
    await writeAt(join(dir, '.omc/ultragoal/plans/shared/goals.json'), goalsJson(['pending']), NOW - 50);

    const inventory = await listPlanInventory(dir, {});

    expect(inventory.candidates.filter((candidate) => candidate.id === 'shared').map((candidate) => candidate.kind).sort()).toEqual(['planner', 'ultragoal']);
    await expect(planHandoff(dir, 'shared')).rejects.toThrow(/names both a planner plan and an ultragoal plan/);
    await expect(archivePlan(dir, 'shared', { yes: false })).rejects.toThrow(/names both a planner plan and an ultragoal plan/);
  });

  it('pins the boulder active_plan when it is a relative path, whatever the boulder active flag says', async () => {
    await seedScenario();
    await writeAt(
      join(dir, '.omc/boulder.json'),
      JSON.stringify({ active_plan: '.omc/plans/b.md', started_at: '', session_ids: [], plan_name: 'b', active: false, updatedAt: '' }),
      NOW - 1500,
    );

    const inventory = await listPlanInventory(dir, {});

    expect(inventory.active_plan).toBe('.omc/plans/b.md');
    expect(inventory.candidates.find((candidate) => candidate.id === 'b')).toMatchObject({ pinned: true });
    await expect(archivePlan(dir, 'b', { yes: true })).rejects.toThrow(/pinned/);
  });

  it('lists a planner plan whose name fails the id pattern, and refuses to archive it by that id', async () => {
    await writeAt(join(dir, '.omc/plans/_draft.md'), '- [ ] x\n', NOW - 100);

    const inventory = await listPlanInventory(dir, {});

    expect(inventory.candidates.map((candidate) => candidate.id)).toContain('_draft');
    await expect(archivePlan(dir, '_draft', { yes: true })).rejects.toThrow(/Invalid plan id/);
    await expect(access(join(dir, '.omc/plans/_draft.md'))).resolves.toBeUndefined();
  });
});

describe('archivePlan and restorePlan', () => {
  it('previews an archive without --yes and moves the plan with --yes', async () => {
    await seedScenario();

    const preview = await archivePlan(dir, 'b', { yes: false });
    expect(preview).toMatchObject({ moved: false, destination: join(dir, '.omc/plans/.archive/b.md') });
    await expect(access(join(dir, '.omc/plans/b.md'))).resolves.toBeUndefined();

    const done = await archivePlan(dir, 'b', { yes: true });
    expect(done).toMatchObject({ moved: true, destination: join(dir, '.omc/plans/.archive/b.md') });
    await expect(access(join(dir, '.omc/plans/b.md'))).rejects.toThrow();
    await expect(access(join(dir, '.omc/plans/.archive/b.md'))).resolves.toBeUndefined();

    const restored = await restorePlan(dir, 'b', { yes: true });
    expect(restored).toMatchObject({ moved: true, destination: join(dir, '.omc/plans/b.md') });
    await expect(access(join(dir, '.omc/plans/b.md'))).resolves.toBeUndefined();
  });

  it('refuses to archive the sole ultragoal plan, which the resolver selects', async () => {
    await seedScenario();

    await expect(archivePlan(dir, 'u1', { yes: true })).rejects.toThrow(/pinned/);
    await expect(access(join(dir, '.omc/ultragoal/plans/u1/goals.json'))).resolves.toBeUndefined();
  });

  it('refuses to archive the legacy ultragoal:default plan, which fails the id pattern', async () => {
    await writeAt(join(dir, '.omc/ultragoal/goals.json'), goalsJson(['complete']), NOW - 100);

    await expect(archivePlan(dir, 'ultragoal:default', { yes: true })).rejects.toThrow(/Invalid plan id/);
    await expect(access(join(dir, '.omc/ultragoal/goals.json'))).resolves.toBeUndefined();
  });

  it('refuses to archive the pinned planner plan', async () => {
    await seedScenario();

    await expect(archivePlan(dir, 'a', { yes: true })).rejects.toThrow(/pinned/);
    await expect(access(join(dir, '.omc/plans/a.md'))).resolves.toBeUndefined();
  });

  it('archives an ultragoal plan directory when several ultragoal plans leave none selected', async () => {
    await seedScenario();
    await writeAt(join(dir, '.omc/ultragoal/plans/u2/goals.json'), goalsJson(['complete']), NOW - 500);

    const done = await archivePlan(dir, 'u2', { yes: true });

    expect(done).toMatchObject({ moved: true, destination: join(dir, '.omc/ultragoal/plans-archive/u2') });
    await expect(access(join(dir, '.omc/ultragoal/plans/u2'))).rejects.toThrow();
    await expect(access(join(dir, '.omc/ultragoal/plans-archive/u2/goals.json'))).resolves.toBeUndefined();

    await restorePlan(dir, 'u2', { yes: true });
    await expect(access(join(dir, '.omc/ultragoal/plans/u2/goals.json'))).resolves.toBeUndefined();
  });

  it('refuses to restore over an existing plan', async () => {
    await seedScenario();
    await archivePlan(dir, 'b', { yes: true });
    await writeAt(join(dir, '.omc/plans/b.md'), '- [ ] new\n', NOW);

    await expect(restorePlan(dir, 'b', { yes: true })).rejects.toThrow(/Refusing to overwrite/);
    await expect(access(join(dir, '.omc/plans/.archive/b.md'))).resolves.toBeUndefined();
  });

  it('rejects plan ids that do not match the ultragoal id pattern', async () => {
    await seedScenario();

    await expect(archivePlan(dir, '../a', { yes: true })).rejects.toThrow(/Invalid plan id/);
    await expect(archivePlan(dir, 'missing', { yes: true })).rejects.toThrow(/Unknown plan/);
  });
});

describe('planHandoff', () => {
  it('prints the assignment block for a planner plan', async () => {
    await seedScenario();

    const text = await planHandoff(dir, 'a');

    expect(text).toContain(`Project: ${dir}`);
    expect(text).toContain('Assigned plan: a (planner)');
    expect(text).toContain(`Planning files: ${join(dir, '.omc/plans/a.md')}`);
    expect(text).toContain('Write scope:');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
  });

  it('lists the ultragoal plan files for an ultragoal plan', async () => {
    await seedScenario();

    const text = await planHandoff(dir, 'u1');

    expect(text).toContain('Assigned plan: u1 (ultragoal)');
    expect(text).toContain(join(dir, '.omc/ultragoal/plans/u1/goals.json'));
    expect(text).toContain(join(dir, '.omc/ultragoal/plans/u1/ledger.jsonl'));
  });

  it('rejects an unknown plan id', async () => {
    await seedScenario();

    await expect(planHandoff(dir, 'missing')).rejects.toThrow(/Unknown plan/);
  });
});
