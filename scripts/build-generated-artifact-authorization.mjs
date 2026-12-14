#!/usr/bin/env node
// Build one `.github/generated-artifact-authorizations.json` entry for a release PR.
//
// The verifier (`scripts/verify-generated-artifact-authorization.mjs`) hashes the
// canonical generated-file closure of the PR: every `dist/` or `bridge/` path in the
// merge-base...head comparison, sorted by filename, serialized as
// `{status, filename, sha, previousFilename}`. This builder derives that closure from
// the local checkout and hashes it with the verifier's own canonicalization, so both
// sides agree byte for byte. Default to the checked-in v2 manifest's full file list.
// Use --schema-version 3 only for a v3 manifest (count and digest only).
//
// Blob shas are content-addressed, so re-authoring or re-signing the head commit
// without touching the tree leaves `generatedDelta` and `generatedFiles` valid and
// only `headSha` needs refreshing.
//
// Usage:
//   node scripts/build-generated-artifact-authorization.mjs \
//     --pull 4066 --base origin/main --head HEAD --target main \
//     --owner Yeachan-Heo --expires 2026-10-01T00:00:00.000Z
//
// Prints the entry to stdout; `--out <path>` writes it instead.

import { execFileSync } from 'child_process';
import { writeFileSync } from 'fs';
import { calculateGeneratedDelta, canonicalizeGeneratedFiles } from './verify-generated-artifact-authorization.mjs';

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
}

const pullNumber = Number.parseInt(arg('pull') || '', 10);
const baseRef = arg('base', 'origin/main');
const headRef = arg('head', 'HEAD');
const targetRef = arg('target', 'main');
const owner = arg('owner', 'Yeachan-Heo');
const expiresAt = arg('expires');
const outPath = arg('out');
const schemaVersion = process.argv.includes('--schema-version') ? arg('schema-version') : '2';

if (schemaVersion !== '2' && schemaVersion !== '3') {
  console.error('--schema-version must be 2 or 3');
  process.exit(2);
}
if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) {
  console.error('--pull <number> is required');
  process.exit(2);
}
if (!expiresAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) {
  console.error('--expires <canonical UTC timestamp with milliseconds> is required');
  process.exit(2);
}

const mergeBaseSha = git(['merge-base', baseRef, headRef]);
const headSha = git(['rev-parse', headRef]);

const statusOf = code => {
  if (code.startsWith('R')) return 'renamed';
  if (code.startsWith('C')) return 'copied';
  if (code === 'A') return 'added';
  if (code === 'D') return 'removed';
  return 'modified';
};

// `-z` keeps paths verbatim, independent of core.quotePath; `--raw` carries blob ids.
// The full tree is compared so a rename into dist/ or bridge/ is seen as the verifier sees it.
const raw = execFileSync(
  'git',
  ['diff', '--raw', '-z', '--no-abbrev', '--find-renames', `${mergeBaseSha}...${headSha}`],
  { encoding: 'utf8', maxBuffer: 1 << 28 },
);
const changed = [];
const fields = raw.split('\0');
for (let index = 0; index < fields.length - 1; ) {
  // `:<srcMode> <dstMode> <srcSha> <dstSha> <status>`, then one path, or two for renames and copies.
  const [, , srcSha, dstSha, code] = fields[index].split(' ');
  const status = statusOf(code);
  const renamed = status === 'renamed' || status === 'copied';
  const filename = renamed ? fields[index + 2] : fields[index + 1];
  const previousFilename = renamed ? fields[index + 1] : null;
  // A removed path no longer exists at head, so its blob comes from the base side.
  const sha = status === 'removed' ? srcSha : dstSha;
  changed.push({ status, filename, sha, previous_filename: previousFilename });
  index += renamed ? 3 : 2;
}

const generatedFiles = canonicalizeGeneratedFiles(changed);
const entry = {
  pullNumber,
  targetRef,
  mergeBaseSha,
  headSha,
  owner,
  expiresAt,
  generatedDelta: calculateGeneratedDelta(generatedFiles),
  ...(schemaVersion === '2' ? { generatedFiles } : {}),
};

const serialized = `${JSON.stringify(entry, null, 2)}\n`;
if (outPath) {
  writeFileSync(outPath, serialized);
  console.error(`wrote ${outPath}: ${entry.generatedDelta.count} generated file(s), digest ${entry.generatedDelta.sha256}`);
} else {
  process.stdout.write(serialized);
}
