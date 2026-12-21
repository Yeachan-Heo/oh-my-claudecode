import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import {
  observeWatchStatus, queryBackoffSeconds, resolveWatchChecks, selectWatchStackVerdict,
  type WatchSnapshot,
} from '../../src/features/watch-pr/index.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sourceDir = fileURLToPath(new URL('./fixtures/watch-pr/', import.meta.url));
const pin = 'c6a1d764ee9eb0308ee099e17c04e566c76128b9';
const hashes = {
  'policy.ts': '8b6cd818f8c6f73a2f0c79303733b6e86e17a73ff90cd6e7519f74202df8e502',
  'types.ts': '206685e38126405c63fd033ea0f30d0efbf22ab1d0a7582315203dc90731c7a5',
  'github.ts': '3f9b13d6cf534571b2b7f8e255d689316f794e70b47a74e1c45e1019ed17e9be',
};
// Only these reviewed declarations run. No imports, GhGitHubReader, command runner,
// polling runner, queue scheduler, process, or require enters the reference VM.
const declarations = {
  'types.ts': ['nonEmpty'],
  'github.ts': ['WatcherQueryError', 'ChecksUnavailable', 'firstLine', 'resolveChecks'],
  'policy.ts': ['assessGitHubMerge', 'conflictBlocker', 'threadBlocker', 'ciBlocker', 'gateReason', 'gateBlocker', 'readyContribution', 'classifyPr', 'selectTierMajorStackDecision', 'queryBackoffSeconds'],
};
function loadReviewedReference() {
  const selected: string[] = [];
  const provenance = JSON.parse(readFileSync(path.join(sourceDir, 'provenance.json'), 'utf8'));
  assert.equal(provenance.pin, pin);
  for (const name of ['types.ts', 'github.ts', 'policy.ts'] as const) {
    const text = readFileSync(path.join(sourceDir, `${name}.txt`), 'utf8');
    assert.equal(createHash('sha256').update(text).digest('hex'), hashes[name], `${pin}/${name} excerpt changed`);
    assert.equal(provenance.sources[name].excerptSha256, hashes[name]);
    const parsed = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const wanted of declarations[name]) {
      const found = parsed.statements.filter((node) => {
        if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) return node.name?.text === wanted;
        return ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === wanted);
      });
      assert.equal(found.length, 1, `reviewed reference declaration ${wanted}`);
      selected.push(found[0].getText(parsed).replace(/^export\s+/, ''));
    }
  }
  const js = ts.transpileModule(selected.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  return vm.runInContext(`${js}\n({assessGitHubMerge,classifyPr,selectTierMajorStackDecision,queryBackoffSeconds,resolveChecks})`, context, { timeout: 1000 });
}
const reference = loadReviewedReference();
const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const identity = (number = 7) => ({ owner: 'example', repo: 'project', number, baseRefName: 'main', headRefName: `feature-${number}`, headSha: 'a'.repeat(40) });
const open = (number = 7): Extract<WatchSnapshot, { state: 'open' }> => ({
  state: 'open', identity: identity(number), isDraft: false, mergeable: 'mergeable', mergeStateStatus: 'clean', reviewDecision: 'approved', reviewRequired: false,
  checks: { kind: 'available', source: 'gh-pr-checks', checks: [{ name: 'ci', state: 'pass' }] },
  threads: { kind: 'available', threads: [] },
});
function input(snapshots: readonly WatchSnapshot[], mode = 'stack') {
  return { schemaVersion: 1, sequence: 9, observedAt: new Date(NOW).toISOString(), mode, targets: snapshots.map((row) => row.identity), snapshots };
}
// This is a shape adapter for identical facts, not a second policy implementation.
function upstreamRow(row: WatchSnapshot) {
  const context = { owner: row.identity.owner, repo: row.identity.repo, number: row.identity.number };
  const facts = {
    context, headRefOid: row.identity.headSha, headRefName: row.identity.headRefName, baseRefName: row.identity.baseRefName,
    state: row.state.toUpperCase(), mergedAt: row.state === 'merged' ? row.mergedAt : null,
    mergeable: row.state === 'open' ? row.mergeable.toUpperCase() : 'MERGEABLE',
    mergeStateStatus: row.state === 'open' ? row.mergeStateStatus.toUpperCase() : 'CLEAN',
    reviewDecision: row.state === 'open' && row.reviewDecision !== 'none' ? row.reviewDecision.toUpperCase() : null,
    isDraft: row.state === 'open' && row.isDraft,
  };
  if (row.state !== 'open') return { kind: row.state, context, facts };
  assert.equal(row.checks.kind, 'available');
  assert.equal(row.threads.kind, 'available');
  if (row.checks.kind !== 'available' || row.threads.kind !== 'available') throw new Error('fixture requires available observations');
  const kinds = { pass: 'passed', fail: 'failed', cancel: 'failed', skipping: 'skipped', pending: 'pending' };
  const all = row.checks.checks.map((c) => ({ kind: kinds[c.state], name: c.name, reportedState: c.state.toUpperCase(), description: '', link: '', workflow: '' }));
  const failed = all.filter((c) => c.kind === 'failed');
  const pending = all.filter((c) => c.kind === 'pending');
  return {
    kind: 'open', context, facts,
    threads: row.threads.threads.filter((t) => !t.resolved && t.inScope).map((t) => ({ id: t.id, firstComment: null, isBugbot: false, bugbotReviewPasses: 0 })),
    ci: {
      kind: failed.length ? 'ci-failing' : pending.length ? 'ci-pending' : 'ci-clean',
      source: row.checks.source, all, failed, pending, hadPreviousPassingCi: false,
      github: reference.assessGitHubMerge({ mergeStateStatus: facts.mergeStateStatus, headRollupState: 'SUCCESS' }),
    },
    reviewAutomationRunning: false,
  };
}
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const native = (rows: readonly [WatchSnapshot, ...WatchSnapshot[]]) => selectWatchStackVerdict(rows, { nowMs: NOW });

