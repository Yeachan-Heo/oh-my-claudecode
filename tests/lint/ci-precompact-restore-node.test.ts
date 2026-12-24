import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');
const CI = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

/**
 * Returns the raw lines of one top-level (two-space indented) job block.
 * ci.yml has no other two-space mapping keys, so the next such key ends the block.
 */
function jobBlock(job: string): string[] {
  const lines = CI.split('\n');
  const start = lines.findIndex(line => line === `  ${job}:`);
  expect(start, `job ${job} in ci.yml`).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => /^ {2}[A-Za-z0-9_-]+:$/.test(line));
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))];
}

function setupNodeVersion(block: string[]): string {
  const index = block.findIndex(line => line.trim() === '- name: Setup Node.js');
  expect(index, 'Setup Node.js step').toBeGreaterThanOrEqual(0);
  const stepEnd = block.findIndex((line, i) => i > index && /^ {6}- /.test(line));
  const step = block.slice(index, stepEnd === -1 ? undefined : stepEnd);
  const version = step.find(line => line.trim().startsWith('node-version:'))?.split(':')[1]?.trim();
  expect(version, 'node-version').toBeTruthy();
  return version!.replace(/^['"]|['"]$/g, '');
}

function jobCommands(block: string[]): string {
  return block
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
    .join('\n');
}

describe('CI PreCompact restore job install path', () => {
  // better-sqlite3 12.10+ publishes prebuilds only for Node ABIs 127/137/141/147,
  // so any `npm ci` on Node 20 compiles the addon with node-gyp. On windows-2022
  // that source build consumed 12.5 of the job's 15 minutes and the run was
  // cancelled mid-install (run 50739135989, job 156570053998, head 0912a4631b).
  it('does not compile better-sqlite3 from source on the restore suites', () => {
    expect(setupNodeVersion(jobBlock('test-precompact-restore'))).toBe('24');
  });

  it('still checks out a real install and the built restore implementation', () => {
    const block = jobBlock('test-precompact-restore');
    const commands = jobCommands(block);
    // A Node line with a prebuild must not be reached by skipping install scripts
    // or by dropping the build step: the suites assert against shipped dist.
    expect(commands).toMatch(/^run: npm ci$/m);
    expect(commands).not.toMatch(/--ignore-scripts|--omit=dev|--omit=optional/);
    expect(commands).toMatch(/^run: npm run build$/m);
  });

  it('keeps the portable restore, session-mode and interleaving coverage', () => {
    const block = jobBlock('test-precompact-restore');
    const commands = jobCommands(block);
    for (const testFile of [
      'src/hooks/__tests__/precompact-restore.test.ts',
      'src/hooks/__tests__/precompact-session-modes.test.ts',
      'src/__tests__/session-start-precompact-restore.test.ts',
    ]) {
      expect(commands).toContain(testFile);
    }
    expect(block.join('\n')).toContain("OMC_PRECOMPACT_DIST_INTERLEAVINGS: '1'");
    expect(block.join('\n')).toContain('os: [ubuntu-latest, macos-latest, windows-2022]');
  });

  it('keeps Node 20 source-build coverage in the jobs that own it', () => {
    // Moving the restore suites off Node 20 is only safe while the Node 20
    // source build stays exercised elsewhere.
    expect(setupNodeVersion(jobBlock('test-windows'))).toBe('20');
    expect(setupNodeVersion(jobBlock('test-shard'))).toBe('20');
    expect(jobBlock('native-fusion').join('\n')).toContain("node: ['20', '24']");
  });
});