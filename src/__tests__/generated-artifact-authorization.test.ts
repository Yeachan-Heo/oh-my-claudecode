import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPOSITORY = 'Yeachan-Heo/oh-my-claudecode';
const OWNER = 'Yeachan-Heo';
const MERGE_BASE_SHA = '76c90920b74494df6e34d6165be963bca8a9adf6';
const LIVE_BASE_SHA = '21a6e488ce12d79b9a22d37e1093ac8e79f21029';
const HEAD_SHA = '10078ece166ad36332390ecbaab2d5e247852bbc';
const MAIN_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PULL_NUMBER = 3537;
const FIXTURE_NOW = new Date('2026-08-01T00:00:00.000Z');
const ROOT = process.cwd();
const WORKFLOW_PATH = join(ROOT, '.github', 'workflows', 'generated-artifact-authorization.yml');
const MANIFEST_PATH = join(ROOT, '.github', 'generated-artifact-authorizations.json');
const FIXTURE_MANIFEST_PATH = join(ROOT, 'src', '__tests__', 'fixtures', 'generated-artifact-authorization-3537.json');
const BUILDER_PATH = join(ROOT, 'scripts', 'build-generated-artifact-authorization.mjs');
const VERIFIER_PATH = join(ROOT, 'scripts', 'verify-generated-artifact-authorization.mjs');

type CanonicalRecord = {
  status: string;
  filename: string;
  sha: string;
  previousFilename: string | null;
};

type Manifest = {
  schemaVersion: number;
  repository: string;
  owner: string;
  authorizations: Array<{
    pullNumber: number;
    targetRef: string;
    mergeBaseSha: string;
    headSha: string;
    owner: string;
    expiresAt: string;
    generatedDelta: { count: number; sha256: string };
    generatedFiles: CanonicalRecord[];
  }>;
};

type Evaluation = { allowed: boolean; reason?: string; decision?: Record<string, unknown> };

type ApiFile = {
  status: string;
  filename: string;
  sha: string;
  previous_filename?: string;
};

type MutableInput = {
  now: Date;
  environment: {
    githubEventName: string;
    githubRepository: string;
    githubRef: string;
    githubSha: string;
    githubWorkflowRef: string;
    githubWorkflowSha: string;
    trustedEventBaseRef: string;
    trustedEventBaseSha: string;
  };
  manifest: Manifest;
  repositoryMetadata: { full_name: string; owner: { login: string }; default_branch: string };
  workflowCommit: { sha: string };
  runtimeCommit: { sha: string };
  checkedOutBaseSha: string;
  event: {
    action: string;
    number: number;
    repository: { full_name: string; owner: { login: string } };
    pull_request: {
      base: { ref: string; sha: string; repo: { full_name: string } };
      head: { sha: string; repo: { full_name: string } };
      user: { login: string };
      author_association: string;
    };
  };
  livePull: {
    number: number;
    base: { ref: string; sha: string; repo: { full_name: string } };
    head: { sha: string; repo: { full_name: string } };
    user: { login: string };
    author_association: string;
    changed_files: number;
  };
  compare: {
    base_commit: { sha: string };
    merge_base_commit: { sha: string };
    files?: unknown;
  };

  commit: {
    sha: string;
    commit: { verification: { verified: boolean } };
    author: { login: string };
    committer: { login: string };
  };
  signature: { oid: string; signature: { isValid: boolean; signer: { login: string } } };
  files: ApiFile[];
};

type VerifierModule = {
  calculateGeneratedDelta(records: CanonicalRecord[]): { count: number; sha256: string };
  evaluateGeneratedArtifactAuthorization(input: unknown): Evaluation;
  verifyLiveGeneratedArtifactAuthorization(input: {
    event: unknown;
    manifest: unknown;
    environment: unknown;
    token: string;
    fetchImpl: typeof fetch;
    repositoryRoot: string;
    now?: Date;
  }): Promise<unknown>;
  validateAuthorizationManifest(manifest: unknown): unknown;
  readDetachedCheckoutHead(repositoryRoot: string): string;
  fetchCompletePullFiles(
    api: { get(path: string): Promise<unknown> },
    repository: string,
    pullNumber: number,
    expectedCount: number,
  ): Promise<unknown[]>;
};


const verifier = (await import(pathToFileURL(VERIFIER_PATH).href)) as unknown as VerifierModule;
const manifest = JSON.parse(readFileSync(FIXTURE_MANIFEST_PATH, 'utf8')) as Manifest;
const exactAuthorization = (() => {
  const authorization = manifest.authorizations.find(entry => entry.pullNumber === PULL_NUMBER);
  if (!authorization) throw new Error('Missing exact #3537 base-owned authorization fixture');
  return authorization;
})();
const EXPIRES_AT = exactAuthorization.expiresAt;
const EXPIRY_INSTANT = Date.parse(EXPIRES_AT);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function authorizationFor(manifestToUpdate: Manifest): Manifest['authorizations'][number] {
  const authorization = manifestToUpdate.authorizations.find(entry => entry.pullNumber === PULL_NUMBER);
  if (!authorization) throw new Error(`Missing authorization for #${PULL_NUMBER}`);
  return authorization;
}

function apiFiles(records = exactAuthorization.generatedFiles): ApiFile[] {
  return records.map(record => ({
    status: record.status,
    filename: record.filename,
    sha: record.sha,
    ...(record.previousFilename === null ? {} : { previous_filename: record.previousFilename }),
  }));
}

function authorizedInput(): MutableInput {
  const files = apiFiles();
  return {
    now: new Date(FIXTURE_NOW),
    environment: {
      githubEventName: 'pull_request_target',
      githubRepository: REPOSITORY,
      githubRef: 'refs/heads/main',
      githubSha: MAIN_SHA,
      githubWorkflowRef: `${REPOSITORY}/.github/workflows/generated-artifact-authorization.yml@refs/heads/main`,
      githubWorkflowSha: MAIN_SHA,
      trustedEventBaseRef: 'main',
      trustedEventBaseSha: LIVE_BASE_SHA,
    },
    manifest: clone(manifest),
    repositoryMetadata: {
      full_name: REPOSITORY,
      owner: { login: OWNER },
      default_branch: 'main',
    },
    workflowCommit: { sha: MAIN_SHA },
    runtimeCommit: { sha: MAIN_SHA },
    checkedOutBaseSha: LIVE_BASE_SHA,
    event: {
      action: 'synchronize',
      number: PULL_NUMBER,
      repository: { full_name: REPOSITORY, owner: { login: OWNER } },
      pull_request: {
        base: { ref: 'main', sha: LIVE_BASE_SHA, repo: { full_name: REPOSITORY } },
        head: { sha: HEAD_SHA, repo: { full_name: REPOSITORY } },
        user: { login: OWNER },
        author_association: 'OWNER',
      },
    },
    livePull: {
      number: PULL_NUMBER,
      base: { ref: 'main', sha: LIVE_BASE_SHA, repo: { full_name: REPOSITORY } },
      head: { sha: HEAD_SHA, repo: { full_name: REPOSITORY } },
      user: { login: OWNER },
      author_association: 'OWNER',
      changed_files: files.length,
    },
    compare: {
      base_commit: { sha: LIVE_BASE_SHA },
      merge_base_commit: { sha: MERGE_BASE_SHA },
    },
    commit: {
      sha: HEAD_SHA,
      commit: { verification: { verified: true } },
      author: { login: OWNER },
      committer: { login: OWNER },
    },
    signature: {
      oid: HEAD_SHA,
      signature: { isValid: true, signer: { login: OWNER } },
    },
    files,
  };
}

