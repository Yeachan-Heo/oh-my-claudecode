/**
 * Scopes of the policy file: role and channel overlays that add to the global rules, the rule that a repeated field may
 * not be weaker than the global one, and the comparison of a policy with a base that has scopes.
 */

import { describe, expect, it } from 'vitest';
import type { SecurityConfig } from '../../lib/security-config.js';
import { checkPolicy } from '../check.js';
import type { PolicyEvidence } from '../evidence.js';
import { comparePolicyFiles, effectiveDocument } from '../scopes.js';
import { parsePolicy, type PolicyDocument } from '../schema.js';

const SECURITY_OFF: SecurityConfig = {
  restrictToolPaths: false,
  pythonSandbox: false,
  disableProjectSkills: false,
  disableAutoUpdate: false,
  hardMaxIterations: 500,
  disableRemoteMcp: false,
  disableExternalLLM: false,
};

const EMPTY_EVIDENCE: PolicyEvidence = { cwd: '/nonexistent-repo', settings: [], mcpServers: [] };

describe('policy file, scope validation', () => {
  it('accepts a role scope that narrows a list the policy already restricts', () => {
    const parsed = parsePolicy(
      JSON.stringify({
        permissions: { allowModes: ['default', 'plan'] },
        scopes: { readers: { roles: ['critic'], permissions: { allowModes: ['plan'] } } },
      }),
    );
    expect(parsed.findings).toEqual([]);
    expect(parsed.policy).not.toBeNull();
  });

  it('reports a repeated field in a scope that is weaker than the global one, at the scope field', () => {
    const parsed = parsePolicy(
      JSON.stringify({
        permissions: { allowModes: ['default', 'plan'] },
        scopes: { readers: { roles: ['critic'], permissions: { allowModes: ['default', 'plan', 'auto'] } } },
      }),
    );
    expect(parsed.policy).toBeNull();
    expect(parsed.findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/policy-jsonc-invalid',
        ocPath: 'policy.jsonc:scopes.readers.permissions.allowModes',
      }),
    ]);
    expect(parsed.findings[0].message).toContain('permissions.allowModes');
  });

  it('accepts a scope that adds one deny or require entry to the global lists, since those lists only grow', () => {
    const parsed = parsePolicy(
      JSON.stringify({
        permissions: { denyAllow: ['Bash(*)'], requireDeny: ['Read(.env)'] },
        team: { roleRouting: { denyProviders: ['codex'] } },
        scopes: {
          readers: {
            roles: ['critic'],
            permissions: { denyAllow: ['Write'], requireDeny: ['Edit'] },
            team: { roleRouting: { denyProviders: ['gemini'] } },
          },
        },
      }),
    );
    expect(parsed.findings).toEqual([]);
    expect(parsed.policy).not.toBeNull();
  });

  it('rejects a scope that turns off a flag the global policy requires, at the scope flag', () => {
    const parsed = parsePolicy(
      JSON.stringify({
        sandbox: { requireEnabled: true },
        scopes: { readers: { roles: ['critic'], sandbox: { requireEnabled: false } } },
      }),
    );
    expect(parsed.policy).toBeNull();
    expect(parsed.findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/policy-jsonc-invalid',
        ocPath: 'policy.jsonc:scopes.readers.sandbox.requireEnabled',
      }),
    ]);
  });

  it('accepts a role scope that narrows the profile list to read under guarded, since read is stricter', () => {
    const parsed = parsePolicy(
      JSON.stringify({
        team: { workers: { allowPermissionProfiles: ['guarded'] } },
        scopes: { readers: { roles: ['critic'], team: { workers: { allowPermissionProfiles: ['read'] } } } },
      }),
    );
    expect(parsed.findings).toEqual([]);
    expect(parsed.policy).not.toBeNull();
  });

  it('rejects a scope that names both roles and channels, or neither, or a section its selector does not cover', () => {
    const both = parsePolicy(JSON.stringify({ scopes: { s: { roles: ['critic'], channels: ['slack-bot'] } } }));
    const neither = parsePolicy(JSON.stringify({ scopes: { s: { permissions: { allowModes: ['plan'] } } } }));
    const roleIngress = parsePolicy(
      JSON.stringify({ scopes: { s: { roles: ['critic'], ingress: { reply: { requireAuthorizedUsers: true } } } } }),
    );
    const channelSandbox = parsePolicy(JSON.stringify({ scopes: { s: { channels: ['slack-bot'], sandbox: { requireEnabled: true } } } }));
    const unknownRole = parsePolicy(JSON.stringify({ scopes: { s: { roles: ['wizard'] } } }));
    for (const parsed of [both, neither, roleIngress, channelSandbox, unknownRole]) {
      expect(parsed.policy).toBeNull();
      expect(parsed.findings.length).toBeGreaterThan(0);
      expect(parsed.findings.every((finding) => finding.checkId === 'policy/policy-jsonc-invalid')).toBe(true);
    }
  });
});

