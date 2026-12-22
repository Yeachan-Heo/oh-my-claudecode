// Compares two PR-program snapshots and reports what changed in a way that
// matters. Delta rules follow loopx skills/loopx-pr-program/scripts/diff_snapshot.py
// (Apache-2.0): timestamps alone are observation only, removals and baseline
// advance require a complete snapshot taken with the same scope fingerprint.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

export const SNAPSHOT_SCHEMA = 'omc_pr_program_snapshot_v1';

export const MATERIAL_FIELDS = [
  'title',
  'state',
  'draft',
  'target_branch',
  'head_sha',
  'checks',
  'review',
  'work_item',
  'theme',
  'priority',
  'requirement_ids',
  'depends_on',
  'supersedes',
  'description_digest',
  'review_digest',
];

export function assertSnapshot(snapshot, label = 'snapshot') {
  if (
    typeof snapshot !== 'object' ||
    snapshot === null ||
    snapshot.schema_version !== SNAPSHOT_SCHEMA ||
    !Array.isArray(snapshot.rows) ||
    typeof snapshot.result_completeness?.complete !== 'boolean' ||
    typeof snapshot.fingerprint !== 'string'
  ) {
    throw new Error(`not a PR-program snapshot: ${label}`);
  }
}

function rowsByRef(snapshot) {
  const rows = new Map();
  for (const row of snapshot.rows) {
    if (typeof row?.ref !== 'string' || row.ref === '') throw new Error('snapshot row without ref');
    if (rows.has(row.ref)) throw new Error(`duplicate ref: ${row.ref}`);
    rows.set(row.ref, row);
  }
  return rows;
}

function sortedRefs(rows) {
  return [...rows.keys()].sort();
}

function pick(row, fields) {
  return Object.fromEntries(fields.map((field) => [field, row[field]]));
}

export function diff(previous, current) {
  assertSnapshot(current, 'current');
  if (previous) assertSnapshot(previous, 'previous');
  const currentRows = rowsByRef(current);
  const previousRows = previous ? rowsByRef(previous) : new Map();
  const sameScope = !previous || previous.fingerprint === current.fingerprint;
  const confirmed = current.result_completeness.complete && sameScope;

  const added = sortedRefs(currentRows).filter((ref) => !previousRows.has(ref));
  const removed = confirmed ? sortedRefs(previousRows).filter((ref) => !currentRows.has(ref)) : [];
  const changed = [];
  for (const ref of sortedRefs(currentRows).filter((key) => previousRows.has(key))) {
    const before = previousRows.get(ref);
    const after = currentRows.get(ref);
    const fields = MATERIAL_FIELDS.filter((field) => !isDeepStrictEqual(before[field], after[field]));
    if (fields.length > 0) changed.push({ ref, fields, before: pick(before, fields), after: pick(after, fields) });
  }
  const material = [...new Set([...added, ...removed, ...changed.map((item) => item.ref)])].sort();
  return { added, removed, changed, material, baselineAdvance: confirmed, scopeChanged: !sameScope };
}

export function resultHash(snapshot) {
  const rows = rowsByRef(snapshot);
  const view = sortedRefs(rows).map((ref) => pick(rows.get(ref), ['ref', ...MATERIAL_FIELDS]));
  return createHash('sha256').update(JSON.stringify(view)).digest('hex');
}
