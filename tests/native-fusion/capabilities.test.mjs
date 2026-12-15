import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { validateNativeCapabilities, validateNativeSourceInventory } from '../../scripts/check-native-capabilities.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = JSON.parse(readFileSync(new URL('../../docs/pstack-native-capabilities.json', import.meta.url), 'utf8'));
const fresh = () => structuredClone(source);
const check = (value) => validateNativeCapabilities(value, { root });
const run = (script, args = [], options = {}) => spawnSync(process.execPath, [join(root, script), ...args], {
  cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000, ...options,
});

// This suite covers deterministic inventory validation, not host routing, Vitest,
// type/lint coverage, semantic audit execution or upstream behavior equivalence.
test('baseline is valid without upstream installed and recomputes native SHA256 metadata', () => {
  const result = check(fresh());
  assert.deepEqual(result.issues, []);
  assert.equal(result.ok, true);
  assert.equal(result.capabilityCount, 65);
  assert.equal(result.sourceFileCount, 643);
  assert.equal(result.referenceEdgeCount, 494);
  assert.equal(result.validationScope, 'native-capabilities');
  assert.equal(result.sourceResolutions.length, 643);
  assert.equal(result.referenceResolutions.length, 494);
  assert.equal(result.referenceResolutions.reduce((count, edge) => count + edge.targets.length, 0), 551);
  assert.ok(result.nativeTargets.length > 30);
  const target = result.nativeTargets.find((entry) => entry.path === 'skills/architect/SKILL.md');
  assert.equal(target.sha256, createHash('sha256').update(readFileSync(join(root, target.path))).digest('hex'));
});

test('source inventory helper is explicitly weaker than native acceptance and keeps immutable guards', () => {
  const baseline = validateNativeSourceInventory(fresh());
  assert.equal(baseline.ok, true, baseline.issues.join('\n'));
  assert.equal(baseline.validationScope, 'source-inventory-only');
  assert.deepEqual(baseline.nativeTargets, []);
  assert.equal(baseline.sourceFileCount, 643);
  assert.equal(baseline.referenceEdgeCount, 494);
  assert.ok(baseline.sourceResolutions.filter((entry) => entry.disposition === 'adapted')
    .every((entry) => entry.nativeTargetStatus === 'not-checked'));
  const deletedNative = fresh();
  deletedNative.dependencyClosure.fileOverrides.find((entry) => entry.sourcePath === 'skills/typescript-best-practices/references/patterns.md')
    .nativePaths.push('scripts/deleted-native-resolution.mjs');
  assert.equal(validateNativeSourceInventory(deletedNative).ok, true);
  assert.equal(check(deletedNative).ok, false);
  assert.equal(validateNativeCapabilities(deletedNative, { root, checkNativeFiles: false }).ok, false);
  const invalidPin = fresh();
  invalidPin.source.revision = '0'.repeat(40);
  assert.equal(validateNativeSourceInventory(invalidPin).ok, false);
  const invalidEdges = fresh();
  invalidEdges.referenceEdges.pop();
  assert.equal(validateNativeSourceInventory(invalidEdges).ok, false);
  const invalidClaim = fresh();
  invalidClaim.capabilities[0].evidence.semanticStatus = 'proven';
  assert.equal(validateNativeSourceInventory(invalidClaim).ok, false);
});

test('source inventory helper performs no native filesystem reads or registry lookup', () => {
  const probe = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { validateNativeSourceInventory } from './scripts/check-native-capabilities.mjs';
    const contract = JSON.parse(fs.readFileSync('./docs/pstack-native-capabilities.json', 'utf8'));
    let nativeReads = 0;
    for (const name of ['readFileSync', 'realpathSync', 'statSync']) {
      fs[name] = () => { nativeReads++; throw new Error('native filesystem read is forbidden'); };
    }
    syncBuiltinESMExports();
    const result = validateNativeSourceInventory(contract);
    process.stdout.write(JSON.stringify({ok:result.ok,scope:result.validationScope,nativeReads,issues:result.issues}));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, scope: 'source-inventory-only', nativeReads: 0, issues: [] });
});

