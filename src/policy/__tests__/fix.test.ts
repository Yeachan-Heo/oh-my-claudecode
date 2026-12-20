/**
 * `omc policy fix` planning: only narrowing repairs, each written to .claude/settings.local.json. A finding without an
 * automatic repair stays a manual finding with its hint.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyFixChanges, planFixes } from '../fix.js';
import { collectEvidence } from '../evidence.js';
import { checkPolicy } from '../check.js';
import type { PolicyDocument } from '../schema.js';

let root = '';
let cwd = '';
let configDir = '';
let managed = '';
let claudeJson = '';

const SECURITY_OFF = {
  restrictToolPaths: false,
  pythonSandbox: false,
  disableProjectSkills: false,
  disableAutoUpdate: false,
  hardMaxIterations: 500,
  disableRemoteMcp: false,
  disableExternalLLM: false,
};

function write(file: string, content: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(content));
}

function plan(policy: PolicyDocument) {
  const evidence = collectEvidence({ cwd, claudeConfigDir: configDir, managedRoot: managed, claudeJsonPath: claudeJson });
  const findings = checkPolicy(policy, evidence, { security: () => SECURITY_OFF });
  return planFixes(policy, findings, evidence);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-fix-'));
  cwd = join(root, 'repo');
  configDir = join(root, 'claude');
  managed = join(root, 'managed');
  claudeJson = join(root, '.claude.json');
  mkdirSync(cwd);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('policy fix planning', () => {
  it('disables a denied project server in settings.local.json through disabledMcpjsonServers', () => {
    write(join(cwd, '.mcp.json'), { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    const result = plan({ mcp: { servers: { deny: ['untrusted'] } } });
    expect(result.changes).toEqual([{ op: 'addToList', path: ['disabledMcpjsonServers'], values: ['untrusted'] }]);
    expect(result.manual).toEqual([]);
  });

  it('leaves a permission mode set by managed settings to the user, because a local file cannot override it', () => {
    write(join(managed, 'managed-settings.json'), { permissions: { defaultMode: 'bypassPermissions' } });
    const result = plan({ permissions: { allowModes: ['default'] } });
    expect(result.changes).toEqual([]);
    expect(result.manual.map((finding) => finding.ocPath)).toEqual(['settings.managed:permissions.defaultMode']);
  });

  it('gives no automatic mode repair for an empty allowModes list, and names the finding as manual', () => {
    write(join(cwd, '.claude', 'settings.local.json'), { permissions: { defaultMode: 'bypassPermissions' } });
    const result = plan({ permissions: { allowModes: [] } });
    expect(result.changes).toEqual([]);
    expect(result.manual.map((finding) => finding.checkId)).toEqual(['policy/permissions-mode-unapproved']);
  });

  it('never moves the mode to a wider approved one, and names the finding as manual', () => {
    write(join(cwd, '.claude', 'settings.local.json'), { permissions: { defaultMode: 'plan' } });
    const result = plan({ permissions: { allowModes: ['acceptEdits'] } });
    expect(result.changes).toEqual([]);
    expect(result.manual.map((finding) => finding.checkId)).toEqual(['policy/permissions-mode-unapproved']);
  });

  it('adds only the missing required deny rules to permissions.deny', () => {
    write(join(cwd, '.claude', 'settings.json'), { permissions: { deny: ['Bash(curl *)'] } });
    const result = plan({ permissions: { requireDeny: ['Bash(curl *)', 'Bash(rm -rf *)'] } });
    expect(result.changes).toEqual([{ op: 'addToList', path: ['permissions', 'deny'], values: ['Bash(rm -rf *)'] }]);
  });

  it('sets an unapproved permission mode to default when the policy allows it', () => {
    write(join(cwd, '.claude', 'settings.local.json'), { permissions: { defaultMode: 'bypassPermissions' } });
    const result = plan({ permissions: { allowModes: ['default', 'acceptEdits'] } });
    expect(result.changes).toEqual([{ op: 'set', path: ['permissions', 'defaultMode'], value: 'default' }]);
  });

  it('sets an unapproved permission mode to the first allowed mode when default is not allowed', () => {
    write(join(cwd, '.claude', 'settings.local.json'), { permissions: { defaultMode: 'bypassPermissions' } });
    const result = plan({ permissions: { allowModes: ['plan', 'acceptEdits'] } });
    expect(result.changes).toEqual([{ op: 'set', path: ['permissions', 'defaultMode'], value: 'plan' }]);
  });

  it('keeps a denied server from ~/.claude.json manual, with its hint', () => {
    write(claudeJson, { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    const result = plan({ mcp: { servers: { deny: ['untrusted'] } } });
    expect(result.changes).toEqual([]);
    expect(result.manual.map((finding) => finding.checkId)).toEqual(['policy/mcp-denied-server']);
    expect(result.manual[0].fixHint).not.toBe('');
  });

  it('keeps a plaintext secret manual', () => {
    write(join(cwd, '.claude', 'settings.json'), { env: { ANTHROPIC_API_KEY: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz' } });
    const result = plan({ env: { denyPlaintextSecrets: true } });
    expect(result.changes).toEqual([]);
    expect(result.manual.map((finding) => finding.checkId)).toEqual(['policy/env-plaintext-secret']);
  });
});

describe('policy fix application', () => {
  it('adds values to a list once and keeps every other key', () => {
    const settings = { theme: 'dark', disabledMcpjsonServers: ['docs'] };
    const next = applyFixChanges(settings, [{ op: 'addToList', path: ['disabledMcpjsonServers'], values: ['docs', 'untrusted'] }]);
    expect(next).toEqual({ theme: 'dark', disabledMcpjsonServers: ['docs', 'untrusted'] });
  });

  it('sets a nested value and creates the objects on the way', () => {
    expect(applyFixChanges({}, [{ op: 'set', path: ['permissions', 'defaultMode'], value: 'default' }])).toEqual({
      permissions: { defaultMode: 'default' },
    });
  });
});