function expectDenied(mutate: (input: MutableInput) => void, reason: string) {
  const input = authorizedInput();
  mutate(input);
  const result = verifier.evaluateGeneratedArtifactAuthorization(input);
  expect(result.allowed).toBe(false);
  expect(result.reason).toContain(reason);
}


describe('generated-artifact base trust root workflow', () => {
  it('uses only a base-owned pull_request_target checkout and minimal read-only authority', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8');

    expect(workflow).toMatch(
      /^on:\n\x20{2}pull_request_target:\n\x20{4}branches: \[main, dev\]\n\x20{4}types: \[opened, synchronize, reopened\]$/m,
    );
    expect(workflow).not.toMatch(/^\x20{2}pull_request:/m);
    expect(workflow).toContain('contents: read');
    expect(workflow).toContain('pull-requests: read');
    expect(workflow).toContain('checks: read');
    expect(workflow).not.toMatch(/\b(?:write|id-token|issues|actions):/);
    expect(workflow).toContain('timeout-minutes: 15');
    expect(workflow).toContain('uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683');
    expect(workflow).toContain('ref: ${{ github.event.pull_request.base.sha }}');
    expect(workflow).toContain('path: trusted-base');
    expect(workflow).toContain('persist-credentials: false');
    expect(workflow).toContain('fetch-depth: 1');
    expect(workflow).toContain('sparse-checkout: |');
    expect(workflow).toContain('.github/generated-artifact-authorizations.json');
    expect(workflow).toContain('scripts/verify-generated-artifact-authorization.mjs');
    expect(workflow).toContain('sparse-checkout-cone-mode: false');
    expect(workflow).toContain('working-directory: trusted-base');
    expect(workflow).toContain('node scripts/verify-generated-artifact-authorization.mjs');
    expect(workflow).toContain('GITHUB_TOKEN: ${{ github.token }}');
    expect(workflow).not.toContain('actions/setup-node');
    expect(workflow).not.toMatch(/\b(?:npm|cache):/);
    expect(workflow).not.toContain('secrets.');
    expect(workflow).not.toMatch(/github\.event\.pull_request\.head\.(?:sha|ref)/);
    expect(workflow).not.toMatch(/github\.(?:sha|head_ref|ref)/);
    expect(workflow).toContain('TRUSTED_EVENT_BASE_REF: ${{ github.event.pull_request.base.ref }}');
    expect(workflow).toContain('TRUSTED_EVENT_BASE_SHA: ${{ github.event.pull_request.base.sha }}');
    expect(workflow).not.toMatch(/^\s+run: (?!node scripts\/verify-generated-artifact-authorization\.mjs$)/m);
  });

  it('keeps the live authorization manifest schema-valid', () => {
    const liveManifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest;
    expect(() => verifier.validateAuthorizationManifest(liveManifest)).not.toThrow();
  });

  it('allows future bounded authorization entries while enforcing manifest invariants', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8');

    expect(workflow).toContain('workflow bytes from the default branch, main');
    expect(workflow).toContain('branches: [main, dev]');
    expect(manifest.authorizations).not.toHaveLength(0);
    expect(manifest.authorizations.find(entry => entry.pullNumber === 4506)?.generatedDelta.count).toBe(0);
    expect(verifier.validateAuthorizationManifest(manifest)).toMatchObject({
      repository: REPOSITORY,
      owner: OWNER,
      authorizations: expect.arrayContaining([
        expect.objectContaining({
          pullNumber: expect.any(Number),
          targetRef: expect.any(String),
          mergeBaseSha: expect.stringMatching(/^[0-9a-f]{40}$/),
          headSha: expect.stringMatching(/^[0-9a-f]{40}$/),
          generatedDelta: {
            count: expect.any(Number),
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
          generatedFiles: expect.any(Array),
        }),
      ]),
    });

    const malformedRecord = clone(manifest);
    delete (authorizationFor(malformedRecord).generatedFiles[0] as Partial<CanonicalRecord>).sha;
    expect(() => verifier.validateAuthorizationManifest(malformedRecord)).toThrow('unexpected or missing fields');

    const duplicate = clone(manifest);
    duplicate.authorizations.push(clone(authorizationFor(duplicate)));
    expect(() => verifier.validateAuthorizationManifest(duplicate)).toThrow('duplicate pull numbers');

    for (const targetRef of ['*', 'main/**', '../main']) {
      const wildcardOrFallback = clone(manifest);
      authorizationFor(wildcardOrFallback).targetRef = targetRef;
      expect(() => verifier.validateAuthorizationManifest(wildcardOrFallback)).toThrow('targetRef is not a canonical ref name');
    }

    const invalidMergeBase = clone(manifest);
    authorizationFor(invalidMergeBase).mergeBaseSha = 'A'.repeat(40);
    expect(() => verifier.validateAuthorizationManifest(invalidMergeBase)).toThrow('mergeBaseSha must be a lowercase 40-character SHA-1');

    const invalidHead = clone(manifest);
    authorizationFor(invalidHead).headSha = 'A'.repeat(40);
    expect(() => verifier.validateAuthorizationManifest(invalidHead)).toThrow('headSha must be a lowercase 40-character SHA-1');

    const invalidExpiry = clone(manifest);
    authorizationFor(invalidExpiry).expiresAt = '2027-01-01T00:00:00Z';
    expect(() => verifier.validateAuthorizationManifest(invalidExpiry)).toThrow('expiresAt is not a canonical UTC timestamp');

    const invalidCount = clone(manifest);
    authorizationFor(invalidCount).generatedDelta.count += 1;
    expect(() => verifier.validateAuthorizationManifest(invalidCount)).toThrow('count and digest');

    const negativeCount = clone(manifest);
    authorizationFor(negativeCount).generatedDelta.count = -1;
    expect(() => verifier.validateAuthorizationManifest(negativeCount)).toThrow('must be a non-negative integer');

    const invalidDigest = clone(manifest);
    authorizationFor(invalidDigest).generatedDelta.sha256 = 'b'.repeat(64);
    expect(() => verifier.validateAuthorizationManifest(invalidDigest)).toThrow('count and digest');
  });

  it('requires canonical UTC millisecond timestamps from the authorization builder', () => {
    const args = [BUILDER_PATH, '--pull', '4506', '--base', 'HEAD', '--head', 'HEAD', '--target', 'dev', '--owner', OWNER];
    const canonicalExpiry = '2027-01-01T00:00:00.000Z';
    const valid = spawnSync(process.execPath, [...args, '--expires', canonicalExpiry], { cwd: ROOT, encoding: 'utf8' });
    expect(valid.status).toBe(0);
    expect(JSON.parse(valid.stdout).expiresAt).toBe(canonicalExpiry);
    expect(verifier.validateAuthorizationManifest({
      ...manifest, authorizations: [JSON.parse(valid.stdout)],
    })).toBeTruthy();

    const unsupported = spawnSync(process.execPath, [...args, '--expires', canonicalExpiry, '--schema-version', '4'], {
      cwd: ROOT, encoding: 'utf8',
    });
    expect(unsupported.status).toBe(2);
    expect(unsupported.stderr).toContain('--schema-version');

    const missingMilliseconds = spawnSync(process.execPath, [...args, '--expires', '2027-01-01T00:00:00Z'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(missingMilliseconds.status).toBe(2);
    expect(missingMilliseconds.stderr).toContain('canonical UTC timestamp with milliseconds');
  });

  it('is immune to candidate workflow and checker replacement because the trusted workflow checks out only base bytes', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf8');
    const candidateWorkflow = [
      'on: pull_request',
      'jobs:',
      '  bypass:',
      '    steps:',
      '      - run: node scripts/candidate-checker.mjs',
    ].join('\n');

    expect(candidateWorkflow).toContain('candidate-checker.mjs');
    expect(workflow).not.toContain('candidate-checker.mjs');
    expect(workflow).not.toContain('actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}');
    expect(workflow).toContain('ref: ${{ github.event.pull_request.base.sha }}');
    expect(workflow).toContain('node scripts/verify-generated-artifact-authorization.mjs');
    const verifierSource = readFileSync(VERIFIER_PATH, 'utf8');
    expect(verifierSource).toMatch(/from 'node:/);
    expect(verifierSource).not.toMatch(/from ['"](?!node:)/);
    expect(verifierSource).not.toMatch(/(?:execFile|execSync|spawn|child_process)/);
    expect(verifierSource).toContain('const checkedOutBaseSha = readDetachedCheckoutHead(repositoryRoot)');
    expect(verifierSource).toContain("const repositoryMetadata = await api.get(apiPath(trustedManifest.repository, ''));");
    expect(verifierSource).toContain('?per_page=1&page=1');
    expect(verifierSource).not.toContain('compare response.files');
  });
});

describe('generated-artifact base-owned authorization decision', () => {
  it('contains the exact independently derived #3537 closure and allows only its exact positive case', () => {
    expect(manifest).toMatchObject({
      schemaVersion: 2,
      repository: REPOSITORY,
      owner: OWNER,
    });
    expect(exactAuthorization).toMatchObject({
      pullNumber: PULL_NUMBER,
      targetRef: 'main',
      mergeBaseSha: MERGE_BASE_SHA,
      headSha: HEAD_SHA,
      owner: OWNER,
      expiresAt: '2026-08-19T00:00:00.000Z',
      generatedDelta: {
        count: 199,
        sha256: '3c1987d239441a787e5428d38b74e9bff51d694ad554d9fe34eae72cd78b059f',
      },
    });
    expect(verifier.calculateGeneratedDelta(exactAuthorization.generatedFiles)).toEqual(exactAuthorization.generatedDelta);
    expect(verifier.validateAuthorizationManifest(manifest)).toBeTruthy();
    expect(LIVE_BASE_SHA).not.toBe(MERGE_BASE_SHA);

    expect(verifier.evaluateGeneratedArtifactAuthorization(authorizedInput())).toEqual({
      allowed: true,
      decision: {
        requiresAuthorization: true,
        pullNumber: PULL_NUMBER,
        generatedDelta: exactAuthorization.generatedDelta,
      },
    });
  });

  it('accepts a release PR into main only when Release Build Freshness proves a version change', () => {
    const baseInput = authorizedInput();
    const baseManifest = clone(manifest);
    baseManifest.authorizations = [];
    baseInput.manifest = baseManifest;
    const freshness = {
      baseVersion: '5.30.0',
      headVersion: '5.30.1',
      checkRunId: 123,
      checkRunName: 'Release Build Freshness',
      checkRunStatus: 'completed',
      checkRunConclusion: 'success',
      checkRunAppSlug: 'github-actions',
      checkRunHeadSha: HEAD_SHA,
      checkRunPullNumber: PULL_NUMBER,
    };
    const allowed = verifier.evaluateGeneratedArtifactAuthorization({
      ...baseInput,
      releaseBuildFreshness: freshness,
    });
    expect(allowed).toMatchObject({
      allowed: true,
      decision: {
        requiresAuthorization: false,
        pullNumber: PULL_NUMBER,
        releaseBuildFreshness: freshness,
      },
    });

    for (const [mutate, reason] of [
      [() => { freshness.checkRunConclusion = 'failure'; }, 'did not succeed'],
      [() => { freshness.checkRunConclusion = 'success'; freshness.checkRunHeadSha = 'b'.repeat(40); }, 'exact live head SHA'],
      [() => { freshness.checkRunHeadSha = HEAD_SHA; freshness.baseVersion = freshness.headVersion; }, 'version change'],
      [() => { freshness.baseVersion = '5.30.0'; freshness.headVersion = '5.30.1'; freshness.checkRunName = 'Other'; }, 'check name'],
    ] as Array<[() => void, string]>) {
      const deniedInput = { ...authorizedInput(), manifest: baseManifest, releaseBuildFreshness: freshness };
      mutate();
      const result = verifier.evaluateGeneratedArtifactAuthorization(deniedInput);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain(reason);
    }
  });

  it('allows ordinary contributor pull requests with no generated changes and no authorization entry', () => {
    const input = authorizedInput();
    const sourceFile = { status: 'modified', filename: 'src/index.ts', sha: 'a'.repeat(40) };
    input.event.pull_request.head.repo.full_name = 'contributor/oh-my-claudecode';
    input.event.pull_request.user.login = 'contributor';
    input.event.pull_request.author_association = 'CONTRIBUTOR';
    input.livePull.head.repo.full_name = 'contributor/oh-my-claudecode';
    input.livePull.user.login = 'contributor';
    input.livePull.author_association = 'CONTRIBUTOR';
    input.livePull.changed_files = 1;
    input.files = [sourceFile];

    expect(verifier.evaluateGeneratedArtifactAuthorization(input)).toEqual({
      allowed: true,
      decision: {
        requiresAuthorization: false,
        pullNumber: PULL_NUMBER,
        generatedDelta: { count: 0, sha256: null },
      },
    });
  });

  it('requires separate main runtime/workflow and explicit event-base provenance before every decision', () => {
    expect(verifier.evaluateGeneratedArtifactAuthorization(authorizedInput())).toMatchObject({ allowed: true });
    expectDenied(input => {
      input.environment.githubRef = 'refs/heads/dev';
    }, 'runtime GITHUB_REF is not the protected default branch');
    expectDenied(input => {
      input.environment.githubSha = LIVE_BASE_SHA;
    }, 'runtime GITHUB_SHA does not match the current protected default-main commit SHA');
    expectDenied(input => {
      input.environment.githubSha = 'A'.repeat(40);
    }, 'runtime GITHUB_SHA');
    expectDenied(input => {
      input.runtimeCommit.sha = 'b'.repeat(40);
    }, 'runtime GITHUB_SHA does not match the current protected default-main commit SHA');
    expectDenied(input => {
      input.environment.githubWorkflowRef = `attacker/oh-my-claudecode/.github/workflows/generated-artifact-authorization.yml@refs/heads/main`;
    }, 'runtime GITHUB_WORKFLOW_REF');
    expectDenied(input => {
      input.environment.githubWorkflowSha = 'b'.repeat(40);
    }, 'runtime GITHUB_WORKFLOW_SHA does not match the current protected default-main workflow commit SHA');
    expectDenied(input => {
      input.workflowCommit.sha = 'b'.repeat(40);
    }, 'runtime GITHUB_WORKFLOW_SHA does not match the current protected default-main workflow commit SHA');
    expectDenied(input => {
      input.environment.trustedEventBaseRef = 'dev';
    }, 'explicit event base ref does not match');
    expectDenied(input => {
      input.environment.trustedEventBaseRef = '';
    }, 'TRUSTED_EVENT_BASE_REF');
    expectDenied(input => {
      input.environment.trustedEventBaseSha = 'b'.repeat(40);
    }, 'explicit event base SHA does not match');
    expectDenied(input => {
      input.environment.trustedEventBaseSha = 'A'.repeat(40);
    }, 'TRUSTED_EVENT_BASE_SHA');
    expectDenied(input => {
      delete (input.environment as Partial<typeof input.environment>).trustedEventBaseSha;
    }, 'runtime environment has unexpected or missing fields');
    expectDenied(input => {
      input.event.pull_request.base.sha = 'b'.repeat(40);
    }, 'stale or ref-confused');
    expectDenied(input => {
      input.livePull.base.sha = 'b'.repeat(40);
    }, 'stale or ref-confused');
    expectDenied(input => {
      input.repositoryMetadata.full_name = 'attacker/oh-my-claudecode';
    }, 'live repository metadata repository does not match');
    expectDenied(input => {
      input.repositoryMetadata.owner.login = 'attacker';
    }, 'live repository metadata owner does not match');
    expectDenied(input => {
      input.repositoryMetadata.default_branch = 'dev';
    }, 'default branch is not main');
  });

  it('rejects symbolic, unreadable, and wrong detached checkout heads', () => {
    const checkoutRoot = mkdtempSync(join(tmpdir(), 'generated-artifact-authorization-'));
    const gitDirectory = join(checkoutRoot, '.git');
    mkdirSync(gitDirectory);
    try {
      writeFileSync(join(gitDirectory, 'HEAD'), `${LIVE_BASE_SHA}\n`);
      const exactCheckedOutBaseSha = verifier.readDetachedCheckoutHead(checkoutRoot);
      expect(exactCheckedOutBaseSha).toBe(LIVE_BASE_SHA);
      const exactCheckoutInput = authorizedInput();
      exactCheckoutInput.checkedOutBaseSha = exactCheckedOutBaseSha;
      expect(verifier.evaluateGeneratedArtifactAuthorization(exactCheckoutInput)).toMatchObject({ allowed: true });

      writeFileSync(join(gitDirectory, 'HEAD'), 'ref: refs/heads/main\n');
      expect(() => verifier.readDetachedCheckoutHead(checkoutRoot)).toThrow('not a detached');
      expect(() => verifier.readDetachedCheckoutHead(join(checkoutRoot, 'missing'))).toThrow('unreadable');

      writeFileSync(join(gitDirectory, 'HEAD'), `${'b'.repeat(40)}\n`);
      const wrongCheckedOutBaseSha = verifier.readDetachedCheckoutHead(checkoutRoot);
      expect(wrongCheckedOutBaseSha).toBe('b'.repeat(40));
      expectDenied(input => {
        input.checkedOutBaseSha = wrongCheckedOutBaseSha;
      }, 'checked-out base SHA does not match');
    } finally {
      rmSync(checkoutRoot, { recursive: true, force: true });
    }
  });

  it('rejects stale or ref-confused live/event base and head identities', () => {
    expectDenied(input => {
      input.livePull.head.sha = 'b'.repeat(40);
    }, 'stale or ref-confused');
    expectDenied(input => {
      input.livePull.base.sha = 'b'.repeat(40);
    }, 'stale or ref-confused');
    expectDenied(input => {
      input.event.pull_request.base.sha = 'b'.repeat(40);
    }, 'stale or ref-confused');
  });

  it('uses compare only for base and merge-base identity, never its capped files array', () => {
    const omittedCompareFiles = authorizedInput();
    expect(verifier.evaluateGeneratedArtifactAuthorization(omittedCompareFiles)).toMatchObject({ allowed: true });

    const hiddenCompareFiles = authorizedInput();
    hiddenCompareFiles.compare.files = [];
    expect(verifier.evaluateGeneratedArtifactAuthorization(hiddenCompareFiles)).toMatchObject({ allowed: true });
    const injectedCompareFiles = authorizedInput();
    injectedCompareFiles.compare.files = Array.from({ length: 300 }, (_, index) => ({
      status: 'added',
      filename: `dist/compare-only-${index}.js`,
      sha: 'b'.repeat(40),
    }));
    expect(verifier.evaluateGeneratedArtifactAuthorization(injectedCompareFiles)).toMatchObject({
      allowed: true,
      decision: { generatedDelta: exactAuthorization.generatedDelta },
    });
  });

  it('rejects malformed or mismatched compare base and merge-base identities', () => {
    expectDenied(input => {
      input.compare.base_commit = {} as { sha: string };
    }, 'base_commit.sha');
    expectDenied(input => {
      input.compare.base_commit.sha = 'b'.repeat(40);
    }, 'compare base does not match');
    expectDenied(input => {
      input.compare.merge_base_commit = {} as { sha: string };
    }, 'merge_base_commit.sha');
    expectDenied(input => {
      input.compare.merge_base_commit.sha = 'b'.repeat(40);
    }, 'authorized merge base SHA');
  });

  it('rejects generated changes from forks and non-owner contributors', () => {
    expectDenied(input => {
      input.event.pull_request.head.repo.full_name = 'fork/oh-my-claudecode';
      input.livePull.head.repo.full_name = 'fork/oh-my-claudecode';
    }, 'fork');
    expectDenied(input => {
      input.event.pull_request.user.login = 'contributor';
      input.livePull.user.login = 'contributor';
      input.event.pull_request.author_association = 'CONTRIBUTOR';
      input.livePull.author_association = 'CONTRIBUTOR';
    }, 'protected owner');
  });

  it('rejects unsigned, unknown, and wrong-signer exact heads', () => {
    expectDenied(input => {
      input.commit.commit.verification.verified = false;
    }, 'GitHub REST does not verify');
    expectDenied(input => {
      input.signature.signature.isValid = false;
    }, 'GitHub GraphQL does not verify');
    expectDenied(input => {
      input.signature.signature.signer = null as unknown as { login: string };
    }, 'signer must be an object');
    expectDenied(input => {
      input.signature.signature.signer.login = 'attacker';
    }, 'signature signer');
  });

  it('accepts GitHub web-flow signatures only for matching GitHub-committed owner heads', () => {
    const input = authorizedInput();
    input.signature.signature.signer.login = 'web-flow';
    input.commit.committer.login = 'web-flow';
    expect(verifier.evaluateGeneratedArtifactAuthorization(input)).toMatchObject({ allowed: true });

    expectDenied(candidate => {
      candidate.signature.signature.signer.login = 'web-flow';
      candidate.commit.committer.login = 'attacker';
    }, 'web-flow signature does not match');
  });

  it('rejects any live head or merge-base mismatch from the authorized tuple', () => {
    const input = authorizedInput();
    const authorizedHeadSha = 'b'.repeat(40);
    const authorizedMergeBaseSha = 'c'.repeat(40);
    const authorization = authorizationFor(input.manifest);
    authorization.headSha = authorizedHeadSha;
    authorization.mergeBaseSha = authorizedMergeBaseSha;
    expect(verifier.evaluateGeneratedArtifactAuthorization(input)).toMatchObject({
      allowed: false,
      reason: expect.stringContaining('authorized PR/target/head identity'),
    });

    authorization.headSha = HEAD_SHA;
    expect(verifier.evaluateGeneratedArtifactAuthorization(input)).toMatchObject({
      allowed: false,
      reason: expect.stringContaining('authorized merge base SHA'),
    });
  });

  it('rejects missing base authorization and any generated closure or digest violation', () => {
    expectDenied(input => {
      input.manifest.authorizations = [];
    }, 'no base-owned authorization entry');
    expectDenied(input => {
      authorizationFor(input.manifest).generatedDelta.sha256 = 'b'.repeat(64);
    }, 'count and digest');
    expectDenied(input => {
      input.files[0].sha = 'c'.repeat(40);
    }, 'authorized closure');
    expectDenied(input => {
      authorizationFor(input.manifest).expiresAt = '2000-01-01T00:00:00.000Z';
    }, 'authorization has expired');
    expectDenied(input => {
      input.files.push({ status: 'added', filename: 'dist/extra.js', sha: 'd'.repeat(40) });
      input.livePull.changed_files += 1;
    }, 'authorized closure');
  });

  it('enforces the exact expiry boundary of the authorized manifest entry', () => {
    const lastValid = authorizedInput();
    lastValid.now = new Date(EXPIRY_INSTANT - 1);
    expect(verifier.evaluateGeneratedArtifactAuthorization(lastValid)).toMatchObject({ allowed: true });

    const expired = authorizedInput();
    expired.now = new Date(EXPIRY_INSTANT);
    expect(verifier.evaluateGeneratedArtifactAuthorization(expired)).toEqual({
      allowed: false,
      reason: 'generated-artifact authorization has expired',
    });

    const farFuture = authorizedInput();
    farFuture.now = new Date('2999-01-01T00:00:00.000Z');
    expect(verifier.evaluateGeneratedArtifactAuthorization(farFuture)).toEqual({
      allowed: false,
      reason: 'generated-artifact authorization has expired',
    });
  });

  it('verifies a main release PR live from package version contents and Release Build Freshness', async () => {
    const checkoutRoot = mkdtempSync(join(tmpdir(), 'generated-artifact-authorization-release-'));
    mkdirSync(join(checkoutRoot, '.git'));
    writeFileSync(join(checkoutRoot, '.git', 'HEAD'), `${LIVE_BASE_SHA}\n`);
    try {
      const input = authorizedInput();
      input.manifest.authorizations = [];
      input.files = [
        { status: 'modified', filename: 'package.json', sha: 'a'.repeat(40) },
        { status: 'modified', filename: 'dist/index.js', sha: 'b'.repeat(40) },
      ];
      input.livePull.changed_files = 2;
      const encoded = (version: string) => Buffer.from(JSON.stringify({ version })).toString('base64');
      const fetchImpl: typeof fetch = async request => {
        const url = new URL(
          typeof request === 'string' ? request : request instanceof URL ? request.href : request.url,
        );
        const path = `${url.pathname}${url.search}`;
        let body: unknown;
        if (path === `/repos/${REPOSITORY}`) body = input.repositoryMetadata;
        else if (path === `/repos/${REPOSITORY}/commits/main`) body = input.runtimeCommit;
        else if (path === `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}`) body = input.livePull;
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=1')) body = input.files;
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=2')) body = [];
        else if (path.startsWith(`/repos/${REPOSITORY}/compare/`)) body = input.compare;
        else if (path === `/repos/${REPOSITORY}/commits/${HEAD_SHA}`) body = input.commit;
        else if (path === `/repos/${REPOSITORY}/contents/package.json?ref=${LIVE_BASE_SHA}`) {
          body = { encoding: 'base64', content: encoded('5.30.0') };
        } else if (path === `/repos/${REPOSITORY}/contents/package.json?ref=${HEAD_SHA}`) {
          body = { encoding: 'base64', content: encoded('5.30.1') };
        } else if (path === `/repos/${REPOSITORY}/commits/${HEAD_SHA}/check-runs?per_page=100&page=1`) {
          body = {
            total_count: 1,
            check_runs: [{
              id: 42,
              name: 'Release Build Freshness',
              status: 'completed',
              conclusion: 'success',
              head_sha: HEAD_SHA,
              app: { slug: 'github-actions' },
              pull_requests: [{ number: PULL_NUMBER }],
            }],
          };
        } else if (path === '/graphql') body = { data: { repository: { object: input.signature } } };
        else throw new Error(`Unexpected GitHub API path ${path}`);
        return { ok: true, json: async () => body } as Response;
      };

      await expect(verifier.verifyLiveGeneratedArtifactAuthorization({
        event: input.event,
        manifest: input.manifest,
        environment: input.environment,
        token: 'test-token',
        fetchImpl,
        repositoryRoot: checkoutRoot,
        now: input.now,
      })).resolves.toMatchObject({
        requiresAuthorization: false,
        pullNumber: PULL_NUMBER,
        releaseBuildFreshness: {
          baseVersion: '5.30.0',
          headVersion: '5.30.1',
          checkRunId: 42,
          checkRunConclusion: 'success',
        },
      });
    } finally {
      rmSync(checkoutRoot, { recursive: true, force: true });
    }
  });

  it('keeps the live decision green under a wall clock far past the fixture expiry', async () => {
    // #3759 regression: the live path must consult the injected fixture clock,
    // never the system clock. Freeze the system clock far past every manifest
    // expiry and prove the exact-head live verification still authorizes.
    vi.useFakeTimers({
      now: new Date('2999-01-01T00:00:00.000Z'),
      toFake: ['Date'],
    });
    try {
      expect(Date.now()).toBe(Date.parse('2999-01-01T00:00:00.000Z'));

      const checkoutRoot = mkdtempSync(join(tmpdir(), 'generated-artifact-authorization-'));
      mkdirSync(join(checkoutRoot, '.git'));
      writeFileSync(join(checkoutRoot, '.git', 'HEAD'), `${LIVE_BASE_SHA}\n`);
      try {
        const input = authorizedInput();
        const fetchImpl: typeof fetch = async request => {
          const url = new URL(
            typeof request === 'string' ? request : request instanceof URL ? request.href : request.url,
          );
          const path = `${url.pathname}${url.search}`;
          let body: unknown;
          if (path === `/repos/${REPOSITORY}`) body = input.repositoryMetadata;
          else if (path === `/repos/${REPOSITORY}/commits/main`) body = input.runtimeCommit;
          else if (path === `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}`) body = input.livePull;
          else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=1')) body = input.files.slice(0, 100);
          else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=2')) body = input.files.slice(100);
          else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=3')) body = [];
          else if (path.startsWith(`/repos/${REPOSITORY}/compare/`)) body = input.compare;
          else if (path === `/repos/${REPOSITORY}/commits/${HEAD_SHA}`) body = input.commit;
          else if (path === '/graphql') body = { data: { repository: { object: input.signature } } };
          else throw new Error(`Unexpected GitHub API path ${path}`);
          return { ok: true, json: async () => body } as Response;
        };

        await expect(
          verifier.verifyLiveGeneratedArtifactAuthorization({
            event: input.event,
            manifest: input.manifest,
            environment: input.environment,
            token: 'test-token',
            fetchImpl,
            repositoryRoot: checkoutRoot,
            now: input.now,
          }),
        ).resolves.toMatchObject({ requiresAuthorization: true, pullNumber: PULL_NUMBER });

        // The same live input must fail closed without the injected clock once
        // the real (faked far-future) clock is consulted: expiry still bites.
        await expect(
          verifier.verifyLiveGeneratedArtifactAuthorization({
            event: input.event,
            manifest: input.manifest,
            environment: input.environment,
            token: 'test-token',
            fetchImpl,
            repositoryRoot: checkoutRoot,
          }),
        ).rejects.toThrow('generated-artifact authorization has expired');
      } finally {
        rmSync(checkoutRoot, { recursive: true, force: true });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires exact authorization for generated-path rename, copy, and deletion records', () => {
    const records: Array<{ api: ApiFile; canonical: CanonicalRecord }> = [
      {
        api: {
          status: 'renamed',
          filename: 'src/moved-generated.js',
          sha: 'b'.repeat(40),
          previous_filename: 'dist/moved-generated.js',
        },
        canonical: {
          status: 'renamed',
          filename: 'src/moved-generated.js',
          sha: 'b'.repeat(40),
          previousFilename: 'dist/moved-generated.js',
        },
      },
      {
        api: {
          status: 'copied',
          filename: 'docs/copied-generated.js',
          sha: 'c'.repeat(40),
          previous_filename: 'bridge/copied-generated.cjs',
        },
        canonical: {
          status: 'copied',
          filename: 'docs/copied-generated.js',
          sha: 'c'.repeat(40),
          previousFilename: 'bridge/copied-generated.cjs',
        },
      },
      {
        api: { status: 'removed', filename: 'dist/removed-generated.js', sha: 'd'.repeat(40) },
        canonical: {
          status: 'removed',
          filename: 'dist/removed-generated.js',
          sha: 'd'.repeat(40),
          previousFilename: null,
        },
      },
      {
        api: {
          status: 'renamed',
          filename: 'dist/moved-into-generated.js',
          sha: 'e'.repeat(40),
          previous_filename: 'src/moved-into-generated.js',
        },
        canonical: {
          status: 'renamed',
          filename: 'dist/moved-into-generated.js',
          sha: 'e'.repeat(40),
          previousFilename: 'src/moved-into-generated.js',
        },
      },
      {
        api: {
          status: 'copied',
          filename: 'bridge/copied-into-generated.cjs',
          sha: 'f'.repeat(40),
          previous_filename: 'src/copied-into-generated.ts',
        },
        canonical: {
          status: 'copied',
          filename: 'bridge/copied-into-generated.cjs',
          sha: 'f'.repeat(40),
          previousFilename: 'src/copied-into-generated.ts',
        },
      },
    ];

    for (const record of records) {
      const unauthorized = authorizedInput();
      unauthorized.files = [record.api];
      unauthorized.livePull.changed_files = 1;
      unauthorized.manifest.authorizations = [];
      expect(verifier.evaluateGeneratedArtifactAuthorization(unauthorized)).toMatchObject({
        allowed: false,
        reason: expect.stringContaining('no base-owned authorization entry'),
      });

      const authorized = authorizedInput();
      authorized.files = [record.api];
      authorized.livePull.changed_files = 1;
      const authorization = authorizationFor(authorized.manifest);
      authorization.generatedFiles = [record.canonical];
      authorization.generatedDelta = verifier.calculateGeneratedDelta([record.canonical]);
      expect(verifier.evaluateGeneratedArtifactAuthorization(authorized)).toMatchObject({
        allowed: true,
        decision: { generatedDelta: authorization.generatedDelta },
      });

      const outsideClosure = authorizedInput();
      outsideClosure.files = [record.api];
      outsideClosure.livePull.changed_files = 1;
      expect(verifier.evaluateGeneratedArtifactAuthorization(outsideClosure)).toMatchObject({
        allowed: false,
        reason: expect.stringContaining('authorized closure'),
      });
    }
  });

  it('rejects malformed, missing, and inapplicable previous filenames before scope classification', () => {
    const malformedRecords: Array<{ file: unknown; reason: string }> = [
      {
        file: { status: 'renamed', filename: 'src/missing.js', sha: 'b'.repeat(40) },
        reason: 'previousFilename must be a non-empty string',
      },
      {
        file: {
          status: 'copied',
          filename: 'src/null.js',
          sha: 'b'.repeat(40),
          previous_filename: null,
        },
        reason: 'previousFilename must be a non-empty string',
      },
      {
        file: {
          status: 'renamed',
          filename: 'src/empty.js',
          sha: 'b'.repeat(40),
          previous_filename: '',
        },
        reason: 'previousFilename must be a non-empty string',
      },
      {
        file: {
          status: 'copied',
          filename: 'src/absolute.js',
          sha: 'b'.repeat(40),
          previous_filename: '/dist/source.js',
        },
        reason: 'previousFilename is not a canonical repository path',
      },
      {
        file: {
          status: 'renamed',
          filename: 'src/dot-segment.js',
          sha: 'b'.repeat(40),
          previous_filename: 'dist/../source.js',
        },
        reason: 'previousFilename is not a canonical repository path',
      },
      {
        file: {
          status: 'copied',
          filename: 'src/double-separator.js',
          sha: 'b'.repeat(40),
          previous_filename: 'bridge//source.cjs',
        },
        reason: 'previousFilename is not a canonical repository path',
      },
      {
        file: {
          status: 'modified',
          filename: 'src/inapplicable.js',
          sha: 'b'.repeat(40),
          previous_filename: 'dist/source.js',
        },
        reason: 'previousFilename is only allowed for renamed or copied files',
      },
    ];

    for (const record of malformedRecords) {
      const input = authorizedInput();
      input.files = [record.file as ApiFile];
      input.livePull.changed_files = 1;
      expect(verifier.evaluateGeneratedArtifactAuthorization(input)).toMatchObject({
        allowed: false,
        reason: expect.stringContaining(record.reason),
      });
    }
  });

  it('treats fully paginated pull files, including an empty overflow page, as the sole file-set authority', async () => {
    const requestedPaths: string[] = [];
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ index }));
    const api = {
      get: async (path: string): Promise<unknown> => {
        requestedPaths.push(path);
        if (path.endsWith('page=1')) return firstPage;
        if (path.endsWith('page=2')) return [{ index: 100 }];
        if (path.endsWith('page=3')) return [];
        throw new Error(`Unexpected path ${path}`);
      },
    };

    await expect(verifier.fetchCompletePullFiles(api, REPOSITORY, PULL_NUMBER, 101)).resolves.toHaveLength(101);
    expect(requestedPaths).toEqual([
      `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}/files?per_page=100&page=1`,
      `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}/files?per_page=100&page=2`,
      `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}/files?per_page=100&page=3`,
    ]);
    await expect(
      verifier.fetchCompletePullFiles(
        { get: async (path: string): Promise<unknown> => (path.endsWith('page=1') ? firstPage : [{ extra: true }]) },
        REPOSITORY,
        PULL_NUMBER,
        100,
      ),
    ).rejects.toThrow('pagination is truncated or inconsistent');
    await expect(verifier.fetchCompletePullFiles(api, REPOSITORY, PULL_NUMBER, 3001)).rejects.toThrow('fully enumerable');
  });

  it('rejects malformed or truncated live pull-file evidence', () => {
    expectDenied(input => {
      input.livePull.changed_files += 1;
    }, 'malformed or truncated');
    expectDenied(input => {
      input.files = input.files.slice(1);
    }, 'malformed or truncated');
  });
  it('fetches and binds the protected main commit before live pull evidence', async () => {
    const checkoutRoot = mkdtempSync(join(tmpdir(), 'generated-artifact-authorization-'));
    mkdirSync(join(checkoutRoot, '.git'));
    writeFileSync(join(checkoutRoot, '.git', 'HEAD'), `${LIVE_BASE_SHA}\n`);

    try {
      const input = authorizedInput();
      const requestedPaths: string[] = [];
      let mainCommitRequests = 0;
      const fetchImpl: typeof fetch = async request => {
        const url = new URL(
          typeof request === 'string' ? request : request instanceof URL ? request.href : request.url,
        );
        const path = `${url.pathname}${url.search}`;
        requestedPaths.push(path);
        let body: unknown;
        if (path === `/repos/${REPOSITORY}`) body = input.repositoryMetadata;
        else if (path === `/repos/${REPOSITORY}/commits/main`) body = ++mainCommitRequests === 1 ? input.runtimeCommit : input.workflowCommit;
        else if (path === `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}`) body = input.livePull;
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=1')) body = input.files.slice(0, 100);
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=2')) body = input.files.slice(100);
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=3')) body = [];
        else if (path.startsWith(`/repos/${REPOSITORY}/compare/`)) body = input.compare;
        else if (path === `/repos/${REPOSITORY}/commits/${HEAD_SHA}`) body = input.commit;
        else if (path === '/graphql') body = { data: { repository: { object: input.signature } } };
        else throw new Error(`Unexpected GitHub API path ${path}`);
        return { ok: true, json: async () => body } as Response;
      };

      await expect(
        verifier.verifyLiveGeneratedArtifactAuthorization({
          event: input.event,
          manifest: input.manifest,
          environment: input.environment,
          token: 'test-token',
          fetchImpl,
          repositoryRoot: checkoutRoot,
          now: input.now,
        }),
      ).resolves.toMatchObject({ requiresAuthorization: true, pullNumber: PULL_NUMBER });
      expect(requestedPaths).toContain(`/repos/${REPOSITORY}/commits/main`);
      expect(requestedPaths.indexOf(`/repos/${REPOSITORY}`)).toBeLessThan(
        requestedPaths.indexOf(`/repos/${REPOSITORY}/commits/main`),
      );

      const advancedInput = authorizedInput();
      const authorizedHeadSha = 'b'.repeat(40);
      authorizationFor(advancedInput.manifest).headSha = authorizedHeadSha;
      const advancePaths: string[] = [];
      const advanceFetch: typeof fetch = async request => {
        const url = new URL(
          typeof request === 'string' ? request : request instanceof URL ? request.href : request.url,
        );
        const path = `${url.pathname}${url.search}`;
        advancePaths.push(path);
        let body: unknown;
        if (path === `/repos/${REPOSITORY}`) body = advancedInput.repositoryMetadata;
        else if (path === `/repos/${REPOSITORY}/commits/main`) body = advancedInput.runtimeCommit;
        else if (path === `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}`) body = advancedInput.livePull;
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=1')) body = advancedInput.files.slice(0, 100);
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=2')) body = advancedInput.files.slice(100);
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=3')) body = [];
        else if (path === `/repos/${REPOSITORY}/compare/${LIVE_BASE_SHA}...${HEAD_SHA}?per_page=1&page=1`) body = advancedInput.compare;
        else if (path === `/repos/${REPOSITORY}/commits/${HEAD_SHA}`) body = advancedInput.commit;
        else if (path === '/graphql') body = { data: { repository: { object: advancedInput.signature } } };
        else throw new Error(`Unexpected GitHub API path ${path}`);
        return { ok: true, json: async () => body } as Response;
      };
      await expect(verifier.verifyLiveGeneratedArtifactAuthorization({
        event: advancedInput.event,
        manifest: advancedInput.manifest,
        environment: advancedInput.environment,
        token: 'test-token',
        fetchImpl: advanceFetch,
        repositoryRoot: checkoutRoot,
        now: advancedInput.now,
      })).rejects.toThrow('authorized PR/target/head identity');
      expect(advancePaths).not.toContain(
        `/repos/${REPOSITORY}/compare/${authorizedHeadSha}...${HEAD_SHA}?per_page=100&page=1`,
      );

      const mergeBaseAdvancedInput = authorizedInput();
      const authorizedMergeBaseSha = 'c'.repeat(40);
      authorizationFor(mergeBaseAdvancedInput.manifest).mergeBaseSha = authorizedMergeBaseSha;
      const mergeBaseAdvancePaths: string[] = [];
      const mergeBaseAdvanceFetch: typeof fetch = async request => {
        const url = new URL(
          typeof request === 'string' ? request : request instanceof URL ? request.href : request.url,
        );
        const path = `${url.pathname}${url.search}`;
        mergeBaseAdvancePaths.push(path);
        let body: unknown;
        if (path === `/repos/${REPOSITORY}`) body = mergeBaseAdvancedInput.repositoryMetadata;
        else if (path === `/repos/${REPOSITORY}/commits/main`) body = mergeBaseAdvancedInput.runtimeCommit;
        else if (path === `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}`) body = mergeBaseAdvancedInput.livePull;
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=1')) body = mergeBaseAdvancedInput.files.slice(0, 100);
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=2')) body = mergeBaseAdvancedInput.files.slice(100);
        else if (path.includes(`/pulls/${PULL_NUMBER}/files`) && path.endsWith('page=3')) body = [];
        else if (path === `/repos/${REPOSITORY}/compare/${LIVE_BASE_SHA}...${HEAD_SHA}?per_page=1&page=1`) body = mergeBaseAdvancedInput.compare;
        else if (path === `/repos/${REPOSITORY}/commits/${HEAD_SHA}`) body = mergeBaseAdvancedInput.commit;
        else if (path === '/graphql') body = { data: { repository: { object: mergeBaseAdvancedInput.signature } } };
        else throw new Error(`Unexpected GitHub API path ${path}`);
        return { ok: true, json: async () => body } as Response;
      };
      await expect(verifier.verifyLiveGeneratedArtifactAuthorization({
        event: mergeBaseAdvancedInput.event,
        manifest: mergeBaseAdvancedInput.manifest,
        environment: mergeBaseAdvancedInput.environment,
        token: 'test-token',
        fetchImpl: mergeBaseAdvanceFetch,
        repositoryRoot: checkoutRoot,
        now: mergeBaseAdvancedInput.now,
      })).rejects.toThrow('authorized merge base SHA');
      expect(mergeBaseAdvancePaths).not.toContain(
        `/repos/${REPOSITORY}/compare/${authorizedMergeBaseSha}...${MERGE_BASE_SHA}?per_page=100&page=1`,
      );

      const racedInput = authorizedInput();
      const racePaths: string[] = [];
      const raceFetch: typeof fetch = async request => {
        const url = new URL(
          typeof request === 'string' ? request : request instanceof URL ? request.href : request.url,
        );
        const path = `${url.pathname}${url.search}`;
        racePaths.push(path);
        if (path === `/repos/${REPOSITORY}`) {
          return { ok: true, json: async () => racedInput.repositoryMetadata } as Response;
        }
        if (path === `/repos/${REPOSITORY}/commits/main`) {
          return { ok: true, json: async () => ({ sha: 'b'.repeat(40) }) } as Response;
        }
        throw new Error(`Unexpected GitHub API path ${path}`);
      };
      await expect(
        verifier.verifyLiveGeneratedArtifactAuthorization({
          event: racedInput.event,
          manifest: racedInput.manifest,
          environment: racedInput.environment,
          token: 'test-token',
          fetchImpl: raceFetch,
          repositoryRoot: checkoutRoot,
          now: racedInput.now,
        }),
      ).rejects.toThrow('GITHUB_SHA does not match the current protected default-main commit SHA');
      expect(racePaths).toEqual([`/repos/${REPOSITORY}`, `/repos/${REPOSITORY}/commits/main`]);
    } finally {
      rmSync(checkoutRoot, { recursive: true, force: true });
    }
  });

  it('fails closed before fetching main when metadata no longer identifies main as default', async () => {
    const checkoutRoot = mkdtempSync(join(tmpdir(), 'generated-artifact-authorization-'));
    mkdirSync(join(checkoutRoot, '.git'));
    writeFileSync(join(checkoutRoot, '.git', 'HEAD'), `${LIVE_BASE_SHA}\n`);
    const input = authorizedInput();
    input.repositoryMetadata.default_branch = 'dev';
    const requestedPaths: string[] = [];
    const fetchImpl: typeof fetch = async request => {
      const url = new URL(
        typeof request === 'string' ? request : request instanceof URL ? request.href : request.url,
      );
      requestedPaths.push(`${url.pathname}${url.search}`);
      return { ok: true, json: async () => input.repositoryMetadata } as Response;
    };

    try {
      await expect(
        verifier.verifyLiveGeneratedArtifactAuthorization({
          event: input.event,
          manifest: input.manifest,
          environment: input.environment,
          token: 'test-token',
          fetchImpl,
          repositoryRoot: checkoutRoot,
          now: input.now,
        }),
      ).rejects.toThrow('default branch is not main');
      expect(requestedPaths).toEqual([`/repos/${REPOSITORY}`]);
    } finally {
      rmSync(checkoutRoot, { recursive: true, force: true });
    }
  });
});

describe('generated-artifact authorization schema v3', () => {
  // v3 entries drop the file list; the digest alone binds the generated closure.
  function v3ManifestOf(source: Manifest): Record<string, unknown> {
    return {
      ...source,
      schemaVersion: 3,
      authorizations: source.authorizations.map(entry =>
        Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'generatedFiles')),
      ),
    };
  }

  it('accepts v3 entries without a file list and authorizes the exact closure', () => {
    const v3 = v3ManifestOf(manifest);
    const normalized = verifier.validateAuthorizationManifest(v3);
    expect(normalized).toStrictEqual(v3);

    const input = authorizedInput();
    // The live verifier passes its validated snapshot into the evaluator for revalidation.
    input.manifest = normalized as unknown as Manifest;
    expect(verifier.evaluateGeneratedArtifactAuthorization(input)).toMatchObject({ allowed: true });
  });

  it('refuses a v3 closure whose digest does not match the live generated files', () => {
    expectDenied(input => {
      input.manifest = v3ManifestOf(manifest) as unknown as Manifest;
      input.files[0] = { ...input.files[0], sha: 'b'.repeat(40) };
    }, 'outside the base-owned authorized closure');
  });

  it('refuses v3 entries that carry a file list and unknown schema versions', () => {
    const withList = { ...v3ManifestOf(manifest), authorizations: manifest.authorizations };
    expect(() => verifier.validateAuthorizationManifest(withList)).toThrow('unexpected or missing fields');

    const unknownVersion = { ...v3ManifestOf(manifest), schemaVersion: 4 };
    expect(() => verifier.validateAuthorizationManifest(unknownVersion)).toThrow('unsupported schema version');
  });

  it('refuses a v2 manifest whose entry omits the file list', () => {
    const v2WithoutList = {
      ...manifest,
      authorizations: manifest.authorizations.map(entry =>
        Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'generatedFiles')),
      ),
    };
    expect(() => verifier.validateAuthorizationManifest(v2WithoutList)).toThrow('unexpected or missing fields');
  });

  it('builds a v3 entry from a real git diff with a rename into bridge/ and a non-ASCII dist/ path', () => {
    const repo = mkdtempSync(join(tmpdir(), 'generated-artifact-builder-'));
    try {
      const git = (args: string[]): string => {
        const result = spawnSync(
          'git',
          ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
          { cwd: repo, encoding: 'utf8' },
        );
        if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(['init', '-q']);
      mkdirSync(join(repo, 'src'));
      mkdirSync(join(repo, 'bridge'));
      mkdirSync(join(repo, 'dist'));
      writeFileSync(join(repo, 'src', 'old.cjs'), 'same content\n');
      git(['add', '-A']);
      git(['commit', '-q', '-m', 'base']);
      const base = git(['rev-parse', 'HEAD']);

      git(['mv', 'src/old.cjs', 'bridge/new.cjs']);
      writeFileSync(join(repo, 'src', 'unrelated.ts'), 'export const unrelated = true;\n');
      writeFileSync(join(repo, 'dist', 'ä.js'), 'built\n');
      git(['add', '-A']);
      git(['commit', '-q', '-m', 'head']);
      const head = git(['rev-parse', 'HEAD']);

      const outFile = join(repo, 'entry.json');
      const result = spawnSync(
        process.execPath,
        [BUILDER_PATH, '--schema-version', '3', '--pull', '1', '--base', base, '--head', head, '--target', 'dev', '--owner', OWNER, '--expires', '2027-01-01T00:00:00.000Z', '--out', outFile],
        { cwd: repo, encoding: 'utf8' },
      );
      expect(result.status).toBe(0);

      const entry = JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, unknown>;
      expect(entry).not.toHaveProperty('generatedFiles');
      expect(entry.generatedDelta).toEqual(
        verifier.calculateGeneratedDelta([
          { status: 'added', filename: 'dist/ä.js', sha: git(['rev-parse', `${head}:dist/ä.js`]), previousFilename: null },
          { status: 'renamed', filename: 'bridge/new.cjs', sha: git(['rev-parse', `${head}:bridge/new.cjs`]), previousFilename: 'src/old.cjs' },
        ]),
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