test('CLI accepts the shipped contract and states its evidence boundary', () => {
  const result = run('scripts/check-native-capabilities.mjs');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /65\/65 IDs/);
  assert.match(result.stdout, /semantic audits remain unproven/);
});

const resource = (contract, path) => contract.dependencyClosure.fileOverrides.find((entry) => entry.sourcePath === path);
const group = (contract, id) => contract.dependencyGroups.find((entry) => entry.id === id);

test('unshipped resources retain explicit deferrals instead of skill-only adaptations', () => {
  const result = check(fresh());
  assert.equal(result.ok, true, result.issues.join('\n'));
  for (const [sourcePath, owner] of [
    ['skills/create-verification-skill/references/feature-map-example/create-note.md', 'create-verification-skill'],
    ['skills/create-verification-skill/references/feature-map-example/README.md', 'create-verification-skill'],
    ['skills/create-verification-skill/references/feature-map-example/search.md', 'create-verification-skill'],
    ['skills/poteto-mode/scripts/watch-pr/cli.ts', 'babysit'],
    ['skills/poteto-mode/scripts/watch-pr/github.ts', 'babysit'],
    ['skills/poteto-mode/scripts/watch-pr/render.ts', 'babysit'],
    ['skills/show-me-your-work/references/decision-log-template.tsv', 'show-me-your-work'],
    ['skills/show-me-your-work/scripts/log.sh', 'show-me-your-work'],
  ]) {
    const override = resource(source, sourcePath);
    assert.equal(override.disposition, 'deferred', sourcePath);
    assert.equal(override.owner, owner);
    assert.deepEqual(override.nativePaths, []);
    assert.match(override.reason, /not shipped.*deferred under B5/);
    const resolution = result.sourceResolutions.find((entry) => entry.sourcePath === sourcePath);
    assert.equal(resolution.nativeTargetStatus, 'not-applicable');
    const removed = fresh();
    removed.dependencyClosure.fileOverrides = removed.dependencyClosure.fileOverrides.filter((entry) => entry.sourcePath !== sourcePath);
    assert.match(check(removed).issues.join('\n'), /separate source resource requires an explicit file override/);
    const runnable = fresh();
    resource(runnable, sourcePath).nativePaths.push(`skills/${owner}/SKILL.md`);
    assert.match(check(runnable).issues.join('\n'), /deferred resolution cannot claim runnable native targets/);
  }
});

test('quality capabilities map owners without claiming implemented modes or audit evidence', () => {
  for (const [id, owner, mode] of [
    ['skill:no-comments', 'ai-slop-cleaner', '--comments'],
    ['agent:comment-sicko', 'ai-slop-cleaner', '--comments'],
    ['skill:no-prose', 'ai-slop-cleaner', '--agent-docs'],
    ['skill:unslop', 'technical-writing', '--unslop'],
  ]) {
    const capability = source.capabilities.find((entry) => entry.id === id);
    assert.equal(capability.native.status, 'mapped');
    assert.equal(Object.hasOwn(capability.native, 'mode'), false);
    assert.deepEqual(capability.native.entryNames, [owner]);
    assert.deepEqual(capability.native.paths, [`skills/${owner}/SKILL.md`]);
    assert.deepEqual(group(source, id).nativeResolution.nativePaths, capability.native.paths);
    assert.deepEqual(capability.evidence.testPaths, ['tests/native-fusion/capabilities.test.mjs']);
    for (const mutate of [
      (entry) => { entry.native.status = 'local-contract-implemented'; },
      (entry) => { entry.native.mode = mode; },
      (entry) => { entry.native.mode = null; },
      (entry) => { entry.native.entryNames = ['architect']; entry.native.paths = ['skills/architect/SKILL.md']; },
      (entry) => { entry.native.paths.push('scripts/check-native-capabilities.mjs'); },
      (entry) => { entry.evidence.testPaths.push('tests/native-fusion/quality-audit.test.mjs'); },
      (entry) => { entry.evidence.claim = 'Local deterministic contract validation implemented; semantic audit unproven. Synthetic tests do not establish an actual audit or blinded ablation.'; },
    ]) {
      const contract = fresh();
      mutate(contract.capabilities.find((entry) => entry.id === id));
      for (const result of [check(contract), validateNativeSourceInventory(contract)]) {
        assert.equal(result.ok, false, id);
        assert.match(result.issues.join('\n'), /quality owner|unsupported evidence claim/);
      }
    }
  }
});

