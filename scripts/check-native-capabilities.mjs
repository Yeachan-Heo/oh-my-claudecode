#!/usr/bin/env node
// Design re-expression: pstack by Lauren Tan (MIT). See docs/CREDITS.md.
// This checks a frozen inventory and native contracts, not semantic equivalence.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_SHA256 = '23aa0845e649a4beb41829b5b828dc17bb8a7fb67051eb91b6a05003a003c028';
const REFERENCES_SHA256 = '5ca4180d2c01d9748edd5295f5f42ca24ee83897836c48d81a555f73e571ac2f';
const REVISION = 'c6a1d764ee9eb0308ee099e17c04e566c76128b9';
const SKILLS = `architect arena automate-me benchmark-checklist blast-radius bro correct
create-formal-verification-skill create-verification-skill figure-it-out how in-your-own-words
interrogate ketchup ketchup-video maintain-formal-verification-skill maintain-verification-skill
make-bot-ui no-comments no-prose poteto-help poteto-mode
principle-attack-the-premise principle-boundary-discipline principle-build-the-lever
principle-encode-lessons-in-structure principle-exhaust-the-design-space principle-experience-first
principle-explain-the-number principle-fix-root-causes principle-foundational-thinking
principle-guard-the-context-window principle-laziness-protocol principle-make-operations-idempotent
principle-migrate-callers-then-delete-legacy-apis principle-minimize-reader-load principle-model-the-domain
principle-never-block-on-the-human principle-outcome-oriented-execution principle-prove-it-works
principle-redesign-from-first-principles principle-separate-before-serializing-shared-state
principle-sequence-verifiable-units principle-subtract-before-you-add principle-test-behavior-not-implementation
principle-type-system-discipline recall reflect reframe setup-pstack sharpen show-me-your-work
statechart swarm tdd teach technical-writing typescript-best-practices unslop why`.split(/\s+/);
export const EXPECTED_IDS = Object.freeze([
  ...SKILLS.map((name) => `skill:${name}`), 'playbook:poteto-mode',
  'agent:poteto-agent', 'agent:comment-sicko', 'automation:benny', 'harness:claude-code-adapter',
]);
const DISPOSITIONS = new Set(['absorbed', 'absorbed_partial', 'consolidated', 'renamed_map',
  'name_collision', 'missing', 'host_dependent', 'not_applicable']);
const IMPLEMENTATIONS = new Set(['mapped', 'local-contract-implemented', 'deferred', 'unsupported']);
const RESOLUTIONS = new Set(['adapted', 'deferred', 'unsupported', 'not-carried']);
const RESOLUTION_FIELDS = ['disposition', 'nativePaths', 'owner', 'reason'];
const HOST_ONLY = new Set(['skill:make-bot-ui', 'automation:benny']);
const QUALITY = {
  'skill:no-comments': ['ai-slop-cleaner', '--comments'],
  'agent:comment-sicko': ['ai-slop-cleaner', '--comments'],
  'skill:no-prose': ['ai-slop-cleaner', '--agent-docs'],
  'skill:unslop': ['technical-writing', '--unslop'],
};
const digest = (value) => createHash('sha256').update(value).digest('hex');
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const portablePath = (value) => text(value) && !/[:\\\x00-\x1f]/.test(value)
  && !value.startsWith('/') && value.split('/').every((part) => part && part !== '.' && part !== '..');
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function markdownAnchors(contents) {
  const anchors = new Set();
  let fence = '';
  for (const line of contents.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
      continue;
    }
    if (fence) continue;
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (!heading) continue;
    const base = heading[1].toLowerCase().replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');
    let slug = base;
    for (let suffix = 1; anchors.has(slug); suffix++) slug = `${base}-${suffix}`;
    anchors.add(slug);
  }
  return anchors;
}

export function validateNativeSourceInventory(contract) {
  return validateContract(contract, ROOT, false);
}

export function validateNativeCapabilities(contract, { root = ROOT } = {}) {
  return validateContract(contract, root, true);
}

