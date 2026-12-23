import { generateKeyPairSync, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeRun } from '../../../cli/commands/finalize.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { isReceiptValid, repoState } from '../../../../scripts/lib/finalize-receipts.mjs';
import { getOmcRoot } from '../../worktree-paths.js';
import { readBundle, sealBundle, type CiBundleBody } from '../bundle.js';
import { canonicalJson, CiEvidenceError, sha256Hex } from '../canonical.js';
import { nonceState } from '../challenge.js';
import { ciEvidenceChallenge, ciEvidenceCollect, ciEvidenceSign, ciEvidenceVerify } from '../commands.js';
import { readOwnerOnlyFile } from '../files.js';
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
    writeFileSync(big, JSON.stringify(policyDocument()) + ' '.repeat(256 * 1024));
    expect(() => readCiPolicy(big)).toThrow(/larger than/);
    expect(() => readCiPolicy(join(dir, 'absent.json'))).toThrow(CiEvidenceError);
  });
});

// A fake gh on PATH answers `gh api <endpoint>` from a JSON map; an endpoint missing from the map fails like gh does.
const FAKE_GH = `const { readFileSync } = require('node:fs');
try {
  const fixtures = JSON.parse(readFileSync(process.env.FAKE_GH_FIXTURES, 'utf8'));
  const endpoint = process.argv[3];
  if (process.argv[2] !== 'api' || !Object.prototype.hasOwnProperty.call(fixtures, endpoint)) {
    process.stderr.write('gh: not found: ' + process.argv.slice(2).join(' ') + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(fixtures[endpoint]));
} catch (error) {
  process.stderr.write('fake gh: ' + String(error && error.stack) + '\\n');
  process.exit(1);
}
`;

/** A log sink for steps that must succeed: the refusal message becomes the test failure. */
function throwLog(line: string): never {
  throw new Error(line);
}

const SHA = '1234567890abcdef1234567890abcdef12345678';
const TREE = '9'.repeat(40);
const BLOB = '8'.repeat(40);
const REPO = 'repos/owner/repo';
const NOW = Date.parse('2026-12-18T12:00:00Z');
const PACKAGE = Buffer.from('{"name":"fixture"}\n');
const WORKFLOW = Buffer.from('name: ci\n');
const WORKFLOW_BLOB = '9'.repeat(40);

type Fixtures = Record<string, any>;

function successFixtures(sha: string = SHA): Fixtures {
  return {
    [`${REPO}/actions/runs/123/attempts/1`]: {
      run_attempt: 1,
      repository: { id: 42, full_name: 'owner/repo' },
      workflow_id: 7,
      path: '.github/workflows/ci.yml',
      head_branch: 'main',
      head_sha: sha,
      event: 'push',
      status: 'completed',
      conclusion: 'success',
    },
    [`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`]: {
      total_count: 1,
      jobs: [{
        name: 'test',
        conclusion: 'success',
        completed_at: new Date(NOW - 60 * 60 * 1000).toISOString(),
        steps: [
          { name: 'Checkout', status: 'completed', conclusion: 'success', number: 1 },
          { name: 'npm test', status: 'completed', conclusion: 'success', number: 2 },
        ],
      }],
    },
    [`${REPO}/git/commits/${sha}`]: { sha, tree: { sha: TREE } },
    [`${REPO}/git/trees/${TREE}?recursive=1`]: {
      sha: TREE,
      truncated: false,
      tree: [
        { path: 'package.json', mode: '100644', type: 'blob', sha: BLOB },
        { path: '.github/workflows/ci.yml', mode: '100644', type: 'blob', sha: WORKFLOW_BLOB },
      ],
    },
    [`${REPO}/git/blobs/${BLOB}`]: { encoding: 'base64', content: PACKAGE.toString('base64') },
    [`${REPO}/git/blobs/${WORKFLOW_BLOB}`]: { encoding: 'base64', content: WORKFLOW.toString('base64') },
  };
}

