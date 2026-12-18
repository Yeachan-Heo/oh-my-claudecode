/**
 * `omc policy check`: exit codes 0 clean, 1 findings, 2 error. Every test builds its own repository under a temp root.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPolicyCommand, policyCheckCommand, policyCompareCommand } from '../policy.js';

let root = '';
let logged: string[] = [];

function writePolicy(text: string): void {
  mkdirSync(join(root, '.omc'), { recursive: true });
  writeFileSync(join(root, '.omc', 'policy.jsonc'), text);
}

function writeRepoFile(relPath: string, content: unknown): void {
  mkdirSync(join(root, relPath, '..'), { recursive: true });
  writeFileSync(join(root, relPath), JSON.stringify(content));
}

function check(json = false): number {
  // The evidence paths point into the temporary root, so the real home and managed directories are never read.
  return policyCheckCommand({
    cwd: root,
    json,
    evidence: {
      claudeConfigDir: join(root, 'claude'),
      managedRoot: join(root, 'managed'),
      claudeJsonPath: join(root, '.claude.json'),
    },
  });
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

describe('omc policy check, configuration evidence', () => {
  it('exits 1 with the MCP denial and its fix hint when a denied server is in .mcp.json', () => {
    writePolicy('{ "mcp": { "servers": { "deny": ["untrusted"] } } }');
    writeRepoFile('.mcp.json', { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    expect(check(true)).toBe(1);
    const report = JSON.parse(logged.join('\n'));
    expect(report.findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/mcp-denied-server',
        ocPath: expect.stringContaining('mcpServers.untrusted'),
        fixHint: expect.any(String),
      }),
    ]);
    expect(report.findings[0].fixHint).not.toBe('');
  });

  it('exits 0 for the same policy when no denied server is configured', () => {
    writePolicy('{ "mcp": { "servers": { "deny": ["untrusted"] } } }');
    writeRepoFile('.mcp.json', { mcpServers: { docs: { command: 'docs' } } });
    expect(check()).toBe(0);
  });
});

describe('omc policy command line', () => {
  it('exits 2 for an unknown option', async () => {
    const command = buildPolicyCommand();
    await expect(command.parseAsync(['check', '--bogus'], { from: 'user' })).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe('omc policy compare', () => {
  function compare(base: string, file?: string): number {
    return policyCompareCommand({ cwd: root, base, file });
  }

  function writeFileAt(relPath: string, text: string): void {
    writeFileSync(join(root, relPath), text);
  }

  it('exits 1 with policy-conformance-weaker when the file allows a mode the base does not', () => {
    writeFileAt('base.jsonc', '{ "permissions": { "allowModes": ["default"] } }');
    writePolicy('{ "permissions": { "allowModes": ["default", "acceptEdits"] } }');
    expect(compare('base.jsonc')).toBe(1);
    expect(logged.join('\n')).toContain('policy/policy-conformance-weaker');
  });

  it('exits 1 for a policy file that does not parse as a valid policy', () => {
    writeFileAt('base.jsonc', '{ "permissions": { "allowModes": ["default"] } }');
    writePolicy('{ "chanels": {} }');
    expect(compare('base.jsonc')).toBe(1);
    expect(logged.join('\n')).toContain('policy/policy-jsonc-invalid');
  });

  it('exits 0 when the file is at least as strict as the base', () => {
    writeFileAt('base.jsonc', '{ "permissions": { "allowModes": ["default", "plan"] } }');
    writePolicy('{ "permissions": { "allowModes": ["plan"] } }');
    expect(compare('base.jsonc')).toBe(0);
  });

  it('exits 2 when the base policy is missing', () => {
    writePolicy('{ "permissions": { "allowModes": ["plan"] } }');
    expect(compare('no-such-base.jsonc')).toBe(2);
  });
});
