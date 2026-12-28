/**
 * `omc memory utility [--json]` through the CLI registration (buildProgram): no data, a row after a recorded
 * observation, --json, a stored copy that is stale, foreign or corrupt, and a start from a subdirectory.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { appendObservation } from '../../../lib/memory-utility/observations.js';
import { projectionPath, rebuildProjection } from '../../../lib/memory-utility/projection.js';
import { reducerIdentity } from '../../../lib/memory-utility/reducer.js';
import { OBSERVATION_SCHEMA, PROJECTION_SCHEMA, type UtilityObservation } from '../../../lib/memory-utility/types.js';

const NO_DATA = 'No memory utility conclusions. Observations are recorded only with OMC_MEMORY_UTILITY=1.';
const DEPLOY_LINE = 'item:wiki:deploy harmful utility=-0.8 confidence=0.9 evidence=owner_correction support=1 attenuated';

function harmfulOwnerRow(memoryId: string, id: string): UtilityObservation {
  return {
    schema: OBSERVATION_SCHEMA,
    observation_id: id,
    scope: 'item',
    memory_ids: [memoryId],
    label: 'harmful',
    evidence: 'owner_correction',
    created_at: '2026-12-18T10:00:00.000Z',
  };
}

async function runUtility(cwd: string, extra: string[] = []): Promise<{ lines: string[]; exitCode: unknown }> {
  // Each run needs a fresh Commander program, so the module graph is loaded again.
  vi.resetModules();
  const { buildProgram } = await import('../../index.js');
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  try {
    await buildProgram().parseAsync(['node', 'omc', 'memory', 'utility', ...extra]);
    return { lines, exitCode: exit.mock.calls[0]?.[0] };
  } finally {
    log.mockRestore();
    cwdSpy.mockRestore();
    exit.mockRestore();
  }
}

describe('omc memory utility (CLI registration)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), 'memory-utility-cli-'));
    // A git root keeps the state under the root itself; a non-git root would share $HOME/.omc.
    execFileSync('git', ['init', '-q'], { cwd: root });
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('says there is no conclusion before any observation is recorded', async () => {
    const result = await runUtility(root);

    expect(result.lines).toEqual([NO_DATA]);
    expect(result.exitCode).toBe(0);
  });

  it('prints one line for the item of a recorded observation', async () => {
    appendObservation(root, harmfulOwnerRow('wiki:deploy', 'o1'));
    const result = await runUtility(root);

    expect(result.lines).toEqual([DEPLOY_LINE]);
    expect(result.exitCode).toBe(0);
  });

  it('prints the projection as JSON, reduced from the rows, with the reducer identity', async () => {
    appendObservation(root, harmfulOwnerRow('wiki:deploy', 'o1'));
    const result = await runUtility(root, ['--json']);
    const projection = JSON.parse(result.lines.join('\n')) as { schema: string; reducer_identity: string; subjects: Array<{ key: string }> };

    expect(result.exitCode).toBe(0);
    expect(projection.schema).toBe(PROJECTION_SCHEMA);
    expect(projection.reducer_identity).toBe(reducerIdentity());
    expect(projection.subjects.map(subject => subject.key)).toEqual(['item:wiki:deploy']);
  });

  it('reads the rows, not a stored copy that is older, foreign or corrupt', async () => {
    appendObservation(root, harmfulOwnerRow('wiki:deploy', 'o1'));
    rebuildProjection(root);
    appendObservation(root, harmfulOwnerRow('wiki:other', 'o2'));
    const path = projectionPath(root);

    // Older: the copy predates the second row.
    expect((await runUtility(root)).lines).toEqual([
      DEPLOY_LINE,
      'item:wiki:other harmful utility=-0.8 confidence=0.9 evidence=owner_correction support=1 attenuated',
    ]);

    // Foreign: written by another reducer.
    writeFileSync(path, JSON.stringify({ schema: PROJECTION_SCHEMA, reducer_identity: 'another-reducer', review_required: false, subjects: [] }));
    expect((await runUtility(root)).lines).toHaveLength(2);

    // Corrupt.
    writeFileSync(path, '{ not json');
    expect((await runUtility(root)).lines).toHaveLength(2);
  });

  it('reads the utility data of the git root from a subdirectory, where the hooks write it', async () => {
    const sub = join(root, 'paczka', 'modul');
    mkdirSync(sub, { recursive: true });
    appendObservation(root, harmfulOwnerRow('wiki:deploy', 'o1'));

    expect((await runUtility(sub)).lines).toEqual([DEPLOY_LINE]);
    expect((await runUtility(root)).lines).toEqual([DEPLOY_LINE]);
  });
});
