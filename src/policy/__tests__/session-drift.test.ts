/**
 * The drift notice shown at session start and on a configuration change. It is off unless OMC_POLICY_SESSION_CHECK is 1,
 * and it names the attestation mismatch only when a state was accepted and the configuration has changed since.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { policyDriftNotice } from '../session-drift.js';
import { policyAcceptCommand } from '../../cli/commands/policy.js';

let root = '';
let repo = '';
let evidence: { claudeConfigDir: string; managedRoot: string; claudeJsonPath: string };
let savedSwitch: string | undefined;

function write(relPath: string, content: unknown): void {
  const file = join(repo, relPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(content));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-drift-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  evidence = {
    claudeConfigDir: join(root, 'claude'),
    managedRoot: join(root, 'managed'),
    claudeJsonPath: join(root, '.claude.json'),
  };
  savedSwitch = process.env.OMC_POLICY_SESSION_CHECK;
  write('.omc/policy.jsonc', { permissions: { allowModes: ['default', 'acceptEdits'] } });
  write('.claude/settings.local.json', { permissions: { defaultMode: 'acceptEdits' } });
});

afterEach(() => {
  if (savedSwitch === undefined) delete process.env.OMC_POLICY_SESSION_CHECK;
  else process.env.OMC_POLICY_SESSION_CHECK = savedSwitch;
  rmSync(root, { recursive: true, force: true });
});

describe('policy drift notice', () => {
  it('gives nothing while the switch is off, even after a change', () => {
    delete process.env.OMC_POLICY_SESSION_CHECK;
    expect(policyAcceptCommand({ cwd: repo, evidence })).toBe(0);
    write('.claude/settings.local.json', { permissions: { defaultMode: 'bypassPermissions' } });
    expect(policyDriftNotice(repo, evidence)).toBeNull();
  });

  it('names the attestation mismatch after an accepted state changes, with the switch on', () => {
    process.env.OMC_POLICY_SESSION_CHECK = '1';
    expect(policyAcceptCommand({ cwd: repo, evidence })).toBe(0);
    write('.claude/settings.local.json', { permissions: { defaultMode: 'bypassPermissions' } });
    const notice = policyDriftNotice(repo, evidence);
    expect(notice).toContain('policy/attestation-hash-mismatch');
  });

  it('gives nothing while the configuration matches the accepted state', () => {
    process.env.OMC_POLICY_SESSION_CHECK = '1';
    expect(policyAcceptCommand({ cwd: repo, evidence })).toBe(0);
    expect(policyDriftNotice(repo, evidence)).toBeNull();
  });

  it('gives nothing when no state was accepted', () => {
    process.env.OMC_POLICY_SESSION_CHECK = '1';
    write('.claude/settings.local.json', { permissions: { defaultMode: 'bypassPermissions' } });
    expect(policyDriftNotice(repo, evidence)).toBeNull();
  });
});
