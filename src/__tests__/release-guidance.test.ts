import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = join(__dirname, '..', '..');
const CI_WORKFLOW = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf-8');
const CONTRIBUTING = readFileSync(join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf-8');
const RELEASE_SCRIPT = readFileSync(join(REPO_ROOT, 'scripts', 'release.ts'), 'utf-8');
const SHIPPING_SCRIPT = readFileSync(
  join(REPO_ROOT, 'scripts', 'plugin-shipping-surface.mjs'),
  'utf-8',
);
const PACKAGE_JSON = JSON.parse(
  readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8'),
) as { scripts?: Record<string, string> };

type ReleaseHelpers = {
  bumpVersionFiles: (version: string, dryRun: boolean, root: string, runCommand: () => void) => string[];
  regeneratePackageLock: (runCommand: (command: string, options: { cwd: string; stdio: 'inherit' }) => unknown) => void;
  syncMetadata: (runCommand: (command: string, options: { cwd: string; stdio: 'inherit' }) => unknown) => void;
};

async function loadReleaseHelpers(): Promise<ReleaseHelpers> {
  return await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'release.ts')).href) as ReleaseHelpers;
}

describe('plugin shipping release guidance', () => {
  it('verifies the committed shipping surface before CI can build it', () => {
    expect(PACKAGE_JSON.scripts?.['plugin:shipping:verify']).toBe(
      'node scripts/plugin-shipping-surface.mjs verify',
    );
    expect(CI_WORKFLOW).toMatch(
      /- name: Verify committed plugin shipping surface\n\s+run: npm run plugin:shipping:verify\n\n\s+- name: Build\n\s+run: npm run build/,
    );
  });

  it('runs the release build freshness check on main release PRs and the release tag job', () => {
    expect(CI_WORKFLOW).toContain('name: Release Build Freshness');
    expect(CI_WORKFLOW).toContain("github.base_ref == 'main'");
    expect(CI_WORKFLOW).toContain('node scripts/ci/check-release-build-freshness.mjs --commit "$TARGET_SHA"');
    expect(CI_WORKFLOW.match(/node scripts\/ci\/check-release-build-freshness\.mjs/g)?.length).toBeGreaterThanOrEqual(2);
    expect(CI_WORKFLOW).toContain('needs: release-build-freshness');
    expect(CONTRIBUTING).toContain('npm run build');
    expect(CONTRIBUTING).toContain('Release Build Freshness');
  });

  it('keeps candidate artifact containment non-authoritative and credential-free', () => {
    const ciJobs = CI_WORKFLOW.slice(0, CI_WORKFLOW.indexOf('\n  release:'));
    expect(PACKAGE_JSON.scripts?.['plugin:shipping:check-pr']).toBe(
      'node scripts/plugin-shipping-surface.mjs check-pr',
    );
    expect(CI_WORKFLOW).toMatch(/permissions:\n\s+contents: read/);
    expect(CI_WORKFLOW).not.toMatch(/pull-requests:\s*write/);
    expect(CI_WORKFLOW).toContain('ref: ${{ github.event.pull_request.head.sha }}');
    expect(CI_WORKFLOW).toContain(
      'node scripts/ci/check-no-committed-build-artifacts.mjs --base "$BASE_SHA" --head "$HEAD_SHA"',
    );
    expect(ciJobs).not.toContain('npm ci --ignore-scripts');
    expect(ciJobs).not.toContain('GH_TOKEN');
    expect(ciJobs).not.toContain('gh api');
    expect(ciJobs).not.toContain('PR_AUTHOR_ASSOCIATION');
    expect(ciJobs).not.toContain('plugin:shipping:check-pr');
    expect(ciJobs).not.toContain('claude-md-coordinator');
    expect(CONTRIBUTING).toContain('credential-free, candidate-side classifier');
    expect(CONTRIBUTING).toContain('non-authoritative for every contributor and maintainer');
    expect(CONTRIBUTING).toContain('workflow root **W**');
    expect(CONTRIBUTING).toContain('verifier/manifest root **B**');
    expect(CONTRIBUTING).toContain('final PR head **H**');
    expect(CONTRIBUTING).toContain('fresh eligible event');
    expect(CONTRIBUTING).toContain('remove this ordinary candidate check from required checks or supersede it');
    expect(CONTRIBUTING).not.toContain('cryptographically signed by that owner');
    expect(CONTRIBUTING).toContain('npm run plugin:shipping:stage');
    expect(CONTRIBUTING).toContain('Release Build Freshness');
  });

  it('uses the narrow signed maintainer transaction instead of broad staging or protected pushes', () => {
    expect(PACKAGE_JSON.scripts?.['plugin:shipping:stage']).toBe(
      'node scripts/plugin-shipping-surface.mjs stage',
    );
    expect(RELEASE_SCRIPT).toMatch(
      /npm run plugin:shipping:verify\n\s+npm run plugin:shipping:stage\n\s+git add --/,
    );
    const staged = RELEASE_SCRIPT.match(/git add -- (.+)/)?.[1].split(/\s+/);
    expect(staged).toEqual(expect.arrayContaining(['docs/REFERENCE.md', 'docs/MIGRATION.md']));
    expect(RELEASE_SCRIPT).toContain('git commit -S');
    expect(RELEASE_SCRIPT).toContain('git push origin HEAD:release/v${version}');
    expect(RELEASE_SCRIPT).not.toMatch(/git add -A\b/);
    expect(RELEASE_SCRIPT).not.toMatch(/git add -f(?:\s+--)?\s+(?:dist|bridge)\/?\b/);
    expect(SHIPPING_SCRIPT).toContain("return ['add', '-f', '--', ...normalized];");
    expect(SHIPPING_SCRIPT).not.toContain("['add', '-f', 'dist', 'bridge']");
    expect(RELEASE_SCRIPT).not.toMatch(/git push origin (?:dev|main)\b/);
    expect(RELEASE_SCRIPT).not.toMatch(/git (?:checkout|switch) main\b/);
    expect(RELEASE_SCRIPT).not.toMatch(/git merge (?:dev|main)\b/);
  });

  it('fails when required release preparation commands fail', async () => {
    const { regeneratePackageLock, syncMetadata } = await loadReleaseHelpers();
    const failing = () => { throw new Error('command failed'); };
    expect(() => regeneratePackageLock(failing)).toThrow('command failed');
    expect(() => syncMetadata(failing)).toThrow('command failed');
  });

  it.each([
    { scenario: 'stamps headings and links', dryRun: false, pending: true },
    { scenario: 'reports but does not write during dry run', dryRun: true, pending: true },
    { scenario: 'leaves released documents alone', dryRun: false, pending: false },
  ])('$scenario', async ({ dryRun, pending }) => {
    const { bumpVersionFiles } = await loadReleaseHelpers();
    const root = mkdtempSync(join(tmpdir(), 'release-guidance-'));
    try {
      mkdirSync(join(root, 'docs'));
      writeFileSync(join(root, 'package.json'), '{"version":"5.0.0"}');
      const guide = join(root, 'docs/MIGRATION.md');
      const reference = join(root, 'docs/REFERENCE.md');
      const original = pending ? '## Unreleased: Team Setup' : '## v5.0.0: Team Setup';
      const link = '[Setup](MIGRATION.md#unreleased-team-setup)';
      writeFileSync(guide, original);
      writeFileSync(reference, link);

      const run = vi.fn();
      const changes = bumpVersionFiles('5.1.0', dryRun, root, run);
      expect(run).toHaveBeenCalledTimes(dryRun ? 0 : 1);
      expect(changes.some(change => change.startsWith('docs/MIGRATION.md:'))).toBe(pending);
      const stamped = pending && !dryRun;
      expect(readFileSync(guide, 'utf8')).toBe(stamped ? '## v5.1.0: Team Setup' : original);
      expect(readFileSync(reference, 'utf8')).toBe(stamped ? '[Setup](MIGRATION.md#v510-team-setup)' : link);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