const mutations = [
  ['missing ID', (c) => { c.capabilities.shift(); }, /missing ID skill:architect/],
  ['duplicate ID', (c) => { c.capabilities.push(structuredClone(c.capabilities[0])); }, /duplicate skill:architect/],
  ['unknown ID', (c) => { c.capabilities[0].id = 'skill:unknown'; }, /unknown ID skill:unknown/],
  ['dangling native target', (c) => { c.capabilities[0].native.paths.push('scripts/not-a-native-target.mjs'); }, /native file unavailable: scripts\/not-a-native-target/],
  ['escaping native target', (c) => { c.capabilities[0].native.paths.push('../outside.mjs'); }, /invalid native path/],
  ['dangling capability dependency', (c) => { c.capabilities[0].dependsOn.push('skill:not-in-inventory'); }, /dangling capability dependency skill:not-in-inventory/],
  ['removed dependency group', (c) => { c.dependencyGroups.pop(); }, /missing dependency group/],
  ['dangling source dependency', (c) => { c.referenceEdges[0][1] = 'skills/absent/references/absent.md'; }, /dangling dependency skills\/absent/],
  ['incomplete reference closure', (c) => { c.referenceEdges.pop(); }, /reference edge inventory SHA256 mismatch/],
  ['missing pinned source', (c) => { c.sourceManifest.pop(); }, /expected exactly 643/],
  ['modified source hash', (c) => { c.sourceManifest[0][1] = '0'.repeat(64); }, /pinned source manifest SHA256 mismatch/],
  ['duplicate source path', (c) => { c.sourceManifest.push(c.sourceManifest[0]); }, /duplicate source path/],
  ['invalid research disposition', (c) => { c.capabilities[0].researchDisposition = 'implemented'; }, /invalid researchDisposition/],
  ['invalid implementation status', (c) => { c.capabilities[0].native.status = 'absorbed'; }, /invalid implementation status/],
  ['empty constraints', (c) => { c.capabilities[0].criticalConstraints = []; }, /criticalConstraints: must not be empty/],
  ['missing constraints', (c) => { delete c.capabilities[0].criticalConstraints; }, /criticalConstraints: expected an array/],
  ['empty constraint statement', (c) => { c.capabilities[0].criticalConstraints = ['']; }, /meaningful nonempty statements/],
  ['unregistered alias', (c) => { c.capabilities[0].native.entryNames = ['no-comments']; }, /not canonical in registry/],
  ['dangling evidence test', (c) => { c.capabilities[0].evidence.testPaths.push('tests/native-fusion/absent.test.mjs'); }, /native file unavailable: tests\/native-fusion\/absent/],
  ['non-test evidence path', (c) => { c.capabilities[0].evidence.testPaths.push('docs/CREDITS.md'); }, /evidence is not a test path/],
  ['unsupported semantic proof', (c) => { c.capabilities[0].evidence.semanticStatus = 'proven'; }, /unsupported evidence claim/],
  ['unsupported evidence status', (c) => { c.capabilities[0].evidence.status = 'passed'; }, /unsupported evidence claim/],
  ['unsupported prose claim', (c) => { c.capabilities[0].evidence.claim = 'Semantic equivalence proven by matching headings.'; }, /unsupported evidence claim/],
  ['unsupported evidence field', (c) => { c.capabilities[0].evidence.semanticAuditComplete = true; }, /unsupported evidence claim field/],
  ['unsupported source completion', (c) => { c.dependencyGroups[0].status = 'implemented'; }, /cannot claim implementation/],
  ['quality mode drift', (c) => { c.capabilities.find((x) => x.id === 'skill:no-comments').native.mode = '--agent-docs'; }, /quality owner must remain mapped only/],
  ['deferred work marked complete', (c) => { c.followUps[0].status = 'done'; }, /must remain explicitly deferred/],
  ['missing license', (c) => { delete c.source.license; }, /MIT author/],
  ['unexpected pin', (c) => { c.source.revision = '0'.repeat(40); }, /unexpected upstream pin/],
  ['machine-specific path', (c) => { c.capabilities[0].native.paths = ['C:/private/cache/target.md']; }, /machine cache\/research paths/],
  ['missing group resolution', (c) => { delete c.dependencyGroups[0].nativeResolution; }, /missing native resolution object/],
  ['missing directory member resolution', (c) => { c.dependencyClosure.fileOverrides = c.dependencyClosure.fileOverrides.filter((r) => r.sourcePath !== 'skills/poteto-mode/playbooks/feature.md'); }, /separate source resource requires an explicit file override/],
  ['second native resolution target missing', (c) => { resource(c, 'skills/typescript-best-practices/references/patterns.md').nativePaths.splice(1, 0, 'scripts/absent-second-resource.mjs'); }, /native file unavailable: scripts\/absent-second-resource/],
  ['transitive native resource missing', (c) => { resource(c, 'skills/poteto-mode/playbooks/feature.md').nativePaths[0] = 'skills/map/playbooks/absent-feature.md'; }, /native file unavailable: skills\/map\/playbooks\/absent-feature/],
  ['bad native anchor', (c) => { group(c, 'skill:principle-prove-it-works').nativeResolution.nativePaths.push('skills/principles/SKILL.md#no-such-principle'); }, /native anchor unavailable/],
  ['malformed native anchor', (c) => { group(c, 'skill:principle-prove-it-works').nativeResolution.nativePaths.push('skills/principles/SKILL.md#'); }, /invalid native anchor reference/],
  ['noncanonical resolution owner', (c) => { group(c, 'skill:arena').nativeResolution.owner = 'missing-owner'; }, /resolution owner is not canonical/],
  ['missing canonical skill target', (c) => { group(c, 'skill:architect').nativeResolution.nativePaths = ['skills/arena/SKILL.md']; }, /missing native target skills\/architect\/SKILL.md/],
  ['missing second canonical method target', (c) => { group(c, 'skill:poteto-mode').nativeResolution.nativePaths.pop(); }, /missing native target skills\/team\/SKILL.md/],
  ['named method deferred instead of resolved', (c) => { group(c, 'skill:architect').nativeResolution = { disposition: 'deferred', nativePaths: [], owner: 'architect', reason: 'An arbitrary fallback must not erase a native named method mapping.' }; }, /named method must resolve through its canonical native entry/],
  ['resource mapped only to skill prose', (c) => { resource(c, 'skills/typescript-best-practices/references/patterns.md').nativePaths = ['skills/typescript-best-practices/SKILL.md']; }, /distinct native resource target/],
  ['unmapped no-edge resource', (c) => { c.dependencyClosure.fileOverrides = c.dependencyClosure.fileOverrides.filter((r) => r.sourcePath !== 'skills/show-me-your-work/references/decision-log-template.tsv'); }, /separate source resource requires an explicit file override/],
  ['unsupported runnable resolution', (c) => { group(c, 'automation:benny').nativeResolution.nativePaths = ['skills/execute/SKILL.md']; }, /unsupported resolution cannot claim runnable native targets/],
  ['host resolution reclassified as runnable', (c) => { group(c, 'automation:benny').nativeResolution = { disposition: 'adapted', nativePaths: ['skills/execute/SKILL.md'], owner: 'execute', reason: 'This spoofed source resolution cannot add unsupported host controls.' }; }, /unsupported host dependency cannot be reclassified as runnable/],
  ['host capability reclassified as mapped', (c) => { const cap = c.capabilities.find((r) => r.id === 'skill:make-bot-ui'); cap.native.status = 'mapped'; cap.native.paths = ['skills/execute/SKILL.md']; cap.native.entryNames = ['execute']; }, /Cursor host-only capability must remain unsupported/],
  ['distribution claimed as runtime', (c) => { group(c, 'support:distribution').nativeResolution = { disposition: 'adapted', nativePaths: ['skills/map/SKILL.md'], owner: 'map', reason: 'A plugin logo cannot become a native method through relabeling.' }; }, /distribution must remain explicitly not-carried/],
  ['deferred resolution with runnable target', (c) => { group(c, 'skill:statechart').nativeResolution.nativePaths.push('skills/statechart/scripts/statechart.ts'); }, /deferred resolution cannot claim runnable native targets/],
  ['unknown file override', (c) => { c.dependencyClosure.fileOverrides.push({ ...resource(c, 'skills/typescript-best-practices/references/patterns.md'), sourcePath: 'skills/unknown/resource.md' }); }, /unknown override source path/],
  ['duplicate file override', (c) => { c.dependencyClosure.fileOverrides.push(structuredClone(c.dependencyClosure.fileOverrides[0])); }, /duplicate override source path/],
  ['closure marked proven', (c) => { c.dependencyClosure.semanticStatus = 'proven'; }, /only structural-only \/ semantic unproven/],
  ['closure completion spoof', (c) => { c.dependencyClosure.complete = true; }, /unsupported dependency closure claim field/],
  ['resolution semantic proof spoof', (c) => { c.dependencyGroups[0].nativeResolution.semanticStatus = 'proven'; }, /unsupported native resolution field or completion claim/],
  ['resolution research-cache path', (c) => { resource(c, 'skills/typescript-best-practices/references/patterns.md').nativePaths.push('.omc/artifacts/frozen/target.md'); }, /machine cache\/research paths/],
  ['resolution machine-cache path', (c) => { resource(c, 'skills/typescript-best-practices/references/patterns.md').nativePaths.push('C:/private/plugins/cache/target.md'); }, /machine cache\/research paths/],
  ['malformed resolution paths', (c) => { resource(c, 'skills/typescript-best-practices/references/patterns.md').nativePaths = [null, 42]; }, /expected a native file reference/],
  ['runtime host relabeled as deferred', (c) => { c.runtimeDependencies.find((r) => r.id === 'cursor-host').status = 'deferred'; }, /Cursor host controls must remain unsupported/],
  ['runtime host runnable targets', (c) => { c.runtimeDependencies.find((r) => r.id === 'cursor-host').nativePaths = ['skills/execute/SKILL.md']; }, /runtime dependency cannot claim native targets or completion/],
];
for (const [name, mutate, diagnostic] of mutations) {
  test(`rejects ${name} with readable diagnostics`, () => {
    const contract = fresh();
    mutate(contract);
    const result = check(contract);
    assert.equal(result.ok, false);
    assert.match(result.issues.join('\n'), diagnostic);
  });
}

