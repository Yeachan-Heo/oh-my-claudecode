/**
 * Scores a refinement rubric and freezes it for one run. Used by the refine skill.
 *
 * Source: claude-octopus config/refinement-rubrics.md (MIT). The profiles, the 0-4 scale, the criterion minimum
 * and the aggregate target are read from skills/refine/references/rubrics.json, which carries that source.
 *
 * Scoring: a criterion score is a number from 0 to 4 or null. Null means no tool or source could check the
 * criterion, so it is unverified; it adds 0 to the aggregate and is listed by name. The aggregate is the sum of
 * weight * score / 4 over the scored criteria, rounded to two decimals. The verdict is fail when a scored criterion
 * is below the minimum, even beside a null; otherwise unverified when any criterion is null; otherwise pass when the
 * aggregate reaches the target, and fail when it does not. A null never gives pass.
 *
 * Freezing: the first freezeRubric call in a run directory writes rubric.json and rubric.lock (the sha256 of
 * rubric.json). A later call with a different rubric throws RubricChangedError.
 *
 * CLI: node rubric-score.mjs --run-dir <dir> --profile <name> --scores '<json array>'
 * Prints the result as JSON. Exit codes: 0 scored, 1 unexpected failure, 2 invalid input (no baseline is written),
 * 4 rubric changed after the baseline.
 */

import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { parseArgs } from 'node:util';

hardenWindowsExeSearch();

const RUBRICS_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'refine', 'references', 'rubrics.json');
const USAGE = "usage: node rubric-score.mjs --run-dir <dir> --profile <name> --scores '<json array>'";

export class RubricChangedError extends Error {
  constructor(runDir) {
    super('rubric changed after baseline');
    this.name = 'RubricChangedError';
    this.runDir = runDir;
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyText = (value) => typeof value === 'string' && value.trim() !== '';
const isPositiveWeight = (value) => Number.isFinite(value) && value > 0;

function isWellFormedProfile(profile) {
  return (
    isPlainObject(profile) &&
    Array.isArray(profile.criteria) &&
    profile.criteria.length > 0 &&
    profile.criteria.every(
      (criterion) => isPlainObject(criterion) && isNonEmptyText(criterion.name) && isPositiveWeight(criterion.weight),
    )
  );
}

export function loadRubrics() {
  const rubrics = JSON.parse(readFileSync(RUBRICS_FILE, 'utf8'));
  const profiles = rubrics?.profiles;
  const wellFormed =
    isPlainObject(profiles) &&
    Object.keys(profiles).length > 0 &&
    Number.isFinite(rubrics.criterionMinimum) &&
    Number.isFinite(rubrics.aggregateTarget) &&
    Object.values(profiles).every(isWellFormedProfile);
  if (!wellFormed) throw new Error(`malformed rubric config: ${RUBRICS_FILE}`);
  return rubrics;
}

export function profileRubric(profile, rubrics = loadRubrics()) {
  if (!Object.hasOwn(rubrics.profiles, profile)) throw new Error(`unknown profile: ${profile}`);
  // A JSON round trip gives the caller its own copy; the rubric data is plain JSON.
  return JSON.parse(
    JSON.stringify({
      profile,
      criterionMinimum: rubrics.criterionMinimum,
      aggregateTarget: rubrics.aggregateTarget,
      criteria: rubrics.profiles[profile].criteria,
    }),
  );
}

export function scoreRubric(rubric, scores) {
  const { criteria, criterionMinimum, aggregateTarget } = rubric;
  if (!Array.isArray(scores) || scores.length !== criteria.length) {
    throw new Error(`expected one score per criterion (${criteria.length})`);
  }
  let total = 0;
  const failingCriteria = [];
  const unverifiedCriteria = [];
  criteria.forEach((criterion, index) => {
    const score = scores[index];
    if (score === null) {
      unverifiedCriteria.push(criterion.name);
      return;
    }
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 4) {
      throw new Error(`score for "${criterion.name}" must be null or a number from 0 to 4`);
    }
    total += (criterion.weight * score) / 4;
    if (score < criterionMinimum) failingCriteria.push(criterion.name);
  });
  const aggregate = Math.round(total * 100) / 100;
  let verdict;
  if (failingCriteria.length > 0) verdict = 'fail';
  else if (unverifiedCriteria.length > 0) verdict = 'unverified';
  else verdict = aggregate >= aggregateTarget ? 'pass' : 'fail';
  return { aggregate, failingCriteria, unverifiedCriteria, verdict };
}

// Object keys sorted at every level, so the same rubric always gives the same bytes and hash.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function freezeRubric(runDir, rubric) {
  const body = `${JSON.stringify(canonical(rubric), null, 2)}\n`;
  const sha256 = createHash('sha256').update(body).digest('hex');
  const lockPath = join(runDir, 'rubric.lock');
  const rubricPath = join(runDir, 'rubric.json');
  mkdirSync(runDir, { recursive: true });
  let created = true;
  try {
    // The lock is claimed before the rubric file is written, so only the call that wins it writes rubric.json.
    writeFileSync(lockPath, `${JSON.stringify({ sha256 })}\n`, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    created = false;
    const baseline = JSON.parse(readFileSync(lockPath, 'utf8')).sha256;
    if (baseline !== sha256) throw new RubricChangedError(runDir);
  }
  // A matching lock names this same body, so a missing rubric file left by an interrupted first call is restored here.
  if (created || !existsSync(rubricPath)) writeFileSync(rubricPath, body);
  return { sha256, created };
}

function fail(code, message) {
  process.stderr.write(`rubric-score: ${message}\n`);
  return code;
}

function runCli(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: { 'run-dir': { type: 'string' }, profile: { type: 'string' }, scores: { type: 'string' } },
    }));
  } catch (error) {
    return fail(2, `${error.message}\n${USAGE}`);
  }
  if (!values['run-dir'] || !values.profile || values.scores === undefined) return fail(2, USAGE);
  let scores;
  try {
    scores = JSON.parse(values.scores);
  } catch {
    return fail(2, 'scores must be a JSON array');
  }
  let rubrics;
  try {
    rubrics = loadRubrics();
  } catch (error) {
    return fail(1, `rubric config unreadable: ${error.message}`);
  }
  let rubric;
  let result;
  try {
    rubric = profileRubric(values.profile, rubrics);
    result = scoreRubric(rubric, scores);
  } catch (error) {
    return fail(2, error.message);
  }
  try {
    const { sha256 } = freezeRubric(values['run-dir'], rubric);
    process.stdout.write(`${JSON.stringify({ profile: rubric.profile, ...result, rubricSha256: sha256 }, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof RubricChangedError) return fail(4, error.message);
    return fail(1, error.message);
  }
}

// The file name, not the module URL: the CLI bundle (bridge/cli.cjs) imports this module, and in the bundle import.meta.url is the bundle's
// URL, so a URL comparison would run the rubric CLI on the bundle's own arguments. realpath: a symlink to the script has the link path in argv[1].
const isMain = (() => {
  try {
    return process.argv[1] !== undefined && /rubric-score\.mjs$/.test(realpathSync(process.argv[1]));
  } catch {
    return false;
  }
})();
if (isMain) process.exitCode = runCli(process.argv.slice(2));