test(`same-input policy against reviewed frozen functions at ${pin}`, () => {
  const green = open();
  const cases: { name: string; row: WatchSnapshot; source: string; expected: string; deviation?: string }[] = [
    { name: 'green', row: green, source: 'clear', expected: 'clear' },
    { name: 'pending', row: { ...green, checks: { kind: 'available', source: 'gh-pr-checks', checks: [{ name: 'ci', state: 'pending' }] } }, source: 'waiting', expected: 'waiting' },
    { name: 'conflict', row: { ...green, mergeable: 'conflicting' }, source: 'blocker', expected: 'blocked' },
    { name: 'failed', row: { ...green, checks: { kind: 'available', source: 'gh-pr-checks', checks: [{ name: 'ci', state: 'fail' }] } }, source: 'blocker', expected: 'blocked' },
    { name: 'unresolved thread after approval', row: { ...green, threads: { kind: 'available', threads: [{ id: 'T', resolved: false, inScope: true }] } }, source: 'blocker', expected: 'blocked' },
    { name: 'closed', row: { state: 'closed', identity: green.identity, mergedAt: null }, source: 'blocker', expected: 'blocked' },
    { name: 'merged', row: { state: 'merged', identity: green.identity, mergedAt: new Date(NOW - 1).toISOString() }, source: 'clear', expected: 'allMerged', deviation: 'native separates actual merge completion from readiness' },
    { name: 'BLOCKED with SUCCESS head rollup', row: { ...green, mergeStateStatus: 'blocked' }, source: 'clear', expected: 'blocked', deviation: 'native never overrides the aggregate BLOCKED gate' },
    { name: 'unknown mergeability', row: { ...green, mergeable: 'unknown' }, source: 'clear', expected: 'waiting', deviation: 'native waits for computed mergeability' },
    { name: 'unknown aggregate', row: { ...green, mergeStateStatus: 'unknown' }, source: 'clear', expected: 'waiting', deviation: 'native waits for computed aggregate' },
    { name: 'behind base', row: { ...green, mergeStateStatus: 'behind' }, source: 'clear', expected: 'blocked', deviation: 'native preserves behind-base guardrail' },
    { name: 'unstable aggregate', row: { ...green, mergeStateStatus: 'unstable' }, source: 'clear', expected: 'blocked', deviation: 'native blocks non-passing aggregate with no pending check' },
    { name: 'required approval', row: { ...green, reviewDecision: 'none', reviewRequired: true }, source: 'clear', expected: 'blocked', deviation: 'native requires branch-protection approval' },
    { name: 'draft', row: { ...green, isDraft: true }, source: 'blocker', expected: 'waiting', deviation: 'native retains its existing draft wait; no allow-draft bypass' },
    { name: 'changes requested', row: { ...green, reviewDecision: 'changes_requested' }, source: 'blocker', expected: 'blocked' },
  ];
  for (const c of cases) {
    assert.equal(reference.selectTierMajorStackDecision([upstreamRow(c.row)]).kind, c.source, `source ${c.name}`);
    assert.equal(native([c.row]).kind, c.expected, `native ${c.name}: ${c.deviation ?? 'equivalent decision'}`);
    const normalizedSource = c.source === 'blocker' ? 'blocked' : c.source;
    assert.equal(Boolean(c.deviation), normalizedSource !== c.expected, `classify every semantic deviation: ${c.name}`);
  }
});