function validateContract(contract, root, checkNativeFiles) {
  const validationScope = checkNativeFiles ? 'native-capabilities' : 'source-inventory-only';
  const issues = [];
  const issue = (where, message) => issues.push(`${where}: ${message}`);
  const nativeTargets = new Map();
  const nativeContents = new Map();
  const list = (value, where, nonempty = false) => {
    if (!Array.isArray(value)) { issue(where, 'expected an array'); return []; }
    if (nonempty && value.length === 0) issue(where, 'must not be empty');
    return value;
  };
  const unique = (values, where) => {
    const seen = new Set();
    for (const value of values) {
      if (seen.has(value)) issue(where, `duplicate ${String(value)}`);
      seen.add(value);
    }
    return seen;
  };
  const nativeFile = (path, where, test = false) => {
    if (!portablePath(path) || !/^(skills|scripts|src|agents|docs|tests)\//.test(path)) {
      issue(where, `invalid native path ${String(path)} (repository-relative paths only)`); return;
    }
    if (test && !/^tests\/.+\.test\.(mjs|[cm]?[jt]sx?)$/.test(path)) {
      issue(where, `evidence is not a test path: ${path}`); return;
    }
    if (!checkNativeFiles) return;
    try {
      const full = resolve(root, path);
      const rel = relative(realpathSync(root), realpathSync(full));
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        issue(where, `native path escapes repository: ${path}`); return;
      }
      if (!statSync(full).isFile()) { issue(where, `native target is not a file: ${path}`); return; }
      if (!nativeTargets.has(path)) {
        const contents = readFileSync(full);
        nativeTargets.set(path, { path, sha256: digest(contents) });
        nativeContents.set(path, contents.toString('utf8'));
      }
    } catch (error) { issue(where, `native file unavailable: ${path} (${error.code ?? error.message})`); }
  };
  if (!object(contract)) return { ok: false, issues: ['contract: expected an object'], validationScope, nativeTargets: [] };
  if (contract.schemaVersion !== 1) issue('schemaVersion', 'expected 1');
  const serialized = JSON.stringify(contract);
  if (/(?:"[A-Za-z]:[\\/]|\/Users\/|\.omc\/artifacts|upstream-pstack|plugins[\\/]cache)/.test(serialized)) {
    issue('contract', 'machine cache/research paths must not ship in the product contract');
  }
  const source = object(contract.source) ? contract.source : {};
  if (source.revision !== REVISION || source.version !== '0.15.51'
      || source.lastChangeRevision !== 'aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb'
      || source.repository !== 'https://github.com/cursor/plugins' || source.subdirectory !== 'pstack') {
    issue('source', 'unexpected upstream pin (expected cursor/plugins pstack 0.15.51 at the frozen revision)');
  }
  if (source.license !== 'MIT' || source.author !== 'Lauren Tan'
      || source.copyright !== 'Copyright (c) 2026 Lauren Tan' || source.licensePath !== 'LICENSE') {
    issue('source', 'MIT author, copyright and source license notice are required');
  }
  if (source.attributionPath !== 'docs/CREDITS.md') issue('source.attributionPath', 'expected docs/CREDITS.md');
  nativeFile(source.attributionPath, 'source.attributionPath');
  if (contract.policy?.canonicalRegistry !== 'src/workflow/registry.ts') issue('policy', 'existing workflow registry must remain canonical');
  nativeFile(contract.policy?.canonicalRegistry, 'policy.canonicalRegistry');
  if (!text(contract.policy?.evidenceBoundary) || !text(contract.policy?.qualityModes)
      || !text(contract.policy?.sync)) issue('policy', 'evidence boundary, quality limitation and manual sync policy are required');

  const expected = new Set(EXPECTED_IDS);
  const capabilities = list(contract.capabilities, 'capabilities', true);
  const ids = unique(capabilities.map((c) => c?.id), 'capabilities');
  if (capabilities.length !== 65) issue('capabilities', `expected 65 capabilities, found ${capabilities.length}`);
  for (const id of expected) if (!ids.has(id)) issue('capabilities', `missing ID ${id}`);
  for (const id of ids) if (!expected.has(id)) issue('capabilities', `unknown ID ${String(id)}`);
  const groups = list(contract.dependencyGroups, 'dependencyGroups', true);
  const groupIds = unique(groups.map((g) => g?.id), 'dependencyGroups');
  for (const id of [...expected, 'support:distribution']) if (!groupIds.has(id)) issue('dependencyGroups', `missing dependency group ${id}`);
  for (const id of groupIds) if (!expected.has(id) && id !== 'support:distribution') issue('dependencyGroups', `unknown group ${String(id)}`);

  const manifest = list(contract.sourceManifest, 'sourceManifest', true);
  const sourcePaths = new Map();
  const groupRows = new Map();
  let previous = '';
  for (const row of manifest) {
    if (!Array.isArray(row) || row.length !== 3) { issue('sourceManifest', 'expected [relative path, SHA256, dependency group]'); continue; }
    const [path, sha256, group] = row;
    if (!portablePath(path)) { issue('sourceManifest', `invalid source path ${String(path)}`); continue; }
    if (!hash(sha256)) issue(path, 'invalid source SHA256');
    if (sourcePaths.has(path)) issue('sourceManifest', `duplicate source path ${path}`);
    if (path <= previous) issue('sourceManifest', `paths must be unique and sorted: ${path}`);
    previous = path;
    sourcePaths.set(path, group);
    if (!groupIds.has(group)) issue(path, `dangling dependency group ${String(group)}`);
    if (!groupRows.has(group)) groupRows.set(group, []);
    groupRows.get(group).push([path, sha256]);
  }
  if (manifest.length !== 643 || source.fileCount !== 643) issue('sourceManifest', 'expected exactly 643 pinned source files');
  if (source.manifestSha256 !== MANIFEST_SHA256 || digest(JSON.stringify(manifest)) !== MANIFEST_SHA256) {
    issue('sourceManifest', 'pinned source manifest SHA256 mismatch (refresh requires an explicit source pin update)');
  }
  if (!sourcePaths.has(source.licensePath)) issue('source.licensePath', 'source license is absent from the manifest');
  for (const g of groups) {
    if (!object(g)) { issue('dependencyGroups', 'expected group objects'); continue; }
    const rows = groupRows.get(g.id) ?? [];
    if (!rows.length || g.fileCount !== rows.length || !hash(g.sha256) || g.sha256 !== digest(JSON.stringify(rows))) {
      issue(g.id, 'dependency group file count/SHA256 does not match its exact source manifest rows');
    }
    if (g.status !== 'inventory-only') issue(g.id, 'source inventory cannot claim implementation or semantic evidence');
  }
  const hasSource = (p) => typeof p === 'string' && (sourcePaths.has(p)
    || (p.endsWith('/') && [...sourcePaths.keys()].some((file) => file.startsWith(p))));
  const edges = list(contract.referenceEdges, 'referenceEdges', true);
  const edgeKeys = [];
  for (const edge of edges) {
    if (!Array.isArray(edge) || edge.length !== 2) { issue('referenceEdges', 'expected [from, to] source paths'); continue; }
    const [from, to] = edge;
    edgeKeys.push(JSON.stringify(edge));
    if (!sourcePaths.has(from)) issue('referenceEdges', `dangling source ${String(from)}`);
    if (!hasSource(to)) issue('referenceEdges', `dangling dependency ${String(to)} from ${String(from)}`);
  }
  unique(edgeKeys, 'referenceEdges');
  if (digest(JSON.stringify(edges)) !== REFERENCES_SHA256) issue('referenceEdges', 'pinned reference edge inventory SHA256 mismatch');

  const registry = nativeContents.get('src/workflow/registry.ts') ?? '';
  const canonicalNames = new Set([...registry.matchAll(/entry\(\{ name: '([^']+)', kind: 'skill',[^\n]*?decision: 'keep'/g)].map((m) => m[1]));
  const followUps = list(contract.followUps, 'followUps', true);
  const followUpIds = unique(followUps.map((f) => f?.id), 'followUps');
  for (const id of ['B3', 'B4', 'B5']) if (!followUpIds.has(id)) issue('followUps', `missing deferred ${id}`);
  for (const f of followUps) if (!['B3', 'B4', 'B5'].includes(f?.id) || f.status !== 'deferred' || !text(f.scope)) issue('followUps', 'B3/B4/B5 must remain explicitly deferred with scope');
  for (const c of capabilities) {
    if (!object(c)) { issue('capabilities', 'expected capability objects'); continue; }
    const where = String(c.id);
    const kind = c.id === 'harness:claude-code-adapter' ? 'harness-doc' : typeof c.id === 'string' ? c.id.split(':')[0] : undefined;
    if (c.kind !== kind) issue(where, 'kind does not match stable ID');
    if (!DISPOSITIONS.has(c.researchDisposition)) issue(where, `invalid researchDisposition ${String(c.researchDisposition)}`);
    const constraints = list(c.criticalConstraints, `${where}.criticalConstraints`, true);
    if (constraints.some((v) => !text(v) || v.trim().length < 30)) issue(where, 'critical constraints must be meaningful nonempty statements');
    unique(constraints, `${where}.criticalConstraints`);
    if (c.upstream?.dependencyGroup !== c.id || !groupIds.has(c.upstream?.dependencyGroup)) issue(where, 'missing or dangling upstream dependency group');
    const upstream = c.upstream?.path;
    if (!portablePath(upstream) || !(sourcePaths.get(upstream) === c.id
        || [...sourcePaths].some(([p, g]) => g === c.id && p.startsWith(`${upstream}/`)))) {
      issue(where, `upstream path is outside its dependency closure: ${String(upstream)}`);
    }
    const dependencies = list(c.dependsOn, `${where}.dependsOn`);
    unique(dependencies, `${where}.dependsOn`);
    for (const id of dependencies) if (!expected.has(id) || !ids.has(id)) issue(where, `dangling capability dependency ${String(id)}`);
    const native = object(c.native) ? c.native : {};
    if (!IMPLEMENTATIONS.has(native.status)) issue(where, `invalid implementation status ${String(native.status)}`);
    if (HOST_ONLY.has(c.id) && native.status !== 'unsupported') issue(where, 'Cursor host-only capability must remain unsupported');
    if (!followUpIds.has(native.followUp) || !text(native.limitation)) issue(where, 'explicit follow-up and implementation limitation required');
    const paths = list(native.paths, `${where}.native.paths`, native.status !== 'unsupported');
    unique(paths, `${where}.native.paths`);
    for (const p of paths) nativeFile(p, where);
    const names = list(native.entryNames, `${where}.native.entryNames`, native.status !== 'unsupported');
    unique(names, `${where}.native.entryNames`);
    for (const name of names) {
      if (checkNativeFiles && !canonicalNames.has(name)) issue(where, `native entry is not canonical in registry.ts: ${String(name)}`);
      if (!paths.includes(`skills/${name}/SKILL.md`)) issue(where, `native entry ${String(name)} is missing its implementation path`);
    }
    if (native.status === 'unsupported' && (paths.length || names.length)) issue(where, 'unsupported capability cannot claim native implementation targets');
    const q = QUALITY[c.id];
    if (q && (native.status !== 'local-contract-implemented' || native.mode !== q[1]
        || names.length !== 1 || names[0] !== q[0] || !paths.includes('scripts/quality-audit.mjs'))) {
      issue(where, 'quality mode must map to its existing native entry and deterministic quality-audit implementation');
    }
    if (!q && (native.status === 'local-contract-implemented' || native.mode !== undefined)) issue(where, 'unsupported local implementation claim outside the deterministic quality modes');
    const e = object(c.evidence) ? c.evidence : {};
    if (e.status !== 'contract-only' || e.semanticStatus !== 'unproven') issue(where, 'unsupported evidence claim: only contract-only / semantic unproven is established');
    if (Object.keys(e).some((key) => !['status', 'semanticStatus', 'testPaths', 'claim'].includes(key))) issue(where, 'unsupported evidence claim field');
    const claim = q
      ? 'Local deterministic contract validation implemented; semantic audit unproven. Synthetic tests do not establish an actual audit or blinded ablation.'
      : 'Inventory, dependency closure and native target integrity only; no semantic equivalence claim.';
    if (e.claim !== claim) issue(where, 'unsupported evidence claim: only the stated deterministic validation boundary is established');
    const tests = list(e.testPaths, `${where}.evidence.testPaths`, true);
    unique(tests, `${where}.evidence.testPaths`);
    if (!tests.includes('tests/native-fusion/capabilities.test.mjs')) issue(where, 'missing capability contract validation test');
    if (q && !tests.includes('tests/native-fusion/quality-audit.test.mjs')) issue(where, 'missing deterministic quality validation tests');
    for (const p of tests) nativeFile(p, where, true);
  }
  const closure = object(contract.dependencyClosure) ? contract.dependencyClosure : {};
  if (closure.status !== 'structural-only' || closure.semanticStatus !== 'unproven') {
    issue('dependencyClosure', 'only structural-only / semantic unproven resolution is established');
  }
  if (Object.keys(closure).some((key) => !['status', 'semanticStatus', 'fileOverrides'].includes(key))) {
    issue('dependencyClosure', 'unsupported dependency closure claim field');
  }
  const nativeReferenceStatuses = new Map();
  const nativeReference = (reference, where) => {
    const before = issues.length;
    if (!text(reference)) { issue(where, 'expected a native file reference'); return; }
    const [path, anchor, extra] = reference.split('#');
    if (extra !== undefined || (anchor !== undefined && (!path.endsWith('.md') || !/^[a-z0-9][a-z0-9-]*$/.test(anchor)))) {
      issue(where, `invalid native anchor reference ${reference}`);
      nativeReferenceStatuses.set(reference, 'invalid');
      return;
    }
    nativeFile(path, where);
    if (checkNativeFiles && anchor !== undefined && nativeContents.has(path)) {
      if (!markdownAnchors(nativeContents.get(path)).has(anchor)) issue(where, `native anchor unavailable: ${reference}`);
    }
    nativeReferenceStatuses.set(reference, issues.length !== before ? 'invalid' : checkNativeFiles ? 'checked' : 'not-checked');
  };
  const validateResolution = (value, where, override = false) => {
    if (!object(value)) { issue(where, 'missing native resolution object'); return; }
    if (Object.keys(value).some((key) => ![...RESOLUTION_FIELDS, ...(override ? ['sourcePath'] : [])].includes(key))) {
      issue(where, 'unsupported native resolution field or completion claim');
    }
    if (!RESOLUTIONS.has(value.disposition)) issue(where, `invalid resolution disposition ${String(value.disposition)}`);
    if (!text(value.reason) || value.reason.trim().length < 30) issue(where, 'explicit resolution reason required');
    if (!text(value.owner)) issue(where, 'explicit resolution owner required');
    const paths = list(value.nativePaths, `${where}.nativePaths`, value.disposition === 'adapted');
    unique(paths, `${where}.nativePaths`);
    if (value.disposition !== 'adapted' && paths.length) issue(where, `${String(value.disposition)} resolution cannot claim runnable native targets`);
    if (value.disposition === 'adapted') {
      if (!paths.includes(`skills/${String(value.owner)}/SKILL.md`)) issue(where, 'adapted resolution must include its canonical owner entry path');
      if (checkNativeFiles && !canonicalNames.has(value.owner)) issue(where, `resolution owner is not canonical in registry.ts: ${String(value.owner)}`);
    }
    for (const path of paths) nativeReference(path, where);
  };
  const groupResolutions = new Map();
  for (const g of groups) {
    if (!object(g)) continue;
    validateResolution(g.nativeResolution, `${String(g.id)}.nativeResolution`);
    groupResolutions.set(g.id, g.nativeResolution);
  }
  const overrides = new Map();
  for (const value of list(closure.fileOverrides, 'dependencyClosure.fileOverrides')) {
    validateResolution(value, 'dependencyClosure.fileOverrides', true);
    if (!object(value)) continue;
    if (!sourcePaths.has(value.sourcePath)) issue('dependencyClosure.fileOverrides', `unknown override source path ${String(value.sourcePath)}`);
    if (overrides.has(value.sourcePath)) issue('dependencyClosure.fileOverrides', `duplicate override source path ${String(value.sourcePath)}`);
    overrides.set(value.sourcePath, value);
  }
  const capabilityById = new Map(capabilities.filter(object).map((c) => [c.id, c]));
  const sourceResolutions = [];
  for (const [sourcePath, group] of sourcePaths) {
    const resolution = overrides.get(sourcePath) ?? groupResolutions.get(group);
    if (!object(resolution)) { issue(sourcePath, 'source dependency has no native resolution'); continue; }
    const { disposition, nativePaths, owner, reason } = resolution;
    const capability = capabilityById.get(group);
    if (groupResolutions.get(group)?.disposition === 'adapted' && sourcePath !== capability?.upstream?.path && !overrides.has(sourcePath)) {
      issue(sourcePath, 'separate source resource requires an explicit file override, not a whole-group skill mapping');
    }
    if (group === 'support:distribution' && disposition !== 'not-carried') issue(sourcePath, 'upstream branding and distribution must remain explicitly not-carried');
    if (HOST_ONLY.has(group) && disposition !== 'unsupported') issue(sourcePath, 'unsupported host dependency cannot be reclassified as runnable');
    if (sourcePath === capability?.upstream?.path && capability?.native?.status !== 'unsupported') {
      if (disposition !== 'adapted') issue(sourcePath, 'named method must resolve through its canonical native entry');
      const native = capability.native;
      if (!Array.isArray(native?.entryNames) || !native.entryNames.includes(owner)) issue(sourcePath, 'named skill must resolve through its canonical native entry');
      for (const path of Array.isArray(native?.paths) ? native.paths : []) {
        if (!Array.isArray(nativePaths) || !nativePaths.includes(path)) issue(sourcePath, `named skill resolution is missing native target ${String(path)}`);
      }
    } else if (disposition === 'adapted' && capability && Array.isArray(nativePaths)
        && !nativePaths.some((path) => typeof path === 'string' && !(Array.isArray(capability.native?.paths) && capability.native.paths.includes(path.split('#')[0])))) {
      issue(sourcePath, 'adapted source resource needs a distinct native resource target, not only skill prose');
    }
    const paths = Array.isArray(nativePaths) ? nativePaths : [];
    const nativeTargetStatus = disposition === 'adapted'
      ? paths.length && paths.every((path) => nativeReferenceStatuses.get(path) === (checkNativeFiles ? 'checked' : 'not-checked'))
        ? checkNativeFiles ? 'checked' : 'not-checked' : 'invalid'
      : RESOLUTIONS.has(disposition) && paths.length === 0 ? 'not-applicable' : 'invalid';
    sourceResolutions.push({ sourcePath, dependencyGroup: group, disposition, nativePaths, owner, reason, nativeTargetStatus });
  }
  const resolvedSources = new Map(sourceResolutions.map((r) => [r.sourcePath, r]));
  const referenceResolutions = [];
  for (const edge of edges) {
    if (!Array.isArray(edge) || edge.length !== 2) continue;
    const [from, to] = edge;
    const members = typeof to === 'string' && to.endsWith('/')
      ? [...sourcePaths.keys()].filter((path) => path.startsWith(to)) : [to];
    const targets = members.map((path) => resolvedSources.get(path)).filter(Boolean);
    if (!targets.length || targets.length !== members.length) issue(String(from), `incomplete native dependency resolution for ${String(to)}`);
    referenceResolutions.push({ from, to, targets });
  }
  const runtime = list(contract.runtimeDependencies, 'runtimeDependencies', true);
  unique(runtime.map((d) => d?.id), 'runtimeDependencies');
  for (const d of runtime) {
    if (!object(d) || !text(d.id) || !['deferred', 'unsupported'].includes(d.status)) { issue('runtimeDependencies', 'external tools must be explicitly deferred or unsupported'); continue; }
    if (Object.keys(d).some((key) => !['id', 'status', 'requires', 'capabilities'].includes(key))) issue(d.id, 'runtime dependency cannot claim native targets or completion');
    if (d.id === 'cursor-host' && d.status !== 'unsupported') issue(d.id, 'Cursor host controls must remain unsupported');
    if (list(d.requires, d.id, true).some((r) => !text(r))) issue(d.id, 'runtime requirements must be named');
    for (const id of list(d.capabilities, d.id, true)) if (!ids.has(id)) issue(d.id, `dangling capability ${String(id)}`);
  }
  return { ok: issues.length === 0, issues, validationScope, capabilityCount: capabilities.length,
    sourceFileCount: manifest.length, referenceEdgeCount: edges.length,
    sourceResolutions, referenceResolutions,
    nativeTargets: [...nativeTargets.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || args[0]?.startsWith('-')) throw new Error('usage: node scripts/check-native-capabilities.mjs [contract.json]');
    const contract = JSON.parse(readFileSync(resolve(ROOT, args[0] ?? 'docs/pstack-native-capabilities.json'), 'utf8'));
    const result = validateNativeCapabilities(contract);
    if (!result.ok) {
      for (const message of result.issues) console.error(`check-native-capabilities: ${message}`);
      process.exitCode = 1;
    } else {
      console.log(`check-native-capabilities: ${result.capabilityCount}/65 IDs, ${result.sourceFileCount} pinned source files, ${result.referenceEdgeCount} reference edges, ${result.nativeTargets.length} native files checked and SHA256 recomputed`);
      console.log('Deterministic contract validation only; semantic audits remain unproven. B3/B4/B5 deferred.');
    }
  } catch (error) {
    console.error(`check-native-capabilities: ${error.message}`);
    process.exitCode = 1;
  }
}