test('directories expand to exact manifest members and no-edge resources keep distinct native owners', () => {
  const result = check(fresh());
  assert.equal(result.ok, true, result.issues.join('\n'));
  const directory = result.referenceResolutions.find((edge) => edge.from === 'README.md' && edge.to === 'skills/poteto-mode/playbooks/');
  assert.equal(directory.targets.length, 22);
  assert.deepEqual(directory.targets.map((entry) => entry.sourcePath), source.sourceManifest
    .filter(([path]) => path.startsWith('skills/poteto-mode/playbooks/')).map(([path]) => path));
  const feature = directory.targets.find((entry) => entry.sourcePath.endsWith('/feature.md'));
  assert.equal(feature.disposition, 'adapted');
  assert.equal(feature.owner, 'execute');
  assert.ok(feature.nativePaths.includes('skills/map/playbooks/feature.md'));
  const named = result.referenceResolutions.find((edge) => edge.from === 'skills/poteto-help/SKILL.md' && edge.to === 'skills/arena/SKILL.md');
  assert.deepEqual(named.targets[0].nativePaths, ['skills/arena/SKILL.md']);
  for (const [sourcePath, nativePath] of [
    ['skills/typescript-best-practices/references/patterns.md', 'skills/typescript-best-practices/references/patterns.md'],
  ]) {
    assert.equal(source.referenceEdges.some((edge) => edge.includes(sourcePath)), false);
    const resolution = result.sourceResolutions.find((entry) => entry.sourcePath === sourcePath);
    assert.equal(resolution.disposition, 'adapted');
    assert.ok(resolution.nativePaths.includes(nativePath));
  }
  const unsupported = result.referenceResolutions.find((edge) => edge.from === 'README.md' && edge.to === 'automations/benny/');
  assert.equal(unsupported.targets.length, 12);
  assert.ok(unsupported.targets.every((entry) => entry.disposition === 'unsupported' && entry.nativePaths.length === 0));
  assert.ok(result.sourceResolutions.filter((entry) => entry.dependencyGroup === 'support:distribution')
    .every((entry) => entry.disposition === 'not-carried' && entry.nativePaths.length === 0));
  const lean = result.sourceResolutions.find((entry) => entry.sourcePath === 'skills/statechart/scripts/lean/pipeline.ts');
  assert.equal(lean.disposition, 'deferred');
  assert.equal(lean.nativeTargetStatus, 'not-applicable');
  assert.deepEqual(lean.nativePaths, []);
  assert.ok(result.sourceResolutions.filter((entry) => entry.disposition === 'adapted')
    .every((entry) => entry.nativeTargetStatus === 'checked'));
});

