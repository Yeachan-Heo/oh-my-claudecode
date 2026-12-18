/**
 * `omc doctor conflicts` with OMC_POLICY=1: the findings of the policy file join the report. Without the switch the
 * report has no policy field and the policy file is not read.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runConflictCheck } from '../doctor-conflicts.js';

let root = '';
let repo = '';
let savedSwitch: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'doctor-conflicts-policy-'));
  repo = join(root, 'repo');
  mkdirSync(join(repo, '.omc'), { recursive: true });
  writeFileSync(join(repo, '.omc', 'policy.jsonc'), '{ "sandbox": { "requireEnabled": true } }');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  savedSwitch = process.env.OMC_POLICY;
  vi.spyOn(process, 'cwd').mockReturnValue(repo);
});

afterEach(() => {
  if (savedSwitch === undefined) delete process.env.OMC_POLICY;
  else process.env.OMC_POLICY = savedSwitch;
  delete process.env.CLAUDE_CONFIG_DIR;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('omc doctor conflicts with OMC_POLICY', () => {
  it('adds the one policy finding to the report and counts it as a conflict when the switch is 1', () => {
    process.env.OMC_POLICY = '1';
    const report = runConflictCheck();
    expect(report.policy?.findings).toHaveLength(1);
    expect(report.policy?.findings[0].checkId).toBe('policy/sandbox-disabled');
    expect(report.hasConflicts).toBe(true);
  });

  it('has no policy field without the switch', () => {
    delete process.env.OMC_POLICY;
    expect(runConflictCheck()).not.toHaveProperty('policy');
  });
});
