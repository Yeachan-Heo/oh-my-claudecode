/**
 * `omc policy check --role`, `--severity-min` and `compare` with scopes. Each test builds its own repository under a
 * temporary root, and injects the OMC state so that no configuration of the machine is read.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OmcStateSource } from '../../../policy/omc-state.js';
import { buildPolicyCommand, policyCheckCommand, policyCompareCommand } from '../policy.js';

let root = '';
let logged: string[] = [];

function writeFileAt(relPath: string, text: string): void {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), text);
}

function writePolicy(text: string): void {
  writeFileAt(join('.omc', 'policy.jsonc'), text);
}

function evidence() {
  return { claudeConfigDir: join(root, 'claude'), managedRoot: join(root, 'managed'), claudeJsonPath: join(root, '.claude.json') };
}

/** A state source whose only observed value is the worker profile of every role. */
function omcWithProfile(profile: 'bypass' | 'guarded'): OmcStateSource {
  return {
    roleRouting: () => ({}),
    workerProfile: () => profile,
    reply: () => null,
  };
}

const READERS_POLICY = JSON.stringify({
  permissions: { requireDeny: ['Read(.env)'] },
  scopes: { readers: { roles: ['critic'], team: { workers: { allowPermissionProfiles: ['read'] } } } },
});

beforeEach(() => {
  root = mkdtempSync(join(homedir(), 'policy-scopes-cli-'));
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
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe('omc policy check --role', () => {
  it('reports a worker profile that the role scope does not allow, with the role', () => {
    writePolicy(READERS_POLICY);
    // The global rule is met, so only the scope rule can report.
    writeFileAt(join('.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(.env)'] } }));
    const omc = omcWithProfile('guarded');

    const withRole = policyCheckCommand({ cwd: root, role: 'critic', json: true, evidence: evidence(), omc });
    expect(withRole).toBe(1);
    const report = JSON.parse(logged.join('\n'));
    expect(report.findings.map((finding: { checkId: string }) => finding.checkId)).toEqual([
      'policy/team-worker-profile-disallowed',
    ]);

  });

  it('reports the scope worker profile rule in a plain check, with no environment switch', () => {
    writePolicy(READERS_POLICY);
    writeFileAt(join('.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(.env)'] } }));
    expect(policyCheckCommand({ cwd: root, json: true, evidence: evidence(), omc: omcWithProfile('guarded') })).toBe(1);
    const plain = JSON.parse(logged.join('\n'));
    expect(plain.findings.map((finding: { checkId: string }) => finding.checkId)).toEqual([
      'policy/team-worker-profile-disallowed',
    ]);
    expect(plain.findings[0].message).toContain('the critic worker runs');
  });

  it('exits 2 for a role that CANONICAL_TEAM_ROLES does not name', () => {
    writePolicy(READERS_POLICY);
    expect(policyCheckCommand({ cwd: root, role: 'wizard', evidence: evidence(), omc: omcWithProfile('bypass') })).toBe(2);
    expect(logged.join('\n')).toContain('wizard');
  });
});

describe('omc policy check --severity-min', () => {
  const WARN_ONLY = '{ "sandbox": { "requireStrictAllowlist": true } }';

  it('shows a warning by default and hides it with --severity-min error, which then exits 0 with no finding', () => {
    writePolicy(WARN_ONLY);
    expect(policyCheckCommand({ cwd: root, json: true, evidence: evidence() })).toBe(1);

    logged = [];
    expect(policyCheckCommand({ cwd: root, json: true, severityMin: 'error', evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toEqual({ ok: true, findings: [] });
  });

  it('keeps an unobservable rule at --severity-min error, so the gate fails on it', () => {
    writePolicy(JSON.stringify({ team: { roleRouting: { denyProviders: ['codex'] } } }));
    const omc: OmcStateSource = {
      roleRouting: () => {
        throw new Error('the configuration cannot be read');
      },
      workerProfile: () => 'bypass',
      reply: () => null,
    };
    expect(policyCheckCommand({ cwd: root, json: true, severityMin: 'error', evidence: evidence(), omc })).toBe(1);
    expect(JSON.parse(logged.join('\n')).findings.map((finding: { checkId: string }) => finding.checkId)).toEqual([
      'policy/omc-state-unobservable',
    ]);
  });

  it('exits 2 from the command line for a level that is neither error nor warn', async () => {
    const command = buildPolicyCommand();
    await command.parseAsync(['check', '--severity-min', 'fatal'], { from: 'user' });
    expect(process.exitCode).toBe(2);
    expect(logged.join('\n')).toContain('fatal');
  });
});

describe('omc policy compare with scopes', () => {
  function compare(base: string): number {
    return policyCompareCommand({ cwd: root, base });
  }

  it('accepts a file whose global rule meets the scope rule of the base', () => {
    writeFileAt('base.jsonc', JSON.stringify({ scopes: { readers: { roles: ['critic'], permissions: { requireDeny: ['Write(*)'] } } } }));
    writePolicy(JSON.stringify({ permissions: { requireDeny: ['Write(*)'] } }));
    expect(compare('base.jsonc')).toBe(0);
  });

  it('reports a channel scope of the base that the file does not repeat', () => {
    writeFileAt('base.jsonc', JSON.stringify({ scopes: { slack: { channels: ['slack-bot'], ingress: { reply: { requireAuthorizedUsers: true } } } } }));
    writePolicy('{}');
    expect(compare('base.jsonc')).toBe(1);
    expect(logged.join('\n')).toContain('policy/policy-conformance-missing');
  });

  it('reports a file without the rule of the base scope as policy-conformance-missing', () => {
    writeFileAt('base.jsonc', JSON.stringify({ scopes: { readers: { roles: ['critic'], permissions: { requireDeny: ['Write(*)'] } } } }));
    writePolicy('{}');
    expect(compare('base.jsonc')).toBe(1);
    expect(logged.join('\n')).toContain('policy/policy-conformance-missing');
  });
});
