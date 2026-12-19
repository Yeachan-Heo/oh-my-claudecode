#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, parse, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { markdownAnchors, validateNativeSourceInventory } from './check-native-capabilities.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const digest = (value) => createHash('sha256').update(value).digest('hex');
const byText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const edgeKey = (edge) => JSON.stringify(edge);
const sortedEdges = (edges) => [...new Map(edges.map((edge) => [edgeKey(edge), edge])).values()]
  .sort((a, b) => byText(a[0], b[0]) || byText(a[1], b[1]));
const portablePath = (path) => typeof path === 'string' && path.length > 0
  && !/[:\\\x00-\x1f]/.test(path) && !path.startsWith('/')
  && path.split('/').every((part) => part && part !== '.' && part !== '..');
const assert = (condition, message) => { if (!condition) throw new Error(message); };

function localPath(value, label) {
  assert(typeof value === 'string' && value.length > 0 && !/[\x00-\x1f]/.test(value), `${label}: expected a local path`);
  assert(!/^[\\/]{2}/.test(value) && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value), `${label}: network paths and URLs are not allowed`);
  assert(!value.split(/[\\/]/).includes('..'), `${label}: traversal is not allowed`);
  const full = resolve(value);
  let current = parse(full).root;
  for (const part of full.slice(current.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    assert(!lstatSync(current).isSymbolicLink(), `${label}: symlink is not allowed: ${current}`);
  }
  return full;
}

function readSnapshot(root) {
  const files = new Map();
  function walk(directory, prefix = '') {
    for (const entry of readdirSync(directory).sort(byText)) {
      const path = `${prefix}${entry}`;
      assert(portablePath(path), `snapshot: invalid resource path ${path}`);
      const full = join(directory, entry);
      const stat = lstatSync(full);
      assert(!stat.isSymbolicLink(), `snapshot: symlink is not allowed: ${path}`);
      if (stat.isDirectory()) walk(full, `${path}/`);
      else {
        assert(stat.isFile(), `snapshot: not a regular file: ${path}`);
        const bytes = readFileSync(full);
        const after = lstatSync(full);
        assert(after.isFile() && !after.isSymbolicLink() && stat.ino === after.ino
          && stat.size === after.size && stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs,
        `snapshot changed while reading: ${path}`);
        files.set(path, { bytes, sha256: digest(bytes) });
      }
    }
  }
  assert(lstatSync(root).isDirectory(), 'snapshotRoot: expected a directory');
  walk(root);
  assert(files.size > 0, 'snapshotRoot: snapshot is empty');
  return files;
}

function ownership(contract) {
  const exact = new Map(contract.sourceManifest.map(([path, , group]) => [path, group]));
  const roots = contract.capabilities.filter((c) => ['skill', 'playbook', 'automation'].includes(c.kind))
    .map((c) => [c.kind === 'playbook' ? c.upstream.path : posix.dirname(c.upstream.path), c.id])
    .sort((a, b) => b[0].length - a[0].length || byText(a[0], b[0]));
  return (path) => exact.get(path) ?? roots.find(([prefix]) => path.startsWith(`${prefix}/`))?.[1] ?? null;
}

function resolveReference(target, paths) {
  const probes = [target, `${target}.ts`, `${target}.tsx`, `${target}.js`, `${target}.mjs`, `${target}.md`, `${target}/index.ts`];
  if (target.endsWith('.js')) probes.push(`${target.slice(0, -3)}.ts`);
  const file = probes.find((path) => paths.has(path));
  if (file) return file;
  const directory = target.endsWith('/') ? target : `${target}/`;
  return [...paths].some((path) => path.startsWith(directory)) ? directory : undefined;
}

