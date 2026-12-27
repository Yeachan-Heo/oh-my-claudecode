/**
 * `omc policy check`: exit codes 0 clean, 1 findings, 2 error. Every test builds its own repository under a temp root.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPolicyCommand, policyAcceptCommand, policyCheckCommand, policyCompareCommand, policyFixCommand, policyWatchCommand } from '../policy.js';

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

describe('omc policy accept and watch', () => {
  const POLICY = '{ "permissions": { "allowModes": ["default", "acceptEdits"] } }';

  function evidence() {
    return { claudeConfigDir: join(root, 'claude'), managedRoot: join(root, 'managed'), claudeJsonPath: join(root, '.claude.json') };
  }

  function accepted(): Record<string, unknown> {
    return JSON.parse(readFileSync(join(root, '.omc', 'policy-accepted.json'), 'utf8'));
  }

  it('accept writes the attestation of a clean policy state, with the check time', async () => {
    writePolicy(POLICY);
    expect(policyAcceptCommand({ cwd: root, evidence: evidence() })).toBe(0);
    const state = accepted();
    expect(state).toEqual(
      expect.objectContaining({
        policyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        evidenceHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        findingsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        attestationHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        checkedAt: expect.any(String),
      }),
    );
  });

  it('accept refuses a policy state that has findings, and writes nothing', () => {
    writePolicy('{ "chanels": {} }');
    expect(policyAcceptCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(() => accepted()).toThrow();
  });

  it('watch --once exits 0 while the state is the accepted one', async () => {
    writePolicy(POLICY);
    policyAcceptCommand({ cwd: root, evidence: evidence() });
    expect(await policyWatchCommand({ cwd: root, once: true, evidence: evidence() })).toBe(0);
  });

  it('watch --once exits 1 with policy/attestation-hash-mismatch after a permission mode changes', async () => {
    writePolicy(POLICY);
    policyAcceptCommand({ cwd: root, evidence: evidence() });
    writeRepoFile('.claude/settings.local.json', { permissions: { defaultMode: 'bypassPermissions' } });
    expect(await policyWatchCommand({ cwd: root, once: true, evidence: evidence() })).toBe(1);
    expect(logged.join('\n')).toContain('policy/attestation-hash-mismatch');
  });

  it('a change of only the check time keeps the attestation', async () => {
    writePolicy(POLICY);
    policyAcceptCommand({ cwd: root, evidence: evidence() });
    const state = accepted();
    writeFileSync(join(root, '.omc', 'policy-accepted.json'), JSON.stringify({ ...state, checkedAt: '2000-01-01T00:00:00.000Z' }));
    expect(await policyWatchCommand({ cwd: root, once: true, evidence: evidence() })).toBe(0);
  });

  it('watch --once exits 2 when nothing has been accepted', async () => {
    writePolicy(POLICY);
    expect(await policyWatchCommand({ cwd: root, once: true, evidence: evidence() })).toBe(2);
  });

  it('watch prints a second, different drift that leaves the exit code at 1', async () => {
    writePolicy(POLICY);
    policyAcceptCommand({ cwd: root, evidence: evidence() });
    writeRepoFile('.claude/settings.local.json', { permissions: { defaultMode: 'bypassPermissions' } });
    const run = policyWatchCommand({ cwd: root, intervalMs: 10, evidence: evidence() });
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    writeRepoFile('.claude/settings.local.json', { permissions: { defaultMode: 'acceptEdits' } });
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    process.emit('SIGINT');
    expect(await run).toBe(130);
    expect(logged.filter((line) => line.includes('policy/attestation-hash-mismatch'))).toHaveLength(2);
  });

  it('watch stops on SIGTERM with 143 and leaves no SIGTERM listener behind', async () => {
    writePolicy(POLICY);
    policyAcceptCommand({ cwd: root, evidence: evidence() });
    const before = process.listenerCount('SIGTERM');
    const run = policyWatchCommand({ cwd: root, intervalMs: 60_000, evidence: evidence() });
    process.emit('SIGTERM');
    expect(await run).toBe(143);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('watch rejects an --interval-ms that is not a positive whole number, with exit 2', async () => {
    const saved = process.exitCode;
    await buildPolicyCommand().parseAsync(['watch', '--interval-ms', '0'], { from: 'user' });
    expect(process.exitCode).toBe(2);
    process.exitCode = saved;
    expect(logged.join('\n')).toContain('--interval-ms must be a positive whole number');
  });
});

describe('omc policy fix', () => {
  function evidence() {
    return { claudeConfigDir: join(root, 'claude'), managedRoot: join(root, 'managed'), claudeJsonPath: join(root, '.claude.json') };
  }

  it('dry run lists the change and writes nothing', () => {
    writePolicy('{ "mcp": { "servers": { "deny": ["untrusted"] } } }');
    writeRepoFile('.mcp.json', { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    expect(policyFixCommand({ cwd: root, apply: false, evidence: evidence() })).toBe(1);
    expect(existsSync(join(root, '.claude', 'settings.local.json'))).toBe(false);
    expect(logged.join('\n')).toContain('disabledMcpjsonServers');
  });

  it('dry run of a violation that only has automatic repairs does not print "no findings"', () => {
    writePolicy('{ "mcp": { "servers": { "deny": ["untrusted"] } } }');
    writeRepoFile('.mcp.json', { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    expect(policyFixCommand({ cwd: root, apply: false, evidence: evidence() })).toBe(1);
    expect(logged.join('\n')).toContain('disabledMcpjsonServers');
    expect(logged.join('\n')).not.toContain('policy: no findings');
  });

  it('apply writes settings.local.json, and a following check exits 0', () => {
    writePolicy('{ "mcp": { "servers": { "deny": ["untrusted"] } } }');
    writeRepoFile('.mcp.json', { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    expect(policyFixCommand({ cwd: root, apply: true, evidence: evidence() })).toBe(0);
    const local = JSON.parse(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8'));
    expect(local.disabledMcpjsonServers).toEqual(['untrusted']);
    expect(policyCheckCommand({ cwd: root, evidence: evidence() })).toBe(0);
  });

  it('apply leaves a denied server from ~/.claude.json to the user and writes nothing', () => {
    writePolicy('{ "mcp": { "servers": { "deny": ["untrusted"] } } }');
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ mcpServers: { untrusted: { command: 'run-untrusted' } } }));
    expect(policyFixCommand({ cwd: root, apply: true, evidence: evidence() })).toBe(1);
    expect(existsSync(join(root, '.claude', 'settings.local.json'))).toBe(false);
    expect(logged.join('\n')).toContain('policy/mcp-denied-server');
  });

  it('apply keeps the unrelated keys of an existing settings.local.json', () => {
    writePolicy('{ "mcp": { "servers": { "deny": ["untrusted"] } } }');
    writeRepoFile('.mcp.json', { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    writeRepoFile('.claude/settings.local.json', { env: { KEEP: '1' }, permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { 'x@m': true } });
    expect(policyFixCommand({ cwd: root, apply: true, evidence: evidence() })).toBe(0);
    const local = JSON.parse(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8'));
    expect(local).toEqual({
      env: { KEEP: '1' },
      permissions: { allow: ['Bash(ls)'] },
      enabledPlugins: { 'x@m': true },
      disabledMcpjsonServers: ['untrusted'],
    });
  });

  it('apply refuses a settings.local.json that is not a JSON object, with exit 2, and leaves it as it was', () => {
    writePolicy('{ "mcp": { "servers": { "deny": ["untrusted"] } } }');
    writeRepoFile('.mcp.json', { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    writeRepoFile('.claude/settings.local.json', ['not', 'an', 'object']);
    expect(policyFixCommand({ cwd: root, apply: true, evidence: evidence() })).toBe(2);
    expect(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8')).toBe(JSON.stringify(['not', 'an', 'object']));
  });
});

describe('omc policy check, OMC security switches', () => {
  it('reads the switches of the policy directory, not of the working directory', () => {
    writePolicy('{ "omc": { "requireSecurity": ["restrictToolPaths"] } }');
    writeRepoFile('.claude/omc.jsonc', { security: { restrictToolPaths: true } });
    expect(check()).toBe(0);
  });
});
