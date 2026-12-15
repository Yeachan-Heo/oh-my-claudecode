import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { compareNativeUpstream } from '../../scripts/compare-native-upstream.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const contractPath = join(root, 'docs/pstack-native-capabilities.json');
const contract = JSON.parse(readFileSync(contractPath, 'utf8'));
const metadata = { nextRevision: contract.source.revision, nextVersion: contract.source.version,
  nextLastChangeRevision: contract.source.lastChangeRevision };
const hash = (value) => createHash('sha256').update(value).digest('hex');
const run = (...args) => spawnSync(process.execPath, [join(root, 'scripts/compare-native-upstream.mjs'), ...args], {
  cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
});
const cliArgs = (snapshot, input = contractPath) => ['--baseline-contract', input, '--snapshot-root', snapshot,
  '--next-revision', metadata.nextRevision, '--next-version', metadata.nextVersion,
  '--next-last-change-revision', metadata.nextLastChangeRevision];
const compare = (snapshotRoot, overrides = {}) => compareNativeUpstream({ baselineContract: contract, snapshotRoot, ...metadata, ...overrides });

function inventory(directory) {
  const rows = [];
  function visit(full, prefix = '') {
    for (const name of readdirSync(full).sort()) {
      const path = `${prefix}${name}`;
      const stat = lstatSync(join(full, name));
      if (stat.isSymbolicLink()) rows.push([path, 'symlink']);
      else if (stat.isDirectory()) visit(join(full, name), `${path}/`);
      else rows.push([path, hash(readFileSync(join(full, name))), stat.size, stat.mtimeMs, stat.mode]);
    }
  }
  visit(directory);
  return rows;
}

