import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CiEvidenceError } from '../canonical.js';
import { parseCiPolicy, readCiPolicy } from '../policy.js';

const COMMIT = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);

function policyDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repository: 'owner/repo',
    repositoryId: 42,
    workflowId: 7,
    workflowPath: '.github/workflows/ci.yml',
    branch: 'main',
    commit: COMMIT,
    checks: { test: ['npm test'] },
    pins: { 'package.json': DIGEST },
    ...overrides,
  };
}

function manyKeys(prefix: string, count: number, value: unknown): Record<string, unknown> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, value]));
}

describe('ci policy', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-evidence-policy-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a complete policy', () => {
    const policy = parseCiPolicy(JSON.stringify(policyDocument()));
    expect(policy).toEqual({
      repository: 'owner/repo',
      repositoryId: 42,
      workflowId: 7,
      workflowPath: '.github/workflows/ci.yml',
      branch: 'main',
      commit: COMMIT,
      checks: { test: ['npm test'] },
      pins: { 'package.json': DIGEST },
    });
  });

  it('rejects a missing field and an unknown field', () => {
    const missing = policyDocument();
    delete missing.repository;
    expect(() => parseCiPolicy(JSON.stringify(missing))).toThrow(/missing field repository/);
    expect(() => parseCiPolicy(JSON.stringify(policyDocument({ extra: true })))).toThrow(/unknown field extra/);
  });

  it('rejects a commit that is not 40 lowercase hex characters', () => {
    expect(() => parseCiPolicy(JSON.stringify(policyDocument({ commit: 'A'.repeat(40) })))).toThrow(/commit/);
    expect(() => parseCiPolicy(JSON.stringify(policyDocument({ commit: 'a'.repeat(39) })))).toThrow(/commit/);
  });

  it('rejects 33 pinned files, 33 checked jobs and 33 steps in one job', () => {
    expect(() => parseCiPolicy(JSON.stringify(policyDocument({ pins: manyKeys('f', 33, DIGEST) })))).toThrow(/at most 32 files/);
    expect(() => parseCiPolicy(JSON.stringify(policyDocument({ checks: manyKeys('j', 33, ['npm test']) })))).toThrow(/at most 32 jobs/);
    expect(() => parseCiPolicy(JSON.stringify(policyDocument({ checks: { test: Array(33).fill('npm test') } })))).toThrow(/at most 32 steps/);
  });

  it('rejects a pin that is not a SHA-256 and an empty checks object', () => {
    expect(() => parseCiPolicy(JSON.stringify(policyDocument({ pins: { 'package.json': 'abc' } })))).toThrow(/SHA-256/);
    expect(() => parseCiPolicy(JSON.stringify(policyDocument({ checks: {} })))).toThrow(/at least one job/);
  });

  it('refuses a policy file over the document limit and a missing file', () => {
    const big = join(dir, 'big.json');
    writeFileSync(big, ' '.repeat(256 * 1024 + 1));
    expect(() => readCiPolicy(big)).toThrow(CiEvidenceError);
    expect(() => readCiPolicy(join(dir, 'absent.json'))).toThrow(CiEvidenceError);
  });
});
