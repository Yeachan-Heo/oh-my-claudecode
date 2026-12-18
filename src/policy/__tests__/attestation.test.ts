/**
 * The attestation of a policy state: four hashes over the policy text, the evidence, the findings and their sum.
 * The check time is not part of any hash.
 */

import { describe, expect, it } from 'vitest';
import { attestPolicy } from '../attestation.js';
import type { PolicyEvidence } from '../evidence.js';

function evidenceWith(mode: string, file = '/repo/.claude/settings.local.json'): PolicyEvidence {
  return {
    cwd: '/repo',
    settings: [{ label: 'settings.local', file, data: { permissions: { defaultMode: mode } } }],
    mcpServers: [],
  };
}

const POLICY_TEXT = '{ "permissions": { "allowModes": ["default"] } }';

describe('policy attestation', () => {
  it('gives the same hashes for the same policy, evidence and findings', () => {
    const first = attestPolicy({ policyText: POLICY_TEXT, evidence: evidenceWith('default'), findings: [] });
    const second = attestPolicy({ policyText: POLICY_TEXT, evidence: evidenceWith('default'), findings: [] });
    expect(second).toEqual(first);
  });

  it('changes the evidence and attestation hashes when a setting changes, and keeps the policy hash', () => {
    const before = attestPolicy({ policyText: POLICY_TEXT, evidence: evidenceWith('default'), findings: [] });
    const after = attestPolicy({ policyText: POLICY_TEXT, evidence: evidenceWith('bypassPermissions'), findings: [] });
    expect(after.policyHash).toBe(before.policyHash);
    expect(after.evidenceHash).not.toBe(before.evidenceHash);
    expect(after.attestationHash).not.toBe(before.attestationHash);
  });

  it('does not depend on the file a setting was read from', () => {
    const local = attestPolicy({ policyText: POLICY_TEXT, evidence: evidenceWith('default'), findings: [] });
    const moved = attestPolicy({
      policyText: POLICY_TEXT,
      evidence: evidenceWith('default', '/elsewhere/settings.local.json'),
      findings: [],
    });
    expect(moved).toEqual(local);
  });

  it('changes the findings hash when a finding appears', () => {
    const clean = attestPolicy({ policyText: POLICY_TEXT, evidence: evidenceWith('default'), findings: [] });
    const dirty = attestPolicy({
      policyText: POLICY_TEXT,
      evidence: evidenceWith('default'),
      findings: [{ checkId: 'policy/permissions-mode-unapproved', ocPath: 'settings.local:permissions.defaultMode', message: 'm', fixHint: 'f' }],
    });
    expect(dirty.findingsHash).not.toBe(clean.findingsHash);
    expect(dirty.attestationHash).not.toBe(clean.attestationHash);
  });

  it('hashes the policy text as written', () => {
    const attestation = attestPolicy({ policyText: '', evidence: { cwd: '/repo', settings: [], mcpServers: [] }, findings: [] });
    expect(attestation.policyHash).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});