describe('effective policy of a selector', () => {
  const POLICY: PolicyDocument = {
    permissions: { requireDeny: ['Read(.env)'], allowModes: ['default', 'plan'] },
    scopes: {
      readers: {
        roles: ['critic'],
        permissions: { requireDeny: ['Write(*)'], allowModes: ['plan'] },
        team: { workers: { allowPermissionProfiles: ['read'] } },
      },
      slack: { channels: ['slack-bot'], ingress: { reply: { requireAuthorizedUsers: true } } },
    },
  };

  it('adds the rules of a matching role scope to the global rules, and narrows its allow-list', () => {
    const critic = effectiveDocument(POLICY, { role: 'critic' });
    expect(critic.permissions?.requireDeny).toEqual(['Read(.env)', 'Write(*)']);
    expect(critic.permissions?.allowModes).toEqual(['plan']);
    expect(critic.team?.workers?.allowPermissionProfiles).toEqual(['read']);
  });

  it('leaves a role outside the scope, and a policy without a selector, on the global rules', () => {
    expect(effectiveDocument(POLICY, { role: 'executor' }).permissions).toEqual({
      requireDeny: ['Read(.env)'],
      allowModes: ['default', 'plan'],
    });
    expect(effectiveDocument(POLICY).permissions?.requireDeny).toEqual(['Read(.env)']);
    expect(effectiveDocument(POLICY).team).toBeUndefined();
  });

  it('applies a channel scope to its channel only', () => {
    expect(effectiveDocument(POLICY, { channel: 'slack-bot' }).ingress?.reply?.requireAuthorizedUsers).toBe(true);
    expect(effectiveDocument(POLICY, { channel: 'discord-bot' }).ingress).toBeUndefined();
  });

  it('intersects the allow-lists of two scopes of one role, keeping the stricter profile', () => {
    const policy: PolicyDocument = {
      scopes: {
        first: { roles: ['critic'], team: { workers: { allowPermissionProfiles: ['guarded', 'read'] } } },
        second: { roles: ['critic'], team: { workers: { allowPermissionProfiles: ['read', 'bypass'] } } },
      },
    };
    expect(effectiveDocument(policy, { role: 'critic' }).team?.workers?.allowPermissionProfiles).toEqual(['read']);
  });

  it('keeps read when the global profile list allows guarded and the role scope narrows it to read', () => {
    const policy: PolicyDocument = {
      team: { workers: { allowPermissionProfiles: ['guarded'] } },
      scopes: { readers: { roles: ['critic'], team: { workers: { allowPermissionProfiles: ['read'] } } } },
    };
    expect(effectiveDocument(policy, { role: 'critic' }).team?.workers?.allowPermissionProfiles).toEqual(['read']);
  });

  it('does not change the policy it reads', () => {
    effectiveDocument(POLICY, { role: 'critic' });
    expect(POLICY.permissions?.requireDeny).toEqual(['Read(.env)']);
  });
});

describe('policy check with a role', () => {
  it('applies a role scope only when that role is checked', () => {
    const policy: PolicyDocument = { scopes: { strict: { roles: ['critic'], sandbox: { requireEnabled: true } } } };
    const options = { security: () => SECURITY_OFF };
    expect(checkPolicy(policy, EMPTY_EVIDENCE, { ...options, role: 'critic' }).map((finding) => finding.checkId)).toEqual([
      'policy/sandbox-disabled',
    ]);
    expect(checkPolicy(policy, EMPTY_EVIDENCE, { ...options, role: 'executor' })).toEqual([]);
    expect(checkPolicy(policy, EMPTY_EVIDENCE, options)).toEqual([]);
  });
});

describe('comparison of a policy with a base that has scopes', () => {
  const BASE: PolicyDocument = {
    scopes: { readers: { roles: ['critic'], permissions: { requireDeny: ['Write(*)'] } } },
  };

  it('accepts a file whose global rule meets the rule of the base scope for the same role', () => {
    expect(comparePolicyFiles(BASE, { permissions: { requireDeny: ['Write(*)'] } })).toEqual([]);
  });

  it('treats read as contained in guarded when comparing profile lists', () => {
    const guarded: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['guarded'] } } };
    const read: PolicyDocument = { team: { workers: { allowPermissionProfiles: ['read'] } } };
    expect(comparePolicyFiles(guarded, read)).toEqual([]);
    expect(comparePolicyFiles(read, guarded).map((finding) => finding.checkId)).toEqual(['policy/policy-conformance-weaker']);
  });

  it('reports a file that does not require the base scope rule for the selected role', () => {
    expect(comparePolicyFiles(BASE, {}).map((finding) => finding.checkId)).toEqual(['policy/policy-conformance-missing']);
  });
});