function references(files) {
  const edges = [];
  const unresolved = [];
  const paths = new Set(files.keys());
  for (const [from, file] of files) {
    const markdown = from.endsWith('.md');
    if (!markdown && !/\.[cm]?[jt]sx?$/.test(from)) continue;
    const pattern = markdown ? /\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g
      : /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s*)['"]([^'"]+)['"]/g;
    for (const match of file.bytes.toString('utf8').matchAll(pattern)) {
      const literal = match[1];
      if (/^[A-Za-z]:[\\/]|^file:/i.test(literal)) throw new Error(`reference: local absolute path from ${from}: ${literal}`);
      if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|#)/.test(literal)) continue;
      if (!markdown && !literal.startsWith('.') && !literal.startsWith('/') && !literal.startsWith('\\')) continue;
      assert(!/^[\\/]/.test(literal), `reference: absolute path from ${from}: ${literal}`);
      let value;
      try { value = decodeURIComponent(literal.split(/[?#]/)[0]); }
      catch { throw new Error(`reference: malformed URI from ${from}: ${literal}`); }
      if (!value) continue;
      assert(!/[:\\\x00-\x1f]/.test(value) && !value.startsWith('/'), `reference: invalid local path from ${from}: ${literal}`);
      const target = posix.normalize(posix.join(posix.dirname(from), value));
      assert(target !== '..' && !target.startsWith('../'), `reference: escapes snapshot from ${from}: ${literal}`);
      const resolved = resolveReference(target, paths);
      if (resolved) edges.push([from, resolved]);
      else unresolved.push({ from, literal, target, kind: markdown ? 'markdown' : 'import', reason: 'target is absent from the snapshot manifest' });
    }
  }
  return { edges: sortedEdges(edges), unresolved: [...new Map(unresolved.map((r) => [JSON.stringify(r), r])).values()]
    .sort((a, b) => byText(a.from, b.from) || byText(a.literal, b.literal)) };
}

function expandReferences(edges, paths) {
  return sortedEdges(edges.flatMap(([from, target]) => target.endsWith('/')
    ? paths.filter((path) => path.startsWith(target)).map((path) => [from, path]) : [[from, target]]));
}

function capabilityInventory(paths, baseline) {
  const inventory = new Map();
  const knownPaths = new Map(baseline.capabilities.map((c) => [c.upstream.path, c]));
  for (const path of paths) {
    let id;
    let kind;
    let upstreamPath = path;
    const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
    const agent = /^agents\/([^/]+)\.md$/.exec(path);
    const playbook = /^skills\/([^/]+)\/playbooks\//.exec(path);
    const automation = /^automations\/([^/]+)\//.exec(path);
    const harness = /^docs\/harness\/([^/]+)\.md$/.exec(path);
    if (skill) { id = `skill:${skill[1]}`; kind = 'skill'; }
    else if (agent) { id = `agent:${agent[1]}`; kind = 'agent'; }
    else if (playbook) { id = `playbook:${playbook[1]}`; kind = 'playbook'; upstreamPath = `skills/${playbook[1]}/playbooks`; }
    else if (automation) { id = `automation:${automation[1]}`; kind = 'automation'; upstreamPath = `automations/${automation[1]}`; }
    else if (harness) { id = knownPaths.get(path)?.id ?? `harness:${harness[1]}`; kind = 'harness-doc'; }
    else continue;
    inventory.set(id, { id, kind, upstreamPath });
  }
  for (const capability of baseline.capabilities.filter((c) => c.kind === 'playbook')) {
    if (paths.some((path) => path.startsWith(`${capability.upstream.path}/`))) {
      inventory.set(capability.id, { id: capability.id, kind: capability.kind, upstreamPath: capability.upstream.path });
    }
  }
  return [...inventory.values()].sort((a, b) => byText(a.id, b.id));
}

function nativeGaps(contract, sourceResolutions) {
  const gaps = [];
  const inspected = new Map();
  const inspect = (reference) => {
    if (inspected.has(reference)) return inspected.get(reference);
    const [path, anchor] = reference.split('#');
    let reason = null;
    try {
      const full = localPath(join(ROOT, path), 'native resolution');
      if (!lstatSync(full).isFile()) reason = 'native resolution target is not a regular file';
      else if (anchor !== undefined && !markdownAnchors(readFileSync(full, 'utf8')).has(anchor)) {
        reason = 'native resolution anchor is missing';
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      reason = 'native resolution target is missing';
    }
    inspected.set(reference, reason);
    return reason;
  };
  for (const c of contract.capabilities) {
    for (const path of c.native.paths) {
      const reason = inspect(path);
      if (reason) gaps.push({ capabilityId: c.id, dependencyGroup: c.id, path, reason });
    }
  }
  for (const resolution of sourceResolutions) {
    for (const path of resolution.nativePaths) {
      const reason = inspect(path);
      if (reason) gaps.push({ capabilityId: resolution.dependencyGroup, dependencyGroup: resolution.dependencyGroup,
        sourcePath: resolution.sourcePath, owner: resolution.owner, path, reason });
    }
  }
  return gaps;
}

// Candidate rows are [path, raw-byte SHA256, baseline dependency group or null].
// Only literal inline Markdown links and relative JS/TS imports are scanned.
// Extension probes and directory expansion use manifest members, never evaluation.
export function compareNativeUpstream(options = {}) {
  try {
    assert(options !== null && typeof options === 'object' && !Array.isArray(options), 'comparison: expected an options object');
    const { baselineContract, snapshotRoot, nextRevision, nextVersion, nextLastChangeRevision } = options;
    const validation = validateNativeSourceInventory(baselineContract);
    assert(validation.ok, `baselineContract: ${validation.issues.join('; ')}`);
    for (const [label, value] of [['nextRevision', nextRevision], ['nextLastChangeRevision', nextLastChangeRevision]]) {
      assert(typeof value === 'string' && /^[a-f0-9]{40}$/.test(value), `${label}: expected a caller-supplied lowercase 40-character revision`);
    }
    assert(typeof nextVersion === 'string' && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(nextVersion),
      'nextVersion: expected a caller-supplied version');
    const files = readSnapshot(localPath(snapshotRoot, 'snapshotRoot'));
    const own = ownership(baselineContract);
    const paths = [...files.keys()].sort(byText);
    const sourceManifest = paths.map((path) => [path, files.get(path).sha256, own(path)]);
    const before = new Map(baselineContract.sourceManifest.map((row) => [row[0], row]));
    const after = new Map(sourceManifest.map((row) => [row[0], row]));
    const delta = { added: [], changed: [], removed: [] };
    for (const path of [...new Set([...before.keys(), ...after.keys()])].sort(byText)) {
      const previous = before.get(path);
      const next = after.get(path);
      if (previous && next && previous[1] === next[1]) continue;
      delta[!previous ? 'added' : !next ? 'removed' : 'changed'].push({ path, beforeSha256: previous?.[1] ?? null,
        afterSha256: next?.[1] ?? null, dependencyGroup: next?.[2] ?? previous?.[2] ?? null });
    }
    const extracted = references(files);
    const oldEdges = baselineContract.referenceEdges;
    const reconstructed = new Set(before.keys());
    for (const file of [...delta.added, ...delta.changed, ...delta.removed]) reconstructed.delete(file.path);
    const sourceManifestMatched = delta.added.length === 0 && delta.changed.length === 0 && delta.removed.length === 0;
    if (sourceManifestMatched) assert(JSON.stringify(extracted.edges) === JSON.stringify(oldEdges),
      'reference reconstruction disagrees with the baseline for identical source bytes');
    const reconstruction = { comparedFileCount: reconstructed.size,
      comparedReferenceEdgeCount: sourceManifestMatched ? oldEdges.length : 0,
      sourceManifestMatched, referenceInventoryMatched: sourceManifestMatched ? true : null };
    const oldKeys = new Set(oldEdges.map(edgeKey));
    const newKeys = new Set(extracted.edges.map(edgeKey));
    const expandedBefore = expandReferences(oldEdges, [...before.keys()]);
    const expandedAfter = expandReferences(extracted.edges, paths);
    const expandedOldKeys = new Set(expandedBefore.map(edgeKey));
    const expandedNewKeys = new Set(expandedAfter.map(edgeKey));
    const baselinePaths = new Set(before.keys());
    const classifyUnresolved = (reference) => ({ ...reference,
      change: before.get(reference.from)?.[1] === after.get(reference.from)?.[1]
        && !resolveReference(reference.target, baselinePaths) ? 'pre-existing' : 'new-or-changed' });
    const unresolved = extracted.unresolved.map(classifyUnresolved);
    const introducedUnresolved = unresolved.filter((reference) => reference.change !== 'pre-existing');
    const referenceDelta = {
      added: extracted.edges.filter((edge) => !oldKeys.has(edgeKey(edge))),
      removed: oldEdges.filter((edge) => !newKeys.has(edgeKey(edge))),
      unresolved,
      introducedUnresolved,
      expandedAdded: expandedAfter.filter((edge) => !expandedOldKeys.has(edgeKey(edge))),
      expandedRemoved: expandedBefore.filter((edge) => !expandedNewKeys.has(edgeKey(edge))),
    };
    const capabilities = capabilityInventory(paths, baselineContract);
    const knownIds = new Set(baselineContract.capabilities.map((c) => c.id));
    const nextIds = new Set(capabilities.map((c) => c.id));
    const unclassifiedCapabilities = capabilities.filter((c) => !knownIds.has(c.id));
    const removedCapabilities = baselineContract.capabilities.filter((c) => !nextIds.has(c.id)).map((c) => c.id).sort(byText);
    const unclassifiedResources = sourceManifest.filter(([, , group]) => group === null).map(([path]) => path);
    const gaps = nativeGaps(baselineContract, validation.sourceResolutions);
    const changedPaths = [...delta.added, ...delta.changed, ...delta.removed].map((file) => file.path);
    const impacted = new Set([...changedPaths, ...referenceDelta.added.flat(), ...referenceDelta.removed.flat(),
      ...referenceDelta.expandedAdded.flat(), ...referenceDelta.expandedRemoved.flat(),
      ...introducedUnresolved.map((r) => r.from)]);
    const reverse = new Map();
    for (const [from, target] of sortedEdges([...expandedBefore, ...expandedAfter])) {
      if (!reverse.has(target)) reverse.set(target, new Set());
      reverse.get(target).add(from);
    }
    const queue = [...impacted];
    for (let i = 0; i < queue.length; i++) {
      for (const from of reverse.get(queue[i]) ?? []) {
        if (!impacted.has(from)) { impacted.add(from); queue.push(from); }
      }
    }
    const groups = new Set([...impacted].map(own).filter(Boolean));
    for (const gap of gaps) groups.add(gap.capabilityId);
    for (const id of removedCapabilities) groups.add(id);
    const affectedIds = new Set([...groups].filter((id) => knownIds.has(id)));
    let changed = true;
    while (changed) {
      changed = false;
      for (const c of baselineContract.capabilities) {
        if (!affectedIds.has(c.id) && c.dependsOn.some((id) => affectedIds.has(id))) {
          affectedIds.add(c.id); groups.add(c.upstream.dependencyGroup); changed = true;
        }
      }
    }
    const metadataChanges = [['revision', nextRevision], ['version', nextVersion], ['lastChangeRevision', nextLastChangeRevision]]
      .filter(([key, value]) => baselineContract.source[key] !== value)
      .map(([field, value]) => ({ field, before: baselineContract.source[field], after: value }));
    const decisions = [];
    for (const id of [...affectedIds].sort(byText)) {
      const c = baselineContract.capabilities.find((entry) => entry.id === id);
      const owner = baselineContract.dependencyGroups.find((group) => group.id === c.upstream.dependencyGroup).nativeResolution.owner;
      decisions.push({ type: 'native-resolution', capabilityId: id, owner, nativePaths: c.native.paths,
        reason: 'Owner must retain, replace, retire or explicitly defer the native resolution; this comparison changes no mapping.' });
      decisions.push({ type: 'semantic-owner', capabilityId: id, owner,
        reason: 'Owner must review critical constraints and supply independent semantic evidence; byte and reference deltas prove no equivalence.' });
    }
    const resolutions = new Map(validation.sourceResolutions.map((resolution) => [resolution.sourcePath, resolution]));
    for (const id of [...groups].sort(byText)) {
      const group = baselineContract.dependencyGroups.find((entry) => entry.id === id);
      decisions.push({ type: 'dependency-resolution', dependencyGroup: id, owner: group.nativeResolution.owner,
        disposition: group.nativeResolution.disposition, nativePaths: group.nativeResolution.nativePaths,
        reason: 'Dependency owner must review affected source resources; inherited dispositions do not absorb new or changed content.' });
    }
    for (const path of [...impacted].filter((path) => before.has(path) || after.has(path)).sort(byText)) {
      const resolution = resolutions.get(path);
      decisions.push({ type: 'resource-resolution', sourcePath: path, dependencyGroup: own(path),
        owner: resolution?.owner ?? baselineContract.dependencyGroups.find((group) => group.id === own(path))?.nativeResolution.owner ?? null,
        baselineDisposition: resolution?.disposition ?? null, baselineNativePaths: resolution?.nativePaths ?? [],
        reason: resolution ? 'Review the existing resource resolution and its semantic constraints.'
          : 'No exact baseline file resolution exists; the owner must decide how this resource is resolved natively.' });
    }
    for (const gap of gaps) decisions.push({ type: 'missing-native-resolution', ...gap });
    for (const path of unclassifiedResources) decisions.push({ type: 'classify-resource', path,
      reason: 'No baseline capability resource root owns this resource; an owner must classify it.' });
    for (const c of unclassifiedCapabilities) decisions.push({ type: 'classify-capability', capabilityId: c.id, path: c.upstreamPath,
      reason: 'New upstream capability requires an explicit native resolution and semantic owner.' });
    for (const ref of introducedUnresolved) decisions.push({ type: 'unresolved-reference', ...ref });
    if (metadataChanges.length) decisions.push({ type: 'source-metadata', changes: metadataChanges,
      reason: 'Revisions and version are caller-supplied and unauthenticated; verify provenance outside this offline comparison.' });
    const hasDelta = changedPaths.length > 0 || referenceDelta.added.length > 0 || referenceDelta.removed.length > 0
      || introducedUnresolved.length > 0 || gaps.length > 0 || metadataChanges.length > 0
      || unclassifiedResources.length > 0 || unclassifiedCapabilities.length > 0 || removedCapabilities.length > 0;
    const dependencyGroups = [...new Set(sourceManifest.map(([, , group]) => group))].sort((a, b) => byText(a ?? '', b ?? ''))
      .map((id) => { const rows = sourceManifest.filter((row) => row[2] === id).map(([path, hash]) => [path, hash]);
        return { id, fileCount: rows.length, sha256: digest(JSON.stringify(rows)), status: 'inventory-only' }; });
    return {
      schemaVersion: 1, ok: true, status: hasDelta ? 'review-required' : 'identical', exitCode: hasDelta ? 1 : 0,
      evidenceBoundary: 'Offline raw-byte and literal-reference comparison only. Baseline validation is source-inventory-only, not full native capability acceptance. No sync, fetch, execution, install, pin update, native implementation or semantic absorption is performed.',
      baselineValidationScope: validation.validationScope, reconstruction,
      metadataTrust: 'Revision values and version are caller-supplied, not authenticated. Snapshot bytes do not establish Git provenance.',
      baseline: { revision: baselineContract.source.revision, version: baselineContract.source.version,
        lastChangeRevision: baselineContract.source.lastChangeRevision, fileCount: before.size,
        manifestSha256: baselineContract.source.manifestSha256, referenceEdgeCount: oldEdges.length,
        referenceEdgesSha256: digest(JSON.stringify(oldEdges)) },
      candidate: { revision: nextRevision, version: nextVersion, lastChangeRevision: nextLastChangeRevision,
        fileCount: paths.length, manifestEncoding: baselineContract.source.manifestEncoding,
        manifestSha256: digest(JSON.stringify(sourceManifest)), sourceManifest, dependencyGroups,
        referenceEdgeCount: extracted.edges.length, referenceEdgesSha256: digest(JSON.stringify(extracted.edges)),
        referenceEdges: extracted.edges, expandedReferenceEdges: expandedAfter, capabilities },
      files: delta, references: referenceDelta, metadataChanges, removedCapabilities,
      affected: { capabilityIds: [...affectedIds].sort(byText), dependencyGroups: [...groups].sort(byText), sourcePaths: [...impacted].sort(byText) },
      unclassified: { resources: unclassifiedResources, capabilities: unclassifiedCapabilities },
      nativeResolutionGaps: gaps, requiredDecisions: decisions,
    };
  } catch (error) {
    return { schemaVersion: 1, ok: false, status: 'invalid-input', exitCode: 2, issues: [error.message] };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let result;
  try {
    const { values, tokens } = parseArgs({ options: Object.fromEntries([
      'baseline-contract', 'snapshot-root', 'next-revision', 'next-version', 'next-last-change-revision',
    ].map((name) => [name, { type: 'string' }])), strict: true, allowPositionals: false, tokens: true });
    assert(new Set(tokens.map((token) => token.name)).size === tokens.length, 'duplicate CLI flags are not allowed');
    for (const flag of ['baseline-contract', 'snapshot-root', 'next-revision', 'next-version', 'next-last-change-revision']) {
      assert(typeof values[flag] === 'string', `missing --${flag}`);
    }
    const contractFile = localPath(values['baseline-contract'], 'baselineContract');
    assert(lstatSync(contractFile).isFile(), 'baselineContract: expected a JSON file');
    result = compareNativeUpstream({ baselineContract: JSON.parse(readFileSync(contractFile, 'utf8')),
      snapshotRoot: values['snapshot-root'], nextRevision: values['next-revision'], nextVersion: values['next-version'],
      nextLastChangeRevision: values['next-last-change-revision'] });
  } catch (error) {
    result = { schemaVersion: 1, ok: false, status: 'invalid-input', exitCode: 2, issues: [error.message],
      usage: 'node scripts/compare-native-upstream.mjs --baseline-contract <local.json> --snapshot-root <local-directory> --next-revision <40-hex> --next-version <version> --next-last-change-revision <40-hex>' };
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.exitCode;
}