function policyFor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return policyDocument({
    repository: 'owner/repo',
    commit: SHA,
    pins: { 'package.json': sha256Hex(PACKAGE), '.github/workflows/ci.yml': sha256Hex(WORKFLOW) },
    ...overrides,
  });
}

describe('ci-evidence state directory', () => {
  it('journals the nonce under the repository state directory when run from a subdirectory', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ci-evidence-cwd-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const sub = join(repo, 'src');
      mkdirSync(sub);
      const bundlePath = join(repo, 'bundle.json');
      writeFileSync(bundlePath, sealBundle(BUNDLE_BODY));
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(sub);
      try {
        expect(ciEvidenceChallenge({ bundlePath, outPath: join(repo, 'challenge.json'), now: NOW, log: throwLog })).toBe(0);
      } finally {
        cwd.mockRestore();
      }
      expect(existsSync(join(repo, '.omc', 'ci-evidence', 'nonces.jsonl'))).toBe(true);
      expect(existsSync(join(sub, '.omc'))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('ci-evidence CLI wiring', () => {
  it('refuses finalize run with --ci-bundle alone, with exit code 1', async () => {
    process.env.OMC_CLI_SKIP_PARSE = '1';
    const { buildProgram } = await import('../../../cli/index.js');
    const lines: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const previousExitCode = process.exitCode;
    try {
      await buildProgram().parseAsync(['node', 'omc', 'finalize', 'run', '--ci-bundle', 'bundle.json'], { from: 'node' });
      expect(process.exitCode).toBe(1);
      expect(lines.join('\n')).toMatch(/--ci-bundle and --ci-public-key need --ci-evidence/);
    } finally {
      logSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });
});

describe('owner-only files', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-evidence-files-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a secret whatever its mode on Windows, where Node reports no 0600 mode', () => {
    const path = join(dir, 'key.pem');
    writeFileSync(path, 'secret', { mode: 0o644 });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(readOwnerOnlyFile(path, 'ci key')).toBe('secret');
    } finally {
      Object.defineProperty(process, 'platform', platform!);
    }
  });

  it.skipIf(process.platform === 'win32')('refuses a secret that is not mode 0600 outside Windows', () => {
    const path = join(dir, 'key.pem');
    writeFileSync(path, 'secret', { mode: 0o644 });
    chmodSync(path, 0o644);
    expect(() => readOwnerOnlyFile(path, 'ci key')).toThrow(/ci key: must have mode 0600/);
  });
});

describe('ci collect', () => {
  let dir: string;
  let restoreGh: () => void;
  let originalFixtures: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-evidence-collect-'));
    restoreGh = installFakeGh();
    originalFixtures = process.env.FAKE_GH_FIXTURES;
  });

  afterEach(() => {
    restoreGh();
    if (originalFixtures === undefined) delete process.env.FAKE_GH_FIXTURES;
    else process.env.FAKE_GH_FIXTURES = originalFixtures;
    rmSync(dir, { recursive: true, force: true });
  });

  function run(fixtures: Fixtures, policy: Record<string, unknown> = policyFor()): { code: number; out: string; logs: string[] } {
    const fixturesPath = join(dir, 'fixtures.json');
    writeFileSync(fixturesPath, JSON.stringify(fixtures));
    process.env.FAKE_GH_FIXTURES = fixturesPath;
    const policyPath = join(dir, 'ci-policy.json');
    writeFileSync(policyPath, JSON.stringify(policy));
    const out = join(dir, 'b.json');
    const logs: string[] = [];
    const code = ciEvidenceCollect({
      policyPath, run: '123', attempt: '1', outPath: out, now: NOW, ghBinary: fakeGh, log: (line) => logs.push(line),
    });
    return { code, out, logs };
  }

  it('writes a bundle whose artifact_sha256 is the digest of the canonical bytes without it', () => {
    const result = run(successFixtures());
    expect(result.code, result.logs.join('\n')).toBe(0);
    const out = result.out;
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const text = readFileSync(out, 'utf8');
    const { artifact_sha256: digest, ...rest } = JSON.parse(text);
    expect(digest).toBe(sha256Hex(canonicalJson(rest)));
    expect(readBundle(text).jobs).toEqual([{ name: 'test', steps: [{ name: 'npm test', conclusion: 'success' }] }]);
    expect(JSON.parse(text).completed_at).toBe(new Date(NOW - 60 * 60 * 1000).toISOString());
  });

  it('takes the completion time from the latest job, since the run itself has none', () => {
    const fixtures = successFixtures();
    const jobs = fixtures[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`];
    jobs.total_count = 2;
    jobs.jobs.push({ name: 'lint', conclusion: 'success', completed_at: new Date(NOW - 30 * 60 * 1000).toISOString(), steps: [] });
    const result = run(fixtures);
    expect(result.code, result.logs.join('\n')).toBe(0);
    expect(JSON.parse(readFileSync(result.out, 'utf8')).completed_at).toBe(new Date(NOW - 30 * 60 * 1000).toISOString());
  });

  it('refuses each unsafe run with exit code 2 and no file', () => {
    const cases: Array<[string, (fx: Fixtures) => void, Record<string, unknown>?]> = [
      ['a pull request event', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].event = 'pull_request'; }],
      ['a skipped step', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`].jobs[0].steps[1].conclusion = 'skipped'; }],
      ['a missing step', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`].jobs[0].steps.pop(); }],
      ['a duplicated step', (fx) => { const steps = fx[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`].jobs[0].steps; steps.push({ ...steps[1], number: 3 }); }],
      ['a head sha other than the policy', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].head_sha = 'f'.repeat(40); }],
      ['a blob with another digest', (fx) => { fx[`${REPO}/git/blobs/${BLOB}`].content = Buffer.from('other').toString('base64'); }],
      ['a symbolic link entry', (fx) => { fx[`${REPO}/git/trees/${TREE}?recursive=1`].tree[0].mode = '120000'; }],
      ['a failing gh call', (fx) => { delete fx[`${REPO}/actions/runs/123/attempts/1`]; }],
      ['a completion older than 7 days', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`].jobs[0].completed_at = new Date(NOW - 8 * 24 * 60 * 60 * 1000).toISOString(); }],
      ['a job without a completion time', (fx) => { delete fx[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`].jobs[0].completed_at; }],
      ['a failed run', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].conclusion = 'failure'; }],
      ['a run still in progress', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].status = 'in_progress'; }],
      ['another repository id', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].repository.id = 43; }],
      ['another repository name', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].repository.full_name = 'owner/other'; }],
      ['another workflow id', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].workflow_id = 8; }],
      ['another workflow path', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].path = '.github/workflows/other.yml'; }],
      ['another branch', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].head_branch = 'dev'; }],
      ['another attempt number', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1`].run_attempt = 2; }],
      ['a job list that is incomplete', (fx) => { fx[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`].total_count = 2; }],
      ['a truncated tree', (fx) => { fx[`${REPO}/git/trees/${TREE}?recursive=1`].truncated = true; }],
      ['a policy with 33 pinned files', (fx) => { void fx; }, policyFor({ pins: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f${i}`, sha256Hex(PACKAGE)])) })],
    ];
    for (const [name, mutate, policy] of cases) {
      const fixtures = successFixtures();
      mutate(fixtures);
      const result = run(fixtures, policy ?? policyFor());
      expect(result.code, name).toBe(2);
      expect(() => statSync(result.out), name).toThrow();
    }
  });
});

const BUNDLE_BODY: CiBundleBody = {
  v: 1,
  repository: 'owner/repo',
  repository_id: 42,
  workflow_id: 7,
  workflow_path: '.github/workflows/ci.yml',
  branch: 'main',
  commit: SHA,
  event: 'push',
  conclusion: 'success',
  completed_at: new Date(NOW - 60 * 60 * 1000).toISOString(),
  run_id: 123,
  attempt: 1,
  jobs: [{ name: 'test', steps: [{ name: 'npm test', conclusion: 'success' }] }],
  pins: [{ path: 'package.json', blob: BLOB, sha256: sha256Hex(PACKAGE) }],
};

describe('ci challenge', () => {
  let dir: string;
  let bundlePath: string;
  let omcRoot: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-evidence-challenge-'));
    bundlePath = join(dir, 'b.json');
    omcRoot = join(dir, '.omc');
    writeFileSync(bundlePath, sealBundle(BUNDLE_BODY));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('issues a 32-byte nonce bound to the bundle and journals it as issued', () => {
    const outPath = join(dir, 'c.json');
    expect(ciEvidenceChallenge({ bundlePath, outPath, omcRoot, now: NOW, log: () => {} })).toBe(0);
    const challenge = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(challenge).toEqual({
      v: 1,
      nonce: expect.stringMatching(/^[0-9a-f]{64}$/),
      artifact_sha256: JSON.parse(readFileSync(bundlePath, 'utf8')).artifact_sha256,
      commit: SHA,
      run_id: 123,
      attempt: 1,
      issued_at: new Date(NOW).toISOString(),
      ttl_s: 3600,
    });
    expect(nonceState(omcRoot, challenge.nonce)).toBe('issued');
  });

  it('refuses a bundle that is not the canonical bytes of its own digest, with no challenge file', () => {
    const outPath = join(dir, 'c.json');
    writeFileSync(bundlePath, readFileSync(bundlePath, 'utf8').replace('owner/repo', 'owner/Repo'));
    expect(ciEvidenceChallenge({ bundlePath, outPath, omcRoot, now: NOW, log: () => {} })).toBe(2);
    expect(() => statSync(outPath)).toThrow();
    writeFileSync(bundlePath, `${JSON.stringify(BUNDLE_BODY, null, 2)}\n`);
    expect(ciEvidenceChallenge({ bundlePath, outPath, omcRoot, now: NOW, log: () => {} })).toBe(2);
  });
});

/** Absolute path of the fake gh of the current test; passed to the commands so that no PATH lookup is needed. */
let fakeGh = 'gh';

/**
 * Installs the fake gh on PATH and as `fakeGh`: a shell wrapper that runs the fake as a CommonJS file with the
 * current node. Returns the function that restores PATH and removes the files.
 */
function installFakeGh(): () => void {
  const binDir = mkdtempSync(join(tmpdir(), 'ci-evidence-gh-'));
  const script = join(binDir, 'gh.cjs');
  writeFileSync(script, FAKE_GH);
  writeFileSync(join(binDir, 'gh'), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  chmodSync(join(binDir, 'gh'), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`;
  fakeGh = join(binDir, 'gh');
  return () => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fakeGh = 'gh';
    rmSync(binDir, { recursive: true, force: true });
  };
}

describe('ci sign', () => {
  let dir: string;
  let omcRoot: string;
  let keyPath: string;
  let policyPath: string;
  let publicKeyPem: string;
  let restoreGh: () => void;
  let originalFixtures: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-evidence-sign-'));
    omcRoot = join(dir, '.omc');
    restoreGh = installFakeGh();
    originalFixtures = process.env.FAKE_GH_FIXTURES;
    writeFileSync(join(dir, 'fixtures.json'), JSON.stringify(successFixtures()));
    process.env.FAKE_GH_FIXTURES = join(dir, 'fixtures.json');
    policyPath = join(dir, 'ci-policy.json');
    writeFileSync(policyPath, JSON.stringify(policyFor()));
    const pair = generateKeyPairSync('ed25519');
    keyPath = join(dir, 'key.pem');
    writeFileSync(keyPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, { mode: 0o600 });
    chmodSync(keyPath, 0o600);
    publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }) as string;
  });

  afterEach(() => {
    restoreGh();
    if (originalFixtures === undefined) delete process.env.FAKE_GH_FIXTURES;
    else process.env.FAKE_GH_FIXTURES = originalFixtures;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Collects the bundle and issues its challenge; the challenge is issued at `challengeNow`. */
  function bundleAndChallenge(challengeNow: number = NOW): { bundlePath: string; challengePath: string } {
    const bundlePath = join(dir, 'b.json');
    const challengePath = join(dir, 'c.json');
    expect(ciEvidenceCollect({ policyPath, run: '123', attempt: '1', outPath: bundlePath, now: NOW, ghBinary: fakeGh, log: throwLog })).toBe(0);
    expect(ciEvidenceChallenge({ bundlePath, outPath: challengePath, omcRoot, now: challengeNow, log: throwLog })).toBe(0);
    return { bundlePath, challengePath };
  }

  function signWith(bundlePath: string, challengePath: string, log: string[] = []): number {
    return ciEvidenceSign({
      bundlePath, challengePath, keyPath, policyPath, omcRoot,
      outPath: join(dir, 's.json'), now: NOW, ghBinary: fakeGh, log: (line) => log.push(line),
    });
  }

  it('signs the challenge fields with the key and marks the nonce used', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    expect(signWith(bundlePath, challengePath)).toBe(0);
    const signed = JSON.parse(readFileSync(join(dir, 's.json'), 'utf8'));
    expect(statSync(join(dir, 's.json')).mode & 0o777).toBe(0o600);
    const { signature, ...challenge } = signed;
    const message = canonicalJson({
      nonce: challenge.nonce,
      artifact_sha256: challenge.artifact_sha256,
      commit: challenge.commit,
      run_id: challenge.run_id,
      attempt: challenge.attempt,
    });
    expect(Buffer.from(signature, 'base64')).toHaveLength(64);
    expect(verify(null, Buffer.from(message), publicKeyPem, Buffer.from(signature, 'base64'))).toBe(true);
    expect(nonceState(omcRoot, challenge.nonce)).toBe('used');
  });

  it('refuses a key that is not mode 0600, with exit code 2 and no output', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    chmodSync(keyPath, 0o644);
    const log: string[] = [];
    expect(signWith(bundlePath, challengePath, log)).toBe(2);
    expect(log.join('\n')).toMatch(/mode 0600/);
    expect(() => statSync(join(dir, 's.json'))).toThrow();
  });

  it('refuses a challenge whose artifact digest is not the bundle digest', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    const challenge = JSON.parse(readFileSync(challengePath, 'utf8'));
    writeFileSync(challengePath, JSON.stringify({ ...challenge, artifact_sha256: 'e'.repeat(64) }), { mode: 0o600 });
    expect(signWith(bundlePath, challengePath)).toBe(2);
    expect(() => statSync(join(dir, 's.json'))).toThrow();
  });

  it('refuses a second signature with the same challenge', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    expect(signWith(bundlePath, challengePath)).toBe(0);
    const log: string[] = [];
    expect(signWith(bundlePath, challengePath, log)).toBe(2);
    expect(log.join('\n')).toMatch(/challenge already used/);
  });

  it('refuses a challenge issued two hours earlier', () => {
    const { bundlePath, challengePath } = bundleAndChallenge(NOW - 2 * 60 * 60 * 1000);
    const log: string[] = [];
    expect(signWith(bundlePath, challengePath, log)).toBe(2);
    expect(log.join('\n')).toMatch(/expired/);
  });

  it('refuses when a fresh collection no longer reproduces the bundle digest', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    const fixtures = successFixtures();
    for (const job of fixtures[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`].jobs) {
      job.completed_at = new Date(NOW - 30 * 60 * 1000).toISOString();
    }
    writeFileSync(join(dir, 'fixtures.json'), JSON.stringify(fixtures));
    expect(signWith(bundlePath, challengePath)).toBe(2);
    expect(() => statSync(join(dir, 's.json'))).toThrow();
  });

  it('refuses a policy that does not pin its workflow file', () => {
    const unpinned = join(dir, 'unpinned.json');
    writeFileSync(unpinned, JSON.stringify(policyFor({ pins: { 'package.json': sha256Hex(PACKAGE) } })));
    const log: string[] = [];
    expect(ciEvidenceCollect({ policyPath: unpinned, run: '123', attempt: '1', outPath: join(dir, 'b2.json'), now: NOW, ghBinary: fakeGh, log: (line) => log.push(line) })).toBe(2);
    expect(log.join('\n')).toMatch(/must pin its workflow file/);
  });

  it('refuses a challenge whose issued_at was moved, since the signed time is the one the nonce journal recorded', () => {
    const { bundlePath, challengePath } = bundleAndChallenge(NOW - 2 * 60 * 60 * 1000);
    const challenge = JSON.parse(readFileSync(challengePath, 'utf8'));
    writeFileSync(challengePath, JSON.stringify({ ...challenge, issued_at: new Date(NOW).toISOString() }), { mode: 0o600 });
    const log: string[] = [];
    expect(signWith(bundlePath, challengePath, log)).toBe(2);
    expect(log.join('\n')).toMatch(/does not match the nonce journal/);
    expect(() => statSync(join(dir, 's.json'))).toThrow();
  });

  it('refuses a challenge whose issued_at is not a date', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    const challenge = JSON.parse(readFileSync(challengePath, 'utf8'));
    writeFileSync(challengePath, JSON.stringify({ ...challenge, issued_at: 'not a date' }), { mode: 0o600 });
    const log: string[] = [];
    expect(signWith(bundlePath, challengePath, log)).toBe(2);
    expect(log.join('\n')).toMatch(/malformed/);
  });

  it('refuses a signature while another signature holds the nonce journal', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    writeFileSync(join(omcRoot, 'ci-evidence', 'nonces.lock'), '');
    const log: string[] = [];
    expect(signWith(bundlePath, challengePath, log)).toBe(2);
    expect(log.join('\n')).toMatch(/another signature is using the nonce journal/);
    expect(() => statSync(join(dir, 's.json'))).toThrow();
    expect(nonceState(omcRoot, JSON.parse(readFileSync(challengePath, 'utf8')).nonce)).toBe('issued');
  });

  it('releases the claim when the fresh collection fails, so the challenge can be signed afterwards', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    const fixtures = successFixtures();
    for (const job of fixtures[`${REPO}/actions/runs/123/attempts/1/jobs?per_page=100`].jobs) {
      job.completed_at = new Date(NOW - 30 * 60 * 1000).toISOString();
    }
    writeFileSync(join(dir, 'fixtures.json'), JSON.stringify(fixtures));
    expect(signWith(bundlePath, challengePath)).toBe(2);
    writeFileSync(join(dir, 'fixtures.json'), JSON.stringify(successFixtures()));
    expect(signWith(bundlePath, challengePath)).toBe(0);
    expect(nonceState(omcRoot, JSON.parse(readFileSync(challengePath, 'utf8')).nonce)).toBe('used');
  });

  it('reads a nonce journal whose last line was cut short, and signs', () => {
    const { bundlePath, challengePath } = bundleAndChallenge();
    const journal = join(omcRoot, 'ci-evidence', 'nonces.jsonl');
    writeFileSync(journal, `${readFileSync(journal, 'utf8')}{"nonce":"0000`);
    expect(signWith(bundlePath, challengePath)).toBe(0);
    expect(nonceState(omcRoot, JSON.parse(readFileSync(challengePath, 'utf8')).nonce)).toBe('used');
  });

  describe('verify', () => {
    let pubPath: string;
    let bundlePath: string;
    let signedPath: string;

    beforeEach(() => {
      pubPath = join(dir, 'pub.pem');
      writeFileSync(pubPath, publicKeyPem);
      const challenged = bundleAndChallenge();
      bundlePath = challenged.bundlePath;
      expect(signWith(bundlePath, challenged.challengePath)).toBe(0);
      signedPath = join(dir, 's.json');
    });

    function verifyWith(publicKeyPath: string = pubPath): number {
      return ciEvidenceVerify({ bundlePath, signedPath, publicKeyPath, log: () => {} });
    }

    function editSigned(change: (record: Record<string, unknown>) => void): void {
      const record = JSON.parse(readFileSync(signedPath, 'utf8'));
      change(record);
      writeFileSync(signedPath, JSON.stringify(record));
    }

    it('accepts the signed record for its bundle', () => {
      expect(verifyWith()).toBe(0);
    });

    it('rejects a bundle changed by one byte after signing', () => {
      writeFileSync(bundlePath, readFileSync(bundlePath, 'utf8').replace('owner', 'Owner'));
      expect(verifyWith()).toBe(1);
    });

    it('rejects a signature made with another key', () => {
      const other = generateKeyPairSync('ed25519');
      writeFileSync(pubPath, other.publicKey.export({ type: 'spki', format: 'pem' }) as string);
      expect(verifyWith()).toBe(1);
    });

    it('rejects a record whose commit or signature was changed', () => {
      editSigned((record) => { record.commit = 'e'.repeat(40); });
      expect(verifyWith()).toBe(1);
      editSigned((record) => { record.commit = SHA; record.signature = Buffer.alloc(64).toString('base64'); });
      expect(verifyWith()).toBe(1);
    });
  });
});