function fixture(t, tempRoot = tmpdir()) {
  const directory = realpathSync.native(mkdtempSync(join(tempRoot, 'omc-native-resync-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const snapshot = join(directory, 'snapshot');
  const put = (path, bytes) => {
    mkdirSync(dirname(join(snapshot, path)), { recursive: true });
    writeFileSync(join(snapshot, path), bytes);
  };
  // These are invented inert candidates, not copies or a reconstruction of upstream.
  put('README.md', '[architect](skills/architect/SKILL.md)\n[help](skills/poteto-help/SKILL.md)\n');
  put('skills/architect/SKILL.md', '# Candidate design\n\nRead the explicit local design resources.\n');
  put('skills/poteto-help/SKILL.md', '# Candidate help\n\n[adapter](../../docs/harness/claude-code.md)\n');
  put('docs/harness/claude-code.md', '# Candidate adapter\n\nInert test adapter text.\n');
  put('skills/create-verification-skill/SKILL.md', '[examples](references/feature-map-example/)\n');
  put('docs/guide/06-verify-and-ship.md', '[examples](../../skills/create-verification-skill/references/feature-map-example/)\n');
  put('skills/create-verification-skill/references/feature-map-example/README.md', '# Example candidate\n');
  put('assets/logo.png', Buffer.from([137, 80, 78, 71, 0, 255]));
  return { directory, snapshot, put };
}

test('canonicalizes temp fixtures created through a symlinked temporary directory', (t) => {
  const realTemp = realpathSync.native(tmpdir());
  const realBase = mkdtempSync(join(realTemp, 'omc-native-resync-root-'));
  const linkedBase = join(realTemp, `omc-native-resync-alias-${process.pid}-${Date.now()}`);
  symlinkSync(realBase, linkedBase, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => rmSync(linkedBase, { recursive: true, force: true }));
  t.after(() => rmSync(realBase, { recursive: true, force: true }));

  const f = fixture(t, linkedBase);
  const result = unchanged(f.snapshot, () => compare(f.snapshot));
  assert.equal(result.status, 'review-required');
  assert.equal(result.exitCode, 1);
});

function unchanged(snapshot, fn) {
  const before = inventory(snapshot);
  const contractBefore = readFileSync(contractPath);
  const result = fn();
  assert.deepEqual(inventory(snapshot), before, 'comparison must not modify snapshot bytes, members or write metadata');
  assert.deepEqual(readFileSync(contractPath), contractBefore, 'comparison must not modify baseline contract');
  return result;
}

test('portable inert candidate compares against the strict shipped baseline without any upstream checkout', (t) => {
  const f = fixture(t);
  const baselineBefore = structuredClone(contract);
  const result = unchanged(f.snapshot, () => compare(f.snapshot));
  assert.equal(result.exitCode, 1, JSON.stringify(result.issues));
  assert.equal(result.status, 'review-required');
  assert.equal(result.baselineValidationScope, 'source-inventory-only');
  assert.equal(result.baseline.fileCount, contract.sourceManifest.length);
  assert.equal(result.baseline.manifestSha256, contract.source.manifestSha256);
  assert.equal(result.candidate.fileCount, 8);
  assert.equal(result.candidate.manifestSha256, hash(JSON.stringify(result.candidate.sourceManifest)));
  assert.equal(result.reconstruction.sourceManifestMatched, false);
  assert.ok(result.files.removed.some((file) => file.path === 'LICENSE'));
  assert.match(result.metadataTrust, /caller-supplied.*not authenticated/);
  assert.match(result.evidenceBoundary, /not full native capability acceptance/);
  assert.deepEqual(contract, baselineBefore);
  t.diagnostic('Default fixtures are synthetic candidates. Actual pinned-byte/494-edge reconstruction requires explicit OMC_NATIVE_UPSTREAM_SNAPSHOT.');
});

test('reports exact raw-byte additions, changes and removals without changing inputs', (t) => {
  const f = fixture(t);
  const changed = 'skills/architect/SKILL.md';
  const removed = 'assets/logo.png';
  const added = 'skills/architect/references/raw.bin';
  const bytes = Buffer.from([0, 255, 13, 10, 36, 40, 96]);
  const changedBytes = Buffer.concat([readFileSync(join(f.snapshot, changed)), Buffer.from('\r\nraw-byte-change\r\n')]);
  f.put(changed, changedBytes);
  f.put(added, bytes);
  rmSync(join(f.snapshot, removed));
  const result = unchanged(f.snapshot, () => compare(f.snapshot));
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.files.added.map((file) => file.path), [added]);
  assert.ok(result.files.changed.some((file) => file.path === changed && file.afterSha256 === hash(changedBytes)));
  assert.equal(result.files.added[0].afterSha256, hash(bytes));
  assert.equal(result.candidate.sourceManifest.find(([path]) => path === added)[1], hash(bytes));
  assert.ok(result.files.removed.some((file) => file.path === removed && file.afterSha256 === null && file.dependencyGroup === 'support:distribution'));
  assert.ok(result.affected.capabilityIds.includes('skill:architect'));
  for (const type of ['native-resolution', 'semantic-owner']) {
    assert.ok(result.requiredDecisions.some((decision) => decision.type === type && decision.capabilityId === 'skill:architect'));
  }
});

test('scans nested/transitive references, relative imports and bounded directory members', (t) => {
  const f = fixture(t);
  const parent = 'skills/architect/references/parent.md';
  const nested = 'skills/architect/references/nested/readme.md';
  const leaf = 'skills/architect/references/nested/leaf.md';
  const module = 'skills/architect/references/nested/helper.ts';
  appendFileSync(join(f.snapshot, 'skills/architect/SKILL.md'), '\n[resources](references/parent.md)\n');
  f.put(parent, '[nested](nested/)\n[nested file](nested/readme.md)\n');
  f.put(nested, '[leaf](leaf.md)\n[absent](missing.md)\n');
  f.put(leaf, 'A leaf resource.\n');
  f.put(module, "export { helper } from './impl.js';\nimport('./dynamic.ts');\nrequire('./runtime.ts');\n");
  for (const name of ['impl', 'dynamic', 'runtime']) f.put(`skills/architect/references/nested/${name}.ts`, 'export const helper = 1;\n');
  const result = unchanged(f.snapshot, () => compare(f.snapshot));
  assert.equal(result.exitCode, 1);
  assert.ok(result.references.added.some(([from, to]) => from === parent && to === 'skills/architect/references/nested/'));
  for (const name of ['impl', 'dynamic', 'runtime']) {
    assert.ok(result.references.added.some(([from, to]) => from === module && to.endsWith(`/${name}.ts`)));
  }
  for (const path of [nested, leaf, module]) {
    assert.ok(result.candidate.expandedReferenceEdges.some(([from, target]) => from === parent && target === path), path);
  }
  assert.ok(result.references.introducedUnresolved.some((reference) => reference.from === nested && reference.target.endsWith('/missing.md')));
  assert.ok(result.affected.sourcePaths.includes('README.md'));
  assert.ok(result.affected.capabilityIds.includes('skill:poteto-mode'));
});

test('new directory members affect referrers even when the literal directory edge was already in baseline', (t) => {
  const f = fixture(t);
  const added = 'skills/create-verification-skill/references/feature-map-example/new-case.md';
  f.put(added, 'A new member of an existing directory reference.\n');
  const result = compare(f.snapshot);
  assert.equal(result.exitCode, 1);
  assert.ok(!result.references.added.some(([from, to]) => from === 'docs/guide/06-verify-and-ship.md'
    && to === 'skills/create-verification-skill/references/feature-map-example/'));
  assert.ok(result.references.expandedAdded.some(([from, to]) => from === 'docs/guide/06-verify-and-ship.md' && to === added));
  assert.ok(result.affected.sourcePaths.includes('docs/guide/06-verify-and-ship.md'));
  assert.ok(result.requiredDecisions.some((decision) => decision.type === 'resource-resolution' && decision.sourcePath === added));
});

test('missing referenced source targets are unresolved, removed edges and capability retirement decisions', (t) => {
  const f = fixture(t);
  const target = 'docs/harness/claude-code.md';
  rmSync(join(f.snapshot, target));
  const result = unchanged(f.snapshot, () => compare(f.snapshot));
  assert.equal(result.exitCode, 1);
  assert.ok(result.references.removed.some(([from, to]) => from === 'skills/poteto-help/SKILL.md' && to === target));
  assert.ok(result.references.introducedUnresolved.some((reference) => reference.from === 'skills/poteto-help/SKILL.md' && reference.target === target));
  assert.ok(result.removedCapabilities.includes('harness:claude-code-adapter'));
  assert.ok(result.requiredDecisions.some((decision) => decision.type === 'native-resolution' && decision.capabilityId === 'harness:claude-code-adapter'));
});

test('deleted native resolution and missing native headings are review gaps, not invalid pinned source', (t) => {
  const f = fixture(t);
  const baselineContract = structuredClone(contract);
  baselineContract.dependencyGroups.find((group) => group.id === 'skill:architect').nativeResolution.nativePaths
    .push('scripts/native-resolution-deleted-b5.mjs', 'skills/architect/SKILL.md#absent-native-resource-heading-b5');
  const before = structuredClone(baselineContract);
  const result = unchanged(f.snapshot, () => compare(f.snapshot, { baselineContract }));
  assert.equal(result.exitCode, 1, JSON.stringify(result.issues));
  assert.equal(result.ok, true);
  assert.ok(result.nativeResolutionGaps.some((gap) => gap.capabilityId === 'skill:architect' && gap.path === 'scripts/native-resolution-deleted-b5.mjs'));
  assert.ok(result.nativeResolutionGaps.some((gap) => gap.reason === 'native resolution anchor is missing'));
  assert.ok(result.requiredDecisions.some((decision) => decision.type === 'missing-native-resolution'));
  assert.deepEqual(baselineContract, before);
});

test('native anchors resolve headings but never code-fenced headings or unmatched slugs', (t) => {
  const f = fixture(t);
  const baselineContract = structuredClone(contract);
  baselineContract.dependencyGroups.find((group) => group.id === 'skill:architect').nativeResolution.nativePaths
    .push('skills/architect/SKILL.md#workflow', 'skills/AGENTS.md#skill-name', 'skills/architect/SKILL.md#absent-b5-heading');
  const result = unchanged(f.snapshot, () => compare(f.snapshot, { baselineContract }));
  assert.equal(result.exitCode, 1, JSON.stringify(result.issues));
  const gaps = result.nativeResolutionGaps.filter((gap) => gap.dependencyGroup === 'skill:architect');
  assert.deepEqual(gaps.map(({ path, reason }) => [path, reason]), [
    ['skills/AGENTS.md#skill-name', 'native resolution anchor is missing'],
    ['skills/architect/SKILL.md#absent-b5-heading', 'native resolution anchor is missing'],
  ]);
});

test('new unknown resources and capability kinds need classification and native/semantic owners', (t) => {
  const f = fixture(t);
  const resource = 'unknown/new-resource.dat';
  const skill = 'skills/future-capability/SKILL.md';
  const agent = 'agents/future-agent.md';
  const automation = 'automations/future-automation/FOR_AGENTS.md';
  const playbook = 'skills/future-capability/playbooks/feature.md';
  const harness = 'docs/harness/future-host.md';
  for (const path of [resource, skill, agent, automation, playbook, harness]) f.put(path, 'Invented future resource.\n');
  const result = compare(f.snapshot);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.unclassified.resources, [agent, automation, harness, playbook, skill, resource].sort());
  assert.deepEqual(result.unclassified.capabilities.map((capability) => capability.id), [
    'agent:future-agent', 'automation:future-automation', 'harness:future-host', 'playbook:future-capability', 'skill:future-capability',
  ]);
  assert.equal(result.candidate.sourceManifest.find(([path]) => path === resource)[2], null);
  assert.ok(result.requiredDecisions.some((decision) => decision.type === 'classify-capability'
    && decision.capabilityId === 'skill:future-capability' && /native resolution and semantic owner/.test(decision.reason)));
});

test('shell-looking snapshot contents stay inert with no package/script hooks and unchanged snapshot bytes', (t) => {
  const f = fixture(t);
  const sentinel = join(f.directory, 'MUST-NOT-EXIST');
  const code = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(sentinel)}, 'executed');`;
  f.put('scripts/untrusted.mjs', code);
  f.put('package.json', JSON.stringify({ scripts: { prepare: `node -e ${JSON.stringify(code)}`, postinstall: 'touch MUST-NOT-EXIST' } }));
  f.put('scripts/untrusted.sh', `#!/bin/sh\nprintf executed > '${sentinel}'\n`);
  appendFileSync(join(f.snapshot, 'skills/architect/SKILL.md'), '\n$(touch MUST-NOT-EXIST) `rm -rf example`\n[read as data](../../scripts/untrusted.mjs)\n');
  assert.equal(unchanged(f.snapshot, () => compare(f.snapshot)).exitCode, 1);
  const cli = unchanged(f.snapshot, () => run(...cliArgs(f.snapshot)));
  assert.equal(cli.status, 1, `${cli.stderr}\n${cli.stdout}`);
  assert.equal(cli.stderr, '');
  assert.equal(JSON.parse(cli.stdout).exitCode, 1);
  assert.equal(existsSync(sentinel), false);
});

