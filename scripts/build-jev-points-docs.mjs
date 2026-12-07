#!/usr/bin/env node
/**
 * Builds the judgment-point status table in docs/HOOKS.md from the registry
 * (scripts/lib/jev-points.mjs).
 *
 * Usage:
 *   node scripts/build-jev-points-docs.mjs           rewrite the table block
 *   node scripts/build-jev-points-docs.mjs --check   exit 1 when the committed block is stale
 *
 * The table lives between the `<!-- jev-points:begin -->` and
 * `<!-- jev-points:end -->` markers in the "Judgment Points Registry" section
 * of docs/HOOKS.md. Everything outside the markers is hand-written; the block
 * itself must never be edited by hand (jev-points:check fails on it).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  BREAKER_MAX_SECONDS,
  BREAKER_SECONDS,
  DEFAULT_EXCERPT_CHARS,
  JEV_POINTS,
  NAMED_ONLY_POINTS,
  POINT_DEFAULT_EXCERPT_CHARS,
  POINT_PRIORITY,
  PRIORITY_SHARE,
} from './lib/jev-points.mjs';

export const BEGIN_MARKER = '<!-- jev-points:begin -->';
export const END_MARKER = '<!-- jev-points:end -->';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const DOC_PATH = join(REPO_ROOT, 'docs', 'HOOKS.md');

const typeLabel = (type) =>
  type === 'noul' ? 'Noul' : type === 'score' ? 'Score' : type === 'choice' ? 'Choice' : type;

/** The table's names for the registry's variant keys, in display order. */
const PATH_LABELS = { ts: 'ts', script: 'node', hook: 'hook' };
const PATH_ORDER = ['ts', 'script', 'hook'];

/** The type labels of one question set, in set order. */
function setTypes(set) {
  const labels = [];
  for (const question of Object.values(set)) {
    const label = typeLabel(question.type);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/**
 * "Noul + Score" for one sending path. The ts and script variants hold
 * question sets; the hooks-host compaction module holds the main score
 * question plus the optional paste question and the optional block verdicts
 * (the blocks are rated by level, like a score question). The named main
 * template is the same question in the named shape, not another type.
 */
function pathTypes(variant) {
  if (variant?.questionSets) {
    const labels = [];
    for (const set of variant.questionSets) {
      for (const label of setTypes(set)) {
        if (!labels.includes(label)) labels.push(label);
      }
    }
    return labels.join(' + ') || '—';
  }
  return ['Score', 'Noul paste', 'block score'].join(' + ');
}

/**
 * The Type cell. One label ("Noul + Score") when every sending path of the
 * point asks the same types; otherwise the types per path
 * ("ts: Noul + Score; node: Noul"), so a reader of one path sees the whole
 * contract. The hooks-host compaction path also says that its paste and
 * block questions depend on their options.
 */
function typeCell(point) {
  const { variants } = JEV_POINTS[point];
  const cells = PATH_ORDER.filter((path) => variants[path]).map((path) => {
    const types = pathTypes(variants[path]);
    const shown =
      path === 'hook'
        ? `${types} (paste and block score depend on OMC_JEV_COMPACT_PASTES and OMC_JEV_COMPACT_BLOCKS)`
        : types;
    return { types, shown: `${PATH_LABELS[path]}: ${shown}` };
  });
  const distinct = new Set(cells.map((cell) => cell.types));
  if (distinct.size === 1) return cells[0].types;
  return cells.map((cell) => cell.shown).join('; ');
}

export function renderStatusBlock() {
  const rows = [];
  rows.push('| Point | Status | Event | Hook | Decision | Type | Blocking | Excerpt default | Priority | Calibration model |');
  rows.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const [point, entry] of Object.entries(JEV_POINTS)) {
    const name = NAMED_ONLY_POINTS.includes(point) ? `\`${point}\`*` : `\`${point}\``;
    const excerpt = POINT_DEFAULT_EXCERPT_CHARS[point] ?? DEFAULT_EXCERPT_CHARS;
    const priority = POINT_PRIORITY[point] ?? 'medium';
    rows.push(
      `| ${name} | \`${entry.status}\` | ${entry.event} | ${entry.hook} | ${entry.summary} | ${typeCell(point)} | ${entry.blocking ? '**Yes**' : 'No'} | ${excerpt} | ${priority} | ${entry.calibrationModel} |`,
    );
  }
  return [
    '`' + NAMED_ONLY_POINTS.join('`, `') + '` are named-only: `all` and `all:active` never enable them, so each needs its own entry in `OMC_JEV`.',
    '',
    ...rows,
    '',
    `Excerpt default: the maximum string length sent in state when neither \`OMC_JEV_EXCERPT_CHARS_<POINT>\` nor, for a point without its own default, \`OMC_JEV_EXCERPT_CHARS\` is set (global default ${DEFAULT_EXCERPT_CHARS}). Priority: the share of a machine-wide \`OMC_JEV_MAX_RPM\` limit the point may use before it is held back (high ${PRIORITY_SHARE.high * 100}%, medium ${PRIORITY_SHARE.medium * 100}%, low ${PRIORITY_SHARE.low * 100}%), together with the shared breaker pauses (${BREAKER_SECONDS.transient}/${BREAKER_SECONDS.account}/${BREAKER_SECONDS.noResponse} s, capped at ${BREAKER_MAX_SECONDS} s; see [Shared breaker and request limit](#shared-breaker-and-request-limit)).`,
  ].join('\n');
}

function blockRange(doc) {
  const begin = doc.indexOf(BEGIN_MARKER);
  const end = doc.indexOf(END_MARKER);
  if (begin === -1 || end === -1 || end < begin) return undefined;
  return { begin, end: end + END_MARKER.length };
}

function main() {
  const checkMode = process.argv.includes('--check');
  const doc = readFileSync(DOC_PATH, 'utf8');
  const range = blockRange(doc);
  if (!range) {
    console.error(`jev-points: markers not found or out of order in ${DOC_PATH}`);
    return 1;
  }
  const block = renderStatusBlock();
  const current = doc.slice(range.begin + BEGIN_MARKER.length, range.end - END_MARKER.length);
  if (checkMode) {
    if (current !== '\n' + block + '\n') {
      console.error('jev-points: the status block in docs/HOOKS.md does not match the registry.');
      console.error('jev-points: run `npm run jev-points:build` to regenerate it.');
      return 1;
    }
    console.log(`jev-points: docs/HOOKS.md status block is fresh (${Object.keys(JEV_POINTS).length} points).`);
    return 0;
  }
  const updated = doc.slice(0, range.begin + BEGIN_MARKER.length) + '\n' + block + '\n' + doc.slice(range.end - END_MARKER.length);
  if (updated !== doc) writeFileSync(DOC_PATH, updated);
  console.log(`jev-points: wrote the docs/HOOKS.md status block (${Object.keys(JEV_POINTS).length} points).`);
  return 0;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exit(main());
