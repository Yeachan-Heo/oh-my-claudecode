/**
 * `.omc/policy.jsonc` parsing and validation. A file that does not parse, an unknown key or a value of the wrong type
 * is a `policy/policy-jsonc-invalid` finding that names the key; a valid file has no findings.
 */

import { describe, expect, it } from 'vitest';
import { parsePolicy, POLICY_INVALID_CHECK } from '../schema.js';

describe('policy.jsonc schema', () => {
  it('accepts every section with JSONC comments and a trailing comma', () => {
    const text = `{
      // reviewed posture
      "permissions": { "allowModes": ["default", "acceptEdits"], "requireDeny": ["Bash(rm -rf *)"], "denyAllow": ["Bash(curl *)"], },
      "sandbox": { "requireEnabled": true, "requireStrictAllowlist": false },
      "mcp": { "servers": { "allow": ["docs"], "deny": ["untrusted"] }, "denyRemote": true },
      "hooks": { "requireCommands": ["pre-tool-enforcer"], "denyCommands": ["curl"] },
      "env": { "denyVars": ["AWS_SECRET_ACCESS_KEY"], "denyPlaintextSecrets": true },
      "plugins": { "allow": ["omc@marketplace"], "deny": [] },
      "omc": { "requireSecurity": ["disableRemoteMcp", "restrictToolPaths"] }
    }`;
    const result = parsePolicy(text);
    expect(result.findings).toEqual([]);
    expect(result.policy?.mcp?.servers?.deny).toEqual(['untrusted']);
  });

  it('reports an unknown top-level key by name', () => {
    const result = parsePolicy('{ "chanels": {} }');
    expect(result.policy).toBeNull();
    expect(result.findings).toEqual([
      expect.objectContaining({
        checkId: POLICY_INVALID_CHECK,
        ocPath: 'policy.jsonc:chanels',
        message: expect.stringContaining('chanels'),
      }),
    ]);
    expect(result.findings[0].fixHint).not.toBe('');
  });

  it('reports an unknown key inside a section with its path', () => {
    const result = parsePolicy('{ "permissions": { "allowMode": ["default"] } }');
    expect(result.findings).toEqual([
      expect.objectContaining({
        checkId: POLICY_INVALID_CHECK,
        ocPath: 'policy.jsonc:permissions.allowMode',
        message: expect.stringContaining('allowMode'),
      }),
    ]);
  });

  it('reports a value of the wrong type', () => {
    const result = parsePolicy('{ "permissions": { "allowModes": "default" } }');
    expect(result.findings).toEqual([
      expect.objectContaining({ checkId: POLICY_INVALID_CHECK, ocPath: 'policy.jsonc:permissions.allowModes' }),
    ]);
  });

  it('reports a security flag that OMC does not define', () => {
    const result = parsePolicy('{ "omc": { "requireSecurity": ["disableEverything"] } }');
    expect(result.policy).toBeNull();
    expect(result.findings).toEqual([
      expect.objectContaining({ checkId: POLICY_INVALID_CHECK, ocPath: 'policy.jsonc:omc.requireSecurity' }),
    ]);
  });

  it('reports text that does not parse', () => {
    const result = parsePolicy('{ "permissions": ');
    expect(result.policy).toBeNull();
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].checkId).toBe(POLICY_INVALID_CHECK);
  });

  it('reports an inherited object name such as constructor as an unknown key, without a crash', () => {
    for (const text of ['{ "constructor": {} }', '{ "toString": "x" }', '{ "permissions": { "constructor": {} } }']) {
      const result = parsePolicy(text);
      expect(result.policy).toBeNull();
      expect(result.findings.map((finding) => finding.message)).toEqual([expect.stringContaining('unknown key')]);
    }
  });

  it('reports a document that is not an object', () => {
    expect(parsePolicy('["permissions"]').findings).toHaveLength(1);
  });
});