test('same-input stack priority is tier-major, including blockers above a waiting frontier', () => {
  const gate = { ...open(1), reviewDecision: 'changes_requested' as const };
  const ci = { ...open(2), checks: { kind: 'available' as const, source: 'gh-pr-checks' as const, checks: [{ name: 'ci', state: 'fail' as const }] as const } };
  const threads = { ...open(3), threads: { kind: 'available' as const, threads: [{ id: 'T', resolved: false, inScope: true }] } };
  const conflict = { ...open(4), mergeable: 'conflicting' as const };
  for (const [rows, tier, sourceKind, number] of [
    [[gate, ci, threads, conflict], 'conflict', 'merge-conflicts', 4],
    [[gate, ci, threads], 'threads', 'review-threads', 3],
    [[gate, ci], 'ci', 'failing-checks', 2],
    [[gate], 'gate', 'merge-gate', 1],
  ] as const) {
    const actual = native(rows);
    assert.equal(actual.kind, 'blocked');
    if (actual.kind !== 'blocked') throw new Error('expected blocker');
    assert.equal(actual.tier, tier);
    assert.equal(actual.target.number, number);
    const source = reference.selectTierMajorStackDecision(rows.map(upstreamRow));
    assert.equal(source.blocker.kind, sourceKind);
    assert.equal(source.blocker.pr.number, number);
  }
});

test('actual frozen check resolver rejects empty/unavailable fast and GraphQL reads without network', async () => {
  const context = { owner: 'example', repo: 'project', number: 7 };
  for (const fast of [{ kind: 'checks', checks: [] }, { kind: 'unusable', exitCode: 29, stderr: 'unavailable' }]) {
    await assert.rejects(reference.resolveChecks({
      checksFastPath: async () => fast,
      checkRollupPage: async () => ({ checks: [], endCursor: null }),
    }, context), (error: { failure?: { kind?: string } }) => error.failure?.kind === 'checks-unavailable');
  }
  assert.equal(resolveWatchChecks([], []).kind, 'unavailable');
  const row = { ...open(), checks: { kind: 'configured-none' as const, evidence: 'branch protection and workflows inspected', firstSeen: { identity: identity(), observedAt: new Date(NOW - 60_000).toISOString() } } };
  assert.equal(native([row]).kind, 'clear'); // Deliberate extension, not an unavailable-read override.
  assert.equal(selectWatchStackVerdict([row], { nowMs: NOW - 1 }).kind, 'waiting');
  for (let failures = 1; failures <= 8; failures++) assert.equal(queryBackoffSeconds(10, failures), reference.queryBackoffSeconds(10, failures));
});

