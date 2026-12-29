// Audit position D192-N1: the PRD scaffold written at ralph startup must load with the loader that ralph verify uses.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPrdScaffold } from '../../../scripts/lib/ralph-startup.mjs';
import { readPrdFromPath } from '../../hooks/ralph/prd.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's5967-n2-ralph-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('ralph startup PRD scaffold', () => {
  it('[D192-N1] the scaffold written at startup loads without error and keeps its branch name', () => {
    expect(createPrdScaffold(dir, 'session-1')).toBe(true);
    const loaded = readPrdFromPath(join(dir, 'prd.json'));
    expect(loaded.error).toBeUndefined();
    expect(loaded.prd?.branchName).toEqual(expect.any(String));
    expect(loaded.prd?.userStories).toHaveLength(1);
  });
});
