/**
 * `omc doctor conflicts` with OMC_POLICY=1: the findings of the policy file join the report, and a file that cannot be
 * read counts as a conflict too. Without the switch the report has no policy field and the policy file is not read.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatReport, runConflictCheck } from '../doctor-conflicts.js';

let root = '';
let repo = '';
let policyFile = '';
let savedSwitch: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(homedir(), 'doctor-conflicts-policy-'));
  repo = join(root, 'repo');
  mkdirSync(join(repo, '.omc'), { recursive: true });
  policyFile = join(repo, '.omc', 'policy.jsonc');
  writeFileSync(policyFile, '{}');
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

/** A policy file that exists but cannot be read as a file. */
function makeUnreadablePolicy(): void {
  rmSync(policyFile, { force: true });
  mkdirSync(policyFile);
}

describe('omc doctor conflicts with OMC_POLICY', () => {
  it('counts a policy finding as a conflict when the switch is 1, and a clean policy of the same repo is not one', () => {
    process.env.OMC_POLICY = '1';
    const clean = runConflictCheck();
    expect(clean.policy?.findings).toEqual([]);
    expect(clean.hasConflicts).toBe(false);

    writeFileSync(policyFile, '{ "sandbox": { "requireEnabled": true } }');
    const report = runConflictCheck();
    expect(report.policy?.findings.map((finding) => finding.checkId)).toEqual(['policy/sandbox-disabled']);
    expect(report.hasConflicts).toBe(true);
  });

  it('reports a directory without a policy file as missing, not as a clean policy', () => {
    process.env.OMC_POLICY = '1';
    rmSync(policyFile);
    const report = runConflictCheck();
    expect(report.policy).toEqual({ findings: [], missing: true });
    expect(report.hasConflicts).toBe(false);
    expect(formatReport(report, false)).toContain('nothing was checked');
    expect(formatReport(report, false)).not.toContain('No policy findings');
  });

  it('does not read the policy file without the switch: an unreadable file gives no policy field and no conflict', () => {
    delete process.env.OMC_POLICY;
    makeUnreadablePolicy();
    const report = runConflictCheck();
    expect(report).not.toHaveProperty('policy');
    expect(report.hasConflicts).toBe(false);
  });

  it('counts a policy file that cannot be read as a conflict with its error when the switch is 1', () => {
    process.env.OMC_POLICY = '1';
    makeUnreadablePolicy();
    const report = runConflictCheck();
    expect(report.policy?.error).toEqual(expect.any(String));
    expect(report.policy?.findings).toEqual([]);
    expect(report.hasConflicts).toBe(true);
  });
});