test('deleted transitive target and removed anchor fail native acceptance but not immutable source validation', () => {
  const temp = mkdtempSync(join(tmpdir(), 'omc-closure-'));
  try {
    const baseline = check(fresh());
    assert.equal(baseline.ok, true, baseline.issues.join('\n'));
    for (const entry of baseline.nativeTargets) {
      const target = join(temp, entry.path);
      mkdirSync(join(target, '..'), { recursive: true });
      cpSync(join(root, entry.path), target);
    }
    assert.equal(validateNativeCapabilities(fresh(), { root: temp }).ok, true);
    const target = join(temp, 'skills/map/playbooks/feature.md');
    rmSync(target);
    const deleted = validateNativeCapabilities(fresh(), { root: temp });
    assert.equal(deleted.ok, false);
    assert.match(deleted.issues.join('\n'), /native file unavailable: skills\/map\/playbooks\/feature.md/);
    assert.equal(deleted.sourceResolutions.find((entry) => entry.sourcePath === 'skills/poteto-mode/playbooks/feature.md').nativeTargetStatus, 'invalid');
    assert.equal(validateNativeSourceInventory(fresh()).ok, true);
    cpSync(join(root, 'skills/map/playbooks/feature.md'), target);
    const principles = join(temp, 'skills/principles/SKILL.md');
    writeFileSync(principles, readFileSync(principles, 'utf8').replace(/^### Prove it works\s*$/mi, '### Removed native section'));
    const removedAnchor = validateNativeCapabilities(fresh(), { root: temp });
    assert.equal(removedAnchor.ok, false);
    assert.match(removedAnchor.issues.join('\n'), /native anchor unavailable: skills\/principles\/SKILL.md#prove-it-works/);
    writeFileSync(principles, `${readFileSync(principles, 'utf8')}\n\`\`\`md\n### Prove it works\n\`\`\`\n`);
    const fakeAnchor = validateNativeCapabilities(fresh(), { root: temp });
    assert.equal(fakeAnchor.ok, false);
    assert.match(fakeAnchor.issues.join('\n'), /native anchor unavailable: skills\/principles\/SKILL.md#prove-it-works/);
    cpSync(join(root, 'skills/principles/SKILL.md'), principles);
    const duplicate = fresh();
    group(duplicate, 'skill:principle-prove-it-works').nativeResolution.nativePaths.push('skills/principles/SKILL.md#native-anchor-1');
    writeFileSync(principles, `${readFileSync(principles, 'utf8')}\n### Native anchor\n\n### Native anchor\n`);
    const duplicateAnchor = validateNativeCapabilities(duplicate, { root: temp });
    assert.equal(duplicateAnchor.ok, true, duplicateAnchor.issues.join('\n'));
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('full validation rejects native resolution paths that escape through a directory junction', () => {
  const temp = mkdtempSync(join(tmpdir(), 'omc-closure-escape-'));
  try {
    const outside = join(temp, 'outside');
    const repository = join(temp, 'repository');
    mkdirSync(outside);
    mkdirSync(join(repository, 'skills'), { recursive: true });
    writeFileSync(join(outside, 'SKILL.md'), '# Outside\n');
    symlinkSync(outside, join(repository, 'skills', 'linked-native'), process.platform === 'win32' ? 'junction' : 'dir');
    const contract = fresh();
    group(contract, 'skill:architect').nativeResolution.nativePaths.push('skills/linked-native/SKILL.md');
    const result = validateNativeCapabilities(contract, { root: repository });
    assert.equal(result.ok, false);
    assert.match(result.issues.join('\n'), /native path escapes repository: skills\/linked-native\/SKILL.md/);
    assert.equal(validateNativeSourceInventory(contract).ok, true);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('wrong boundary shapes return diagnostics instead of throwing', () => {
  assert.equal(check(null).ok, false);
  const value = fresh();
  value.capabilities = [null, 42, { id: 12 }];
  value.dependencyGroups = [null];
  value.sourceManifest = [null];
  value.referenceEdges = [null];
  assert.equal(check(value).ok, false);
});

test('CLI rejects invalid JSON and unknown flags without a stack trace', () => {
  const temp = mkdtempSync(join(tmpdir(), 'omc-capabilities-'));
  try {
    const input = join(temp, 'broken.json');
    writeFileSync(input, '{');
    const result = run('scripts/check-native-capabilities.mjs', [input]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /check-native-capabilities:/);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
    assert.equal(run('scripts/check-native-capabilities.mjs', ['--unknown']).status, 1);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('existing playbook checker validates a real extension against the shipped architect skill', () => {
  const temp = mkdtempSync(join(tmpdir(), 'omc-playbook-'));
  try {
    const env = { ...process.env, OMC_STATE_DIR: join(temp, 'state'), OMC_DISABLE_MULTIREPO: '1', CLAUDE_CONFIG_DIR: join(temp, 'config') };
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.OMC_PLUGIN_ROOT;
    const location = run('scripts/check-omc-playbooks.mjs', [temp, '--print-playbooks-dir'], { env });
    assert.equal(location.status, 0, location.stderr);
    const playbooks = location.stdout.trim();
    mkdirSync(playbooks, { recursive: true });
    const body = readFileSync(join(root, 'skills/architect/SKILL.md'), 'utf8');
    const anchor = body.split(/\r?\n/).find((line) => line.startsWith('# '));
    assert.ok(anchor, 'real architect skill must contain a title for the extension anchor');
    writeFileSync(join(playbooks, 'design-check.md'), `---\nextends: architect\nwhen: Design a bounded capability inventory.\n---\n\n**After** "${anchor.replaceAll('"', '\\"')}"\n\nKeep the inventory checks deterministic.\n`);
    const result = run('scripts/check-omc-playbooks.mjs', [temp, '--skills-root', join(root, 'skills')], { env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 project playbook\(s\) valid/);
    writeFileSync(join(playbooks, 'design-check.md'), '---\nextends: architect\nwhen: Design a bounded capability inventory.\n---\n\n**After** "A deliberately absent native step anchor"\n\nKeep the inventory checks deterministic.\n');
    const broken = run('scripts/check-omc-playbooks.mjs', [temp, '--skills-root', join(root, 'skills')], { env });
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /anchor .*does not appear in any extended skill/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
