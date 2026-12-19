import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The statechart skill ships its own node:test suite (see
// skills/statechart/scripts/package.json). It uses node:test subtests and
// context hooks that do not map onto vitest, so this wrapper runs each test
// file natively and fails with the TAP tail when one breaks. Nodes without
// type-stripping (the 20.x line `engines` still supports) load the .ts test
// files through the tsx loader instead, so the suite runs on every CI node.
// Files run as separate vitest tests so vitest's worker parallelism covers
// the heavy corpus-replay and fuzz files.
function nodeSupportsTypeStripping(): boolean {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
}

function nodeArgs(file: string): string[] {
  const base = ['--disable-warning=ExperimentalWarning', '--test', file];
  return nodeSupportsTypeStripping() ? base : ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--test', file];
}

const scriptsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'statechart', 'scripts');
const availableTests = readdirSync(join(scriptsDir, 'test'));
const leanDeterministicTests = [
  'lean-attribute.test.ts',
  'lean-cli.test.ts',
  'lean-deps.test.ts',
  'lean-render.test.ts',
  'lean-steps.test.ts',
  'lean-view.test.ts',
];
const leanLiveTest = 'lean-live.test.ts';
for (const file of [...leanDeterministicTests, leanLiveTest]) {
  if (!availableTests.includes(file)) throw new Error(`Missing required statechart suite ${file}`);
}
// Live extraction is a separate strict acceptance target, never a skipped
// fixture test. It must fail if the approved LEAN_SYSROOT is absent.
const selectedTests = process.env.STATECHART_LEAN_LIVE === '1'
  ? [leanLiveTest]
  : [
      ...availableTests.filter((f) => f.endsWith('.test.ts') && !f.startsWith('lean-')),
      ...leanDeterministicTests,
    ];
const testFiles = selectedTests
  .filter((f) => {
    // This target is offline. The unchanged upstream renderer installs npm
    // packages and belongs only in a separately provisioned rendering job.
    if (f === 'render.test.ts') return false;
    // The upstream CLI suite assumes POSIX symlinks, fifos and signals.
    // tests/native-fusion/lean-host.test.mts exercises native host behavior.
    if (process.platform === 'win32' && f === 'cli.test.ts') return false;
    return true;
  })
  // cli.test drives the full CLI once per corpus case. The dedicated Node 24 CI job runs the file
  // there in ~2 minutes instead. Every other file is in-process and keeps
  // its Node 20 coverage.
  .filter((f) => !(f === 'cli.test.ts' && !nodeSupportsTypeStripping()))
  .sort()
  .map((f) => join('test', f));
if (process.env.STATECHART_LEAN_LIVE === '1')
  testFiles.push(join('..', '..', '..', 'tests', 'native-fusion', 'lean-host.test.mts'));

// Per-file budgets: cli.test.ts drives the full CLI once per corpus case
// (hundreds of node startups — upstream gives it its own 20-minute runner),
// so it alone gets the largest budget; every other file settles well under
// a minute. cli.test runs only where type stripping is native (see the
// filter above); there, each case costs ~2s.
const FILE_TIMEOUT_MS: Record<string, number> = {
  [join('test', 'cli.test.ts')]: 1_140_000,
};

describe('statechart native suite', () => {
  for (const file of testFiles) {
    const budget = FILE_TIMEOUT_MS[file] ?? 480_000;
    it(
      `passes ${file}`,
      { timeout: budget },
      () => {
        const r = spawnSync(process.execPath, nodeArgs(file), {
          cwd: scriptsDir,
          encoding: 'utf8',
          maxBuffer: 1 << 28,
          timeout: budget - 10_000,
        });
        if (r.status !== 0) {
          const tail = (r.stdout ?? '').split('\n').slice(-80).join('\n');
          throw new Error(`statechart ${file} exited ${r.status}\n${tail}\n${r.stderr ?? ''}`);
        }
        expect(r.status).toBe(0);
      },
    );
  }
});