test('caller metadata is explicit, untrusted, and never updates the baseline contract', (t) => {
  const f = fixture(t);
  const result = unchanged(f.snapshot, () => compare(f.snapshot, {
    nextRevision: 'a'.repeat(40), nextVersion: '0.15.52', nextLastChangeRevision: 'b'.repeat(40),
  }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.metadataChanges.length, 3);
  assert.match(result.metadataTrust, /not authenticated/);
  assert.ok(result.requiredDecisions.some((decision) => decision.type === 'source-metadata'));
});

test('rejects malformed contracts/revisions/options, path traversal and remote paths', (t) => {
  for (const value of [undefined, null, 12, []]) assert.equal(compareNativeUpstream(value).exitCode, 2);
  const f = fixture(t);
  const invalidContract = structuredClone(contract);
  invalidContract.sourceManifest[0][0] = '../outside';
  const cases = [
    { baselineContract: null }, { baselineContract: invalidContract },
    { nextRevision: 'not-a-revision' }, { nextLastChangeRevision: 'x'.repeat(40) }, { nextVersion: '$(echo bad)' },
    { snapshotRoot: f.snapshot + '/..' }, { snapshotRoot: '//server/share/snapshot' },
    { snapshotRoot: 'https://example.invalid/snapshot' }, { snapshotRoot: join(f.directory, 'absent') },
    { snapshotRoot: join(f.snapshot, 'assets/logo.png') },
  ];
  for (const overrides of cases) {
    const result = unchanged(f.snapshot, () => compare(f.snapshot, overrides));
    assert.equal(result.exitCode, 2, JSON.stringify(overrides));
    assert.equal(result.status, 'invalid-input');
    assert.ok(result.issues.length > 0);
  }
  const empty = join(f.directory, 'empty');
  mkdirSync(empty);
  assert.equal(compare(empty).exitCode, 2);
});

for (const target of ['../../outside.md', '%2e%2e/%2e%2e/outside.md', '/absolute.md', 'C:/absolute.md', 'file:///local.md', '%ZZ.md', '..\\outside.md']) {
  test(`rejects escaping or malformed local reference ${target}`, (t) => {
    const f = fixture(t);
    f.put('README.md', `[unsafe](${target})\n`);
    const result = unchanged(f.snapshot, () => compare(f.snapshot));
    assert.equal(result.exitCode, 2);
    assert.match(result.issues.join('\n'), /reference/);
  });
}

test('rejects nested/root symlinks, including a link inside the snapshot, without skipping', (t) => {
  const f = fixture(t);
  const target = join(f.directory, 'outside');
  mkdirSync(target);
  writeFileSync(join(target, 'data.md'), 'Must not be followed.\n');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  const link = join(f.snapshot, 'linked-data');
  symlinkSync(resolve(target), link, type);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(unchanged(f.snapshot, () => compare(f.snapshot)).exitCode, 2);
  rmSync(link, { recursive: true });
  symlinkSync(resolve(f.snapshot, 'skills'), link, type);
  assert.equal(compare(f.snapshot).exitCode, 2);
  rmSync(link, { recursive: true });
  const rootLink = join(f.directory, 'root-link');
  symlinkSync(resolve(f.snapshot), rootLink, type);
  assert.equal(compare(rootLink).exitCode, 2);
  assert.equal(run(...cliArgs(rootLink)).status, 2);
  const contractDirectory = join(f.directory, 'contracts');
  mkdirSync(contractDirectory);
  writeFileSync(join(contractDirectory, 'baseline.json'), JSON.stringify(contract));
  const contractLink = join(f.directory, 'contract-link');
  symlinkSync(resolve(contractDirectory), contractLink, type);
  assert.equal(run(...cliArgs(f.snapshot, join(contractLink, 'baseline.json'))).status, 2);
});

test('portable CLI emits JSON only with review1/invalid2 and has no write/fetch/install/exec mode', (t) => {
  const f = fixture(t);
  const delta = unchanged(f.snapshot, () => run(...cliArgs(f.snapshot)));
  assert.equal(delta.status, 1, `${delta.stderr}\n${delta.stdout}`);
  assert.equal(delta.stderr, '');
  assert.equal(JSON.parse(delta.stdout).status, 'review-required');
  const bad = join(f.directory, 'invalid.json');
  writeFileSync(bad, '{');
  for (const args of [[], cliArgs(f.snapshot, bad), [...cliArgs(f.snapshot), '--sync'], [...cliArgs(f.snapshot), '--write'],
    [...cliArgs(f.snapshot), '--next-version', metadata.nextVersion], [...cliArgs(f.snapshot), '--install'],
    [...cliArgs(f.snapshot), '--fetch'], [...cliArgs(f.snapshot), '--exec']]) {
    const invalid = run(...args);
    assert.equal(invalid.status, 2, invalid.stdout);
    assert.equal(invalid.stderr, '');
    const output = JSON.parse(invalid.stdout);
    assert.equal(output.status, 'invalid-input');
    assert.ok(output.issues.length > 0);
    assert.doesNotMatch(invalid.stdout, /\n\s+at /);
  }
});

if (process.env.OMC_NATIVE_UPSTREAM_SNAPSHOT !== undefined) {
  test('explicit local frozen differential reconstructs all pinned bytes/494 references and CLI identical0', () => {
    const snapshot = process.env.OMC_NATIVE_UPSTREAM_SNAPSHOT;
    const result = unchanged(snapshot, () => compare(snapshot));
    assert.equal(result.exitCode, 0, JSON.stringify(result.issues));
    assert.equal(result.status, 'identical');
    assert.equal(result.candidate.fileCount, 643);
    assert.equal(result.candidate.referenceEdgeCount, 494);
    assert.equal(result.reconstruction.comparedFileCount, 643);
    assert.equal(result.reconstruction.comparedReferenceEdgeCount, 494);
    assert.equal(result.reconstruction.sourceManifestMatched, true);
    assert.deepEqual(result.candidate.sourceManifest, contract.sourceManifest);
    assert.deepEqual(result.candidate.referenceEdges, contract.referenceEdges);
    assert.equal(result.candidate.manifestSha256, contract.source.manifestSha256);
    assert.equal(result.candidate.referenceEdgesSha256, hash(JSON.stringify(contract.referenceEdges)));
    assert.deepEqual(result.files, { added: [], changed: [], removed: [] });
    assert.deepEqual(result.affected.capabilityIds, []);
    assert.deepEqual(result.requiredDecisions, []);
    assert.deepEqual(result.references.introducedUnresolved, []);
    assert.deepEqual(result.references.unresolved.map(({ from, literal, change }) => [from, literal, change]), [
      ['skills/statechart/scripts/test/lean-live.test.ts', '../base-pkg', 'pre-existing'],
    ]);
    const cli = unchanged(snapshot, () => run(...cliArgs(snapshot)));
    assert.equal(cli.status, 0, `${cli.stderr}\n${cli.stdout}`);
    assert.equal(cli.stderr, '');
    assert.equal(JSON.parse(cli.stdout).status, 'identical');
  });
}
