/**
 * `omc policy check`: exit codes 0 clean, 1 findings, 2 error. Every test builds its own repository under a temp root.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPolicyCommand, policyCheckCommand } from '../policy.js';

let root = '';
let logged: string[] = [];

function writePolicy(text: string): void {
  mkdirSync(join(root, '.omc'), { recursive: true });
  writeFileSync(join(root, '.omc', 'policy.jsonc'), text);
}

function check(json = false): number {
  return policyCheckCommand({ cwd: root, json });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-check-'));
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

describe('omc policy check, policy file', () => {
  it('exits 1 and names the unknown key for a policy with the key chanels', () => {
    writePolicy('{ "chanels": {} }');
    expect(check()).toBe(1);
    expect(logged.join('\n')).toContain('policy/policy-jsonc-invalid');
    expect(logged.join('\n')).toContain('chanels');
  });

  it('prints the invalid finding as JSON with its check id', () => {
    writePolicy('{ "chanels": {} }');
    expect(check(true)).toBe(1);
    const report = JSON.parse(logged.join('\n'));
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([expect.objectContaining({ checkId: 'policy/policy-jsonc-invalid' })]);
  });

  it('exits 0 for a valid policy file', () => {
    writePolicy('{ "permissions": { "allowModes": ["default"] } }');
    expect(check()).toBe(0);
  });

  it('exits 2 when there is no policy file', () => {
    expect(check()).toBe(2);
  });
});

describe('omc policy command line', () => {
  it('exits 2 for an unknown option', async () => {
    const exits: number[] = [];
    const command = buildPolicyCommand((code) => {
      exits.push(code);
      throw new Error(`exit ${code}`);
    });
    await expect(command.parseAsync(['check', '--bogus'], { from: 'user' })).rejects.toThrow('exit 2');
    expect(exits).toEqual([2]);
  });
});