const require = createRequire(import.meta.url);
const cli = path.join(root, 'src/features/watch-pr/cli.ts');
const tsx = pathToFileURL(require.resolve('tsx')).href;
function run(args: string[], stdin?: string) {
  const result = spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd: root, input: stdin, encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '' } });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, result.stderr);
  return { result, envelope: JSON.parse(lines[0]) };
}

test('real one-shot CLI reads stdin, emits one stamped JSON observation, and returns distinct failures', () => {
  const green = open();
  const ready = run(['--status-only'], JSON.stringify(input([green])));
  assert.equal(ready.result.status, 0);
  assert.equal(ready.result.stderr, '');
  assert.deepEqual({ schemaVersion: ready.envelope.schemaVersion, sequence: ready.envelope.sequence, observedAt: ready.envelope.observedAt, mergeAuthorized: ready.envelope.mergeAuthorized, queueComplete: ready.envelope.queueComplete }, { schemaVersion: 1, sequence: 9, observedAt: new Date(NOW).toISOString(), mergeAuthorized: false, queueComplete: false });
  assert.equal(ready.envelope.verdict.kind, 'clear');
  for (const [row, expected] of [
    [{ ...green, mergeable: 'conflicting' }, 2],
    [{ ...green, threads: { kind: 'available', threads: [{ id: 'T', resolved: false, inScope: true }] } }, 3],
    [{ ...green, checks: { kind: 'available', source: 'gh-pr-checks', checks: [{ name: 'ci', state: 'cancel' }] } }, 4],
    [{ ...green, mergeable: 'unknown' }, 5],
    [{ ...green, mergeStateStatus: 'blocked' }, 6],
    [{ ...green, checks: { kind: 'unavailable', failure: { kind: 'command-exit', retryable: true, code: 29, detail: 'captured query failed' } } }, 7],
  ] as const) {
    const actual = run(['--status-only', '--input', '-'], JSON.stringify(input([row])));
    assert.equal(actual.result.status, expected);
    assert.equal(actual.envelope.exitCode, expected);
    assert.equal(actual.envelope.queueComplete, false);
    if (expected === 7) assert.equal(actual.envelope.verdict.failure.code, 29);
  }
  const queued = run(['--status-only'], JSON.stringify(input([green], 'queued-stack')));
  assert.equal(queued.result.status, 5);
  assert.equal(queued.envelope.verdict.reason, 'merge-queue');
  const merged: WatchSnapshot = { state: 'merged', identity: identity(), mergedAt: new Date(NOW - 1).toISOString() };
  const complete = run(['--status-only'], JSON.stringify(input([merged], 'queued-stack')));
  assert.equal(complete.result.status, 0);
  assert.equal(complete.envelope.queueComplete, true);
  assert.equal(complete.envelope.mergeAuthorized, false);
});

test('real CLI rejects non-finite timestamps instead of clearing a no-checks gate', () => {
  const firstSeen = { identity: identity(), observedAt: new Date(NOW - 60_000).toISOString() };
  for (const checks of [
    { kind: 'configured-none' as const, evidence: 'configuration inspected', firstSeen },
    { kind: 'available' as const, source: 'gh-pr-checks' as const, checks: [{ name: 'paths', state: 'skipping' as const }] as const, firstSeen },
  ]) {
    for (const invalid of ['2026-12-13T12:00:00+24:00', '2026-12-13T12:00:00+99:99', '2026-12-13T12:00:00+00:99']) {
      for (const value of [
        { ...input([{ ...open(), checks }]), observedAt: invalid },
        input([{ ...open(), checks: { ...checks, firstSeen: { identity: identity(), observedAt: invalid } } }]),
      ]) {
        const actual = run(['--status-only'], JSON.stringify(value));
        assert.equal(actual.result.status, 1, `${checks.kind}: ${invalid}`);
        assert.equal(actual.envelope.kind, 'ERROR');
        assert.equal(actual.envelope.exitCode, 1);
        assert.equal(actual.envelope.mergeAuthorized, false);
      }
    }
  }
});

