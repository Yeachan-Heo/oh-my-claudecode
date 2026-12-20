/**
 * `omc doctor policy`: a report of the findings of the policy file. It exits 0 with findings too, because it reports
 * drift and does not gate.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctorPolicyCommand } from '../doctor-policy.js';

let root = '';
let repo = '';
let logged: string[] = [];

function evidence() {
  return { claudeConfigDir: join(root, 'claude'), managedRoot: join(root, 'managed'), claudeJsonPath: join(root, '.claude.json') };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'doctor-policy-'));
  repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('omc doctor policy', () => {
  it('reports no-policy and exits 0 when the repository has no policy file', () => {
    expect(doctorPolicyCommand({ cwd: repo, json: true, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toEqual({ ok: true, status: 'no-policy' });
  });

  it('reports one finding and still exits 0', () => {
    mkdirSync(join(repo, '.omc'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'policy.jsonc'), '{ "chanels": {} }');
    expect(doctorPolicyCommand({ cwd: repo, json: true, evidence: evidence() })).toBe(0);
    const report = JSON.parse(logged.join('\n'));
    expect(report.ok).toBe(false);
    expect(report.status).toBe('findings');
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].checkId).toBe('policy/policy-jsonc-invalid');
  });

  it('prints the finding names in text mode', () => {
    mkdirSync(join(repo, '.omc'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'policy.jsonc'), '{ "chanels": {} }');
    expect(doctorPolicyCommand({ cwd: repo, evidence: evidence() })).toBe(0);
    expect(logged.join('\n')).toContain('policy/policy-jsonc-invalid');
  });
});