describe('finalize with CI evidence', () => {
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  let dir: string;
  let artifacts: string;
  let head: string;
  let omcRoot: string;
  let signedPath: string;
  let bundlePath: string;
  let publicKeyPath: string;
  let restoreGh: () => void;
  let originalSwitch: string | undefined;
  let originalFixtures: string | undefined;

  function commitEmpty(message: string): string {
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', message], { cwd: dir, env: GIT_ENV });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-evidence-finalize-'));
    artifacts = mkdtempSync(join(tmpdir(), 'ci-evidence-artifacts-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({
      finalize: { commands: [{ name: 'test', run: 'exit 1' }, { name: 'lint', run: 'exit 0' }] },
    }));
    execFileSync('git', ['add', '.claude/omc.jsonc'], { cwd: dir });
    head = commitEmpty('init');
    restoreGh = installFakeGh();
    originalSwitch = process.env.OMC_CI_EVIDENCE;
    originalFixtures = process.env.FAKE_GH_FIXTURES;
    writeFileSync(join(artifacts, 'fixtures.json'), JSON.stringify(successFixtures(head)));
    process.env.FAKE_GH_FIXTURES = join(artifacts, 'fixtures.json');
    omcRoot = getOmcRoot(dir);
    const policyPath = join(artifacts, 'ci-policy.json');
    writeFileSync(policyPath, JSON.stringify(policyFor({ commit: head })));
    const pair = generateKeyPairSync('ed25519');
    const keyPath = join(artifacts, 'key.pem');
    writeFileSync(keyPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, { mode: 0o600 });
    chmodSync(keyPath, 0o600);
    publicKeyPath = join(artifacts, 'pub.pem');
    writeFileSync(publicKeyPath, pair.publicKey.export({ type: 'spki', format: 'pem' }) as string);
    bundlePath = join(artifacts, 'b.json');
    const challengePath = join(artifacts, 'c.json');
    signedPath = join(artifacts, 's.json');
    expect(ciEvidenceCollect({ policyPath, run: '123', attempt: '1', outPath: bundlePath, now: NOW, ghBinary: fakeGh, log: throwLog })).toBe(0);
    expect(ciEvidenceChallenge({ bundlePath, outPath: challengePath, omcRoot, now: NOW, log: throwLog })).toBe(0);
    expect(ciEvidenceSign({ bundlePath, challengePath, keyPath, policyPath, omcRoot, outPath: signedPath, now: NOW, ghBinary: fakeGh, log: throwLog })).toBe(0);
  });

  afterEach(() => {
    restoreGh();
    if (originalSwitch === undefined) delete process.env.OMC_CI_EVIDENCE;
    else process.env.OMC_CI_EVIDENCE = originalSwitch;
    if (originalFixtures === undefined) delete process.env.FAKE_GH_FIXTURES;
    else process.env.FAKE_GH_FIXTURES = originalFixtures;
    rmSync(dir, { recursive: true, force: true });
    rmSync(artifacts, { recursive: true, force: true });
  });

  function finalize(lines: string[] = []): Promise<number> {
    return finalizeRun({
      cwd: dir,
      out: (line: string) => { lines.push(line); },
      ciEvidence: { signedPath, bundlePath, publicKeyPath },
    });
  }

  function receipt(name: string): Record<string, unknown> | undefined {
    const file = join(repoState(dir, omcRoot).dir, 'receipts', `${name}.json`);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  }

  it('takes the receipt of a command the CI run passed and runs the others', async () => {
    process.env.OMC_CI_EVIDENCE = '1';
    const lines: string[] = [];
    expect(await finalize(lines)).toBe(0);
    expect(receipt('test')).toMatchObject({ exitCode: 0, head, source: 'ci-evidence', runId: 123 });
    expect(receipt('lint')).toMatchObject({ exitCode: 0, head });
    expect(receipt('lint')?.source).toBeUndefined();
    // The receipt is bound to the command's run text, so the finalize check accepts it.
    expect(isReceiptValid(receipt('test'), repoState(dir, omcRoot), { run: 'exit 1' })).toBe(true);
    // The line names the CI job that matched the command name and the bundle that vouches for it.
    expect(lines).toContain(`test: passed in CI run 123, CI job test, vouched for by bundle ${bundlePath}`);
  });

  it('refuses a bundle changed by one byte, with no receipt', async () => {
    process.env.OMC_CI_EVIDENCE = '1';
    const text = readFileSync(bundlePath, 'utf8');
    expect(text).toContain('"run_id":123');
    writeFileSync(bundlePath, text.replace('"run_id":123', '"run_id":124'));
    const lines: string[] = [];
    expect(await finalize(lines)).toBe(1);
    expect(receipt('test')).toBeUndefined();
    expect(lines.join('\n')).toMatch(/omc finalize run:/);
  });

  it('refuses evidence signed with a key other than the public key given, with no receipt', async () => {
    process.env.OMC_CI_EVIDENCE = '1';
    const other = generateKeyPairSync('ed25519');
    writeFileSync(publicKeyPath, other.publicKey.export({ type: 'spki', format: 'pem' }) as string);
    const lines: string[] = [];
    expect(await finalize(lines)).toBe(1);
    expect(receipt('test')).toBeUndefined();
    expect(lines.join('\n')).toMatch(/the signature does not verify/);
  });

  it('refuses the evidence without OMC_CI_EVIDENCE=1', async () => {
    delete process.env.OMC_CI_EVIDENCE;
    expect(await finalize()).toBe(1);
    expect(receipt('test')).toBeUndefined();
  });

  it('refuses evidence that is not for HEAD, and says why', async () => {
    process.env.OMC_CI_EVIDENCE = '1';
    commitEmpty('later');
    const lines: string[] = [];
    expect(await finalize(lines)).toBe(1);
    expect(lines.join('\n')).toContain('the CI evidence is for another commit than HEAD');
    expect(receipt('test')).toBeUndefined();
  });
});