test('real status-only CLI confirms nonempty all-skipped checks and resets on a changed head', () => {
  const checks = { kind: 'available' as const, source: 'gh-pr-checks' as const, checks: [{ name: 'paths', state: 'skipping' as const }] as const };
  const row = { ...open(), checks };
  const before = run(['--status-only'], JSON.stringify(input([row])));
  assert.equal(before.result.status, 5);
  const firstSeen = { identity: identity(), observedAt: new Date(NOW - 60_000).toISOString() };
  const ready = run(['--status-only'], JSON.stringify(input([{ ...row, checks: { ...checks, firstSeen } }])));
  assert.equal(ready.result.status, 0);
  assert.equal(ready.envelope.verdict.kind, 'clear');
  assert.equal(ready.envelope.mergeAuthorized, false);
  const newHead = run(['--status-only'], JSON.stringify(input([{ ...row, identity: { ...identity(), headSha: 'b'.repeat(40) }, checks: { ...checks, firstSeen } }])));
  assert.equal(newHead.result.status, 5);
  assert.equal(newHead.envelope.verdict.kind, 'waiting');
});

test('real CLI rejects FIFO and symlink-to-FIFO input without blocking', (t) => {
  if (process.platform === 'win32') return t.skip('FIFO inputs are POSIX-only');
  const directory = mkdtempSync(path.join(tmpdir(), 'omc-watch-pr-fifo-'));
  try {
    const fifo = path.join(directory, 'observation.fifo');
    const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    if (made.status !== 0) return t.skip('mkfifo unavailable');
    const link = path.join(directory, 'observation-link.json');
    symlinkSync(fifo, link);
    const started = Date.now();
    for (const target of [fifo, link]) {
      const invalid = run(['--status-only', '--input', target]);
      assert.equal(invalid.result.status, 1);
      assert.equal(invalid.envelope.kind, 'ERROR');
      assert.equal(invalid.envelope.exitCode, 1);
      assert.equal(invalid.envelope.mergeAuthorized, false);
    }
    assert.ok(Date.now() - started < 10_000);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI validates file input and fails closed on malformed data, paths, flags, and oversized input', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'omc-watch-pr-'));
  try {
    const file = path.join(directory, 'observation.json');
    const value = input([open()], 'single');
    writeFileSync(file, JSON.stringify(value));
    assert.equal(run(['--status-only', '--input', file]).result.status, 0);
    const large = {
      ...open(),
      checks: {
        kind: 'available', source: 'gh-pr-checks',
        checks: Array.from({ length: 10_000 }, (_, index) => ({ name: `ci-${index}-${'x'.repeat(20)}`, state: 'pass' as const })),
      },
      threads: {
        kind: 'available',
        threads: Array.from({ length: 10_000 }, (_, index) => ({ id: `thread-${index}-${'y'.repeat(20)}`, resolved: false, inScope: true })),
      },
    };
    const largeText = JSON.stringify(input([large], 'single'));
    assert.ok(Buffer.byteLength(largeText) > 1024 * 1024);
    const largeResult = run(['--status-only'], largeText);
    assert.equal(largeResult.result.status, 3);
    assert.notEqual(largeResult.envelope.kind, 'ERROR');
    const changed = json(value);
    changed.snapshots[0].identity.headSha = 'b'.repeat(40);
    for (const [args, body] of [
      [['--status-only'], '{bad JSON'],
      [['--status-only'], JSON.stringify(changed)],
      [['--status-only'], ' '.repeat(1024 * 1024 + 1)],
      [['--status-only', '--input', path.join(directory, 'missing.json')], undefined],
      [['--status-only', '--input', directory], undefined],
      [['--watch'], JSON.stringify(value)],
      [[], JSON.stringify(value)],
    ] as const) {
      const invalid = run([...args], body);
      assert.equal(invalid.result.status, 1);
      assert.equal(invalid.envelope.kind, 'ERROR');
      assert.equal(invalid.envelope.exitCode, 1);
      assert.equal(invalid.envelope.mergeAuthorized, false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
