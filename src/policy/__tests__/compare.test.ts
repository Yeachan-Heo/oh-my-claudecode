/**
 * `omc policy compare`: a policy file must be at least as strict as the base policy. A list the base sets and the file
 * loosens is `policy/policy-conformance-weaker`; a required entry or flag the file drops is
 * `policy/policy-conformance-missing`.
 */

import { describe, expect, it } from 'vitest';
import { comparePolicies } from '../compare.js';
import type { PolicyDocument } from '../schema.js';

describe('policy compare', () => {
  it('reports an allow-list that grows beyond the base, as weaker', () => {
    const findings = comparePolicies(
      { permissions: { allowModes: ['default'] } },
      { permissions: { allowModes: ['default', 'acceptEdits'] } },
    );
    expect(findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/policy-conformance-weaker',
        ocPath: 'policy.jsonc:permissions.allowModes',
      }),
    ]);
  });

  it('reports an allow-list that the file drops where the base sets one, as weaker', () => {
    const findings = comparePolicies({ mcp: { servers: { allow: ['docs'] } } }, {});
    expect(findings.map((finding) => finding.checkId)).toEqual(['policy/policy-conformance-weaker']);
  });

  it('reports an empty MCP or plugin allow-list in the file as weaker, because it allows every server', () => {
    expect(comparePolicies({ mcp: { servers: { allow: ['docs'] } } }, { mcp: { servers: { allow: [] } } }).map((finding) => finding.ocPath))
      .toEqual(['policy.jsonc:mcp.servers.allow']);
    expect(comparePolicies({ plugins: { allow: ['tidy'] } }, { plugins: { allow: [] } }).map((finding) => finding.checkId))
      .toEqual(['policy/policy-conformance-weaker']);
  });

  it('gives no finding when the base MCP or plugin allow-list is empty, because it allows every server', () => {
    expect(comparePolicies({ mcp: { servers: { allow: [] } } }, { mcp: { servers: { allow: ['docs'] } } })).toEqual([]);
    expect(comparePolicies({ plugins: { allow: [] } }, { plugins: { allow: ['tidy'] } })).toEqual([]);
  });

  it('keeps an empty allowModes list in the base as approving nothing, so a file that adds a mode is weaker', () => {
    const findings = comparePolicies({ permissions: { allowModes: [] } }, { permissions: { allowModes: ['plan'] } });
    expect(findings.map((finding) => finding.checkId)).toEqual(['policy/policy-conformance-weaker']);
  });

  it('accepts a file that is stricter than the base', () => {
    expect(comparePolicies({ permissions: { allowModes: ['default', 'plan'] } }, { permissions: { allowModes: ['plan'] } })).toEqual([]);
  });

  it('reports a deny entry the file drops, as weaker', () => {
    const findings = comparePolicies({ mcp: { servers: { deny: ['untrusted'] } } }, { mcp: { servers: { deny: [] } } });
    expect(findings.map((finding) => finding.checkId)).toEqual(['policy/policy-conformance-weaker']);
  });

  it('reports a required entry or flag the file lacks, as missing', () => {
    const findings = comparePolicies(
      { permissions: { requireDeny: ['Bash(rm -rf *)'] }, sandbox: { requireEnabled: true } },
      { permissions: { requireDeny: [] } },
    );
    expect(findings.map((finding) => finding.checkId).sort()).toEqual([
      'policy/policy-conformance-missing',
      'policy/policy-conformance-missing',
    ]);
  });

  it('reports a flag the base requires that the file turns off, as weaker', () => {
    const findings = comparePolicies({ mcp: { denyRemote: true } }, { mcp: { denyRemote: false } });
    expect(findings.map((finding) => finding.checkId)).toEqual(['policy/policy-conformance-weaker']);
  });

  it('gives no finding for a base that sets nothing', () => {
    const base: PolicyDocument = {};
    expect(comparePolicies(base, { permissions: { allowModes: ['plan'] } })).toEqual([]);
  });
});
