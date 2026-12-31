import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// The merge gate of a standalone install: the skill and the helpers it imports are copied under one config directory, the built
// package stays where npm put it, and the installer records that package in scripts/lib/omc-package-root.json.
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SHA = 'a'.repeat(40);
// The gate and the helpers it imports, at the same relative places they have in the repository.
const GATE_FILES = [
  'skills/merge-gate/scripts/merge-gate.mjs',
  'skills/pr-program/scripts/collect-snapshot.mjs',
  'skills/pr-program/scripts/diff-snapshot.mjs',
  'scripts/lib/pr-protected-paths.mjs',
  'scripts/lib/windows-search.mjs',
];
const PR = {
  headRefOid: SHA,
  baseRefOid: 'c'.repeat(40),
  headRefName: 'feature',
  baseRefName: 'main',
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  reviewDecision: 'APPROVED',
  author: { login: 'author' },
};
const APPROVAL = { commit_id: SHA, state: 'APPROVED', body: '', user: { login: 'reviewer' }, author_association: 'MEMBER' };

type Call = { file: string; args: string[] };
type Reply = { code: number; stdout: string; stderr?: string };

const ok = (value: unknown): Reply => ({ code: 0, stdout: JSON.stringify(value) });

/** git and gh for one open pull request whose head a maintainer approved. Every call is recorded. */
function fakeRun(work: string, calls: Call[]) {
  return (file: string, args: string[]): Reply => {
    calls.push({ file, args });
    const key = [file, ...args].join(' ');
    if (file === process.execPath) return ok({ verdict: 'accepted' });
    if (key === 'git rev-parse --show-toplevel') return { code: 0, stdout: `${work}\n` };
    if (key === 'git rev-parse HEAD') return { code: 0, stdout: `${SHA}\n` };
    if (key === 'git rev-parse --git-common-dir') return { code: 0, stdout: `${work}\n` };
    if (key.startsWith('gh pr view ')) return ok(PR);
    if (key === 'gh repo view --json owner,name') return ok({ name: 'r', owner: { login: 'o' } });
    if (key.startsWith('gh api repos/o/r/pulls/12/reviews')) return ok([APPROVAL]);
    if (key.startsWith('gh api repos/o/r/pulls/12/files')) return ok([{ filename: 'docs/notes.md' }]);
    if (key.startsWith('gh api repos/o/r/collaborators/')) return ok({ permission: 'write' });
    if (key.startsWith('gh api graphql')) {
      return ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
    }
    throw new Error(`unexpected call: ${key}`);
  };
}

/** Copies the gate and its helpers under `root`, and returns the copied gate. */
function installGate(root: string): string {
  for (const file of GATE_FILES) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(REPO, file), target);
  }
  return join(root, 'skills', 'merge-gate', 'scripts', 'merge-gate.mjs');
}

/** A built package with the three modules the gate imports from dist/ and bin/: a verified ledger row for the head. */
function buildPackage(pkg: string): void {
  mkdirSync(join(pkg, 'dist', 'lib'), { recursive: true });
  mkdirSync(join(pkg, 'dist', 'features', 'verification-ledger'), { recursive: true });
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"type": "module"}\n');
  writeFileSync(join(pkg, 'dist', 'lib', 'worktree-paths.js'), [
    "import { join } from 'node:path';",
    'export function getProjectOmcDir(root) { return join(root, ".omc"); }',
    '',
  ].join('\n'));
  writeFileSync(join(pkg, 'dist', 'features', 'verification-ledger', 'index.js'), [
    "export function defaultLedgerPath() { return 'ledger'; }",
    `export function readLedger() { return [{ sha: '${SHA}', ref: '12', verdict: 'unit-test-verified' }]; }`,
    '',
  ].join('\n'));
  writeFileSync(join(pkg, 'bin', 'oh-my-claudecode.js'), '// omc command\n');
}

const workDirs: string[] = [];

function newWork(): string {
  const work = mkdtempSync(join(tmpdir(), 'merge-gate-standalone-'));
  workDirs.push(work);
  return work;
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('merge-gate outside the plugin tree', () => {
  it('reads the built modules through the package root the installer recorded, in a standalone install', async () => {
    const work = newWork();
    const config = join(work, 'config');
    const gate = installGate(config);
    const pkg = join(work, 'npm', 'oh-my-claude-sisyphus');
    buildPackage(pkg);
    writeFileSync(join(config, 'scripts', 'lib', 'omc-package-root.json'), `${JSON.stringify({ packageRoot: pkg })}\n`);

    const { main } = await import(pathToFileURL(gate).href);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await main(['12'], { run: fakeRun(work, []), env: {} });

    expect(error).not.toHaveBeenCalled();
    expect(code).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({ decision: 'merge_ok', reasons: [] });
  });

  it('runs the delivery check through the omc command of the recorded package', async () => {
    const work = newWork();
    const config = join(work, 'config');
    const gate = installGate(config);
    const pkg = join(work, 'npm', 'oh-my-claude-sisyphus');
    buildPackage(pkg);
    writeFileSync(join(config, 'scripts', 'lib', 'omc-package-root.json'), `${JSON.stringify({ packageRoot: pkg })}\n`);

    const { main } = await import(pathToFileURL(gate).href);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const calls: Call[] = [];
    const code = await main(['12'], {
      run: fakeRun(work, calls),
      env: { OMC_DELIVERY_CHECK_COMMAND: 'omc-check' },
      config: {},
      ledger: [{ sha: SHA, ref: '12', verdict: 'unit-test-verified' }],
    });

    expect(code).toBe(0);
    expect(calls).toContainEqual({
      file: process.execPath,
      args: [join(pkg, 'bin', 'oh-my-claudecode.js'), 'delivery', 'check', '--stage', 'merge', '--json'],
    });
  });

  it('prefers the dist of its own plugin root over a package root the installer recorded', async () => {
    const work = newWork();
    const plugin = join(work, 'plugin');
    const gate = installGate(plugin);
    buildPackage(plugin);
    const other = join(work, 'other-package');
    buildPackage(other);
    writeFileSync(join(plugin, 'scripts', 'lib', 'omc-package-root.json'), `${JSON.stringify({ packageRoot: other })}\n`);

    const { main } = await import(pathToFileURL(gate).href);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const calls: Call[] = [];
    const code = await main(['12'], {
      run: fakeRun(work, calls),
      env: { OMC_DELIVERY_CHECK_COMMAND: 'omc-check' },
      config: {},
      ledger: [{ sha: SHA, ref: '12', verdict: 'unit-test-verified' }],
    });

    expect(code).toBe(0);
    expect(calls).toContainEqual({
      file: process.execPath,
      args: [join(plugin, 'bin', 'oh-my-claudecode.js'), 'delivery', 'check', '--stage', 'merge', '--json'],
    });
  });
});
