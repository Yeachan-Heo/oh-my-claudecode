#!/usr/bin/env node
/* global console, process */
/**
 * Jev shadow-log eval tool (ticket 10): the promotion engine.
 *
 * Reads the shared shadow log (JSONL, written by resolveJudgment) and produces
 * per-point promotion evidence: request count, mode distribution, twin-vs-Jev
 * agreement rate over COMPARABLE pairs only, bounded disagreement examples,
 * mean/p95 durationMs, and usage sums when lines carry usage data.
 *
 * Usage: node scripts/jev-eval.mjs [logPath] [--json] [--include-rotated]
 *   logPath  defaults to the state root's jev/shadow.jsonl (mirrors the
 *            resolution in src/hooks/jev/config.ts)
 *   --include-rotated  also reads the files that OMC_JEV_LOG_MAX_MB rotation
 *            renamed next to logPath, oldest first, before logPath itself,
 *            one file in memory at a time
 *
 * Pure Node, zero dependencies, reads the log only. Never writes anything.
 * Exit codes: 0 on success (including empty/missing log), 1 on usage error.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { readRegularFile } from './lib/regular-file.mjs';
import { choiceOf, noulProbability, scoreOf } from './lib/jev-answers.mjs';
import { LOOP_CONTINUATION_NOUL_YES_THRESHOLD, NOUL_YES_THRESHOLD } from './lib/jev-points.mjs';

const MODES = ['shadow', 'active', 'degraded', 'off', 'cap', 'circuit-open'];
// Calls held back by the request cap or an open breaker were never sent: they
// count in their mode, not as latency samples.
const HELD_BACK_MODES = new Set(['cap', 'circuit-open']);
const MAX_EXAMPLES = 5;
const MAX_ROTATION_PASSES = 3;
// The stamp of a rotated file: YYYYMMDD-HHmmss.
const STAMP_LENGTH = 15;
const BOUND_CHARS = 200;

/**
 * Mirror of the log-dir resolution in src/hooks/jev/config.ts:
 *   OMC_JEV_LOG_DIR || join(getOmcRoot(), 'state', 'jev')
 * Path resolution is delegated to resolveOmcStateRoot so workspace markers,
 * OMC_STATE_DIR branding and worktree common-dir resolution stay in one place.
 */
export async function defaultLogPath(env = process.env, cwd = process.cwd()) {
  if (env.OMC_JEV_LOG_DIR) return join(env.OMC_JEV_LOG_DIR, 'shadow.jsonl');
  // resolveOmcStateRoot owns workspace markers, OMC_STATE_DIR branding and
  // worktree common-dir resolution; deriving `.omc` here would fork that
  // contract (and trips scripts/ci/check-multirepo-paths.mjs).
  const omcRoot = await resolveOmcStateRoot(gitTopLevel(cwd) || cwd);
  return join(omcRoot, 'state', 'jev', 'shadow.jsonl');
}

function gitTopLevel(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 5000,
    }).trim() || null;
  } catch {
    return null;
  }
}


/** The yes threshold of a Noul answer for a point: loop-continuation has its own, every other point the shared one. */
function noulYesThresholdOf(point) {
  return point === 'loop-continuation' ? LOOP_CONTINUATION_NOUL_YES_THRESHOLD : NOUL_YES_THRESHOLD;
}

/**
 * Compare one twin answer against one Jev answer.
 * Returns true/false when the pair is comparable, null when incommensurable
 * (including missing Jev answer, e.g. degraded lines).
 * Comparable shapes: twin boolean <-> Jev noul.noul; twin string <-> Jev
 * choice.choice; twin number <-> Jev score.score. The choice is read in lower
 * case (the wire literals are lower case). The score is any finite number: the
 * eval does not know the scale of a point. The API returns noul as the
 * probability of "yes" (0-1); the point's yes threshold makes it yes (0.5 or
 * more; 0.33 or more for loop-continuation), as in the hooks. A noul value
 * outside 0-1 is unreadable, so the pair is null. `point` is the row's point;
 * without it the shared 0.5 applies.
 */
export function comparePair(heuristic, jev, point) {
  if (jev === null || typeof jev !== 'object') return null;
  if (jev.type === 'noul' && typeof heuristic === 'boolean') {
    const probability = noulProbability(jev);
    return probability === undefined ? null : heuristic === (probability >= noulYesThresholdOf(point));
  }
  if (jev.type === 'choice' && typeof heuristic === 'string') {
    const choice = choiceOf(jev);
    return choice === undefined ? null : heuristic === choice;
  }
  if (jev.type === 'score' && typeof heuristic === 'number') {
    const score = scoreOf(jev, -Infinity, Infinity);
    return score === undefined ? null : heuristic === score;
  }
  return null;
}

/** Stringify a value for display, bounded to BOUND_CHARS. */
function bounded(value, max = BOUND_CHARS) {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return text.length > max ? text.slice(0, max) + '...' : text;
}

function newPointStats(point) {
  const modes = {};
  for (const m of MODES) modes[m] = 0;
  return {
    point,
    requests: 0,
    modes,
    comparable: 0,
    agree: 0,
    disagree: 0,
    nonComparable: 0,
    agreementRate: null,
    durationMs: { mean: 0, p95: 0 },
    usage: undefined,
    disagreements: [],
  };
}

/**
 * Parse JSONL text (or an iterable of lines) and compute the full per-point
 * report. Malformed (unparseable or unattributable) lines are counted, never
 * fatal.
 */
export function analyzeLog(text, logPath) {
  const byPoint = new Map();
  let totalLines = 0;
  let malformed = 0;

  for (const line of typeof text === 'string' ? text.split('\n') : text) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    totalLines += 1;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      malformed += 1;
      continue;
    }
    if (entry === null || typeof entry !== 'object' || typeof entry.point !== 'string') {
      malformed += 1;
      continue;
    }
    // Accept either a mode (normal row) or a skipped field (fork skip row)
    const isSkipRow = typeof entry.skipped === 'string';
    if (!isSkipRow && typeof entry.mode !== 'string') {
      malformed += 1;
      continue;
    }
    let stats = byPoint.get(entry.point);
    if (!stats) {
      stats = newPointStats(entry.point);
      byPoint.set(entry.point, stats);
    }
    stats.requests += 1;
    // Skip rows do not contribute to mode statistics
    if (!isSkipRow) {
      if (Object.hasOwn(stats.modes, entry.mode)) {
        stats.modes[entry.mode] += 1;
      }
    }
    const duration = typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) ? entry.durationMs : 0;
    stats._durations ??= [];
    // Skip rows have zero duration and do not contribute to latency statistics
    if (!isSkipRow && !HELD_BACK_MODES.has(entry.mode)) stats._durations.push(duration);

    const verdict = comparePair(entry.heuristic, entry.jev, entry.point);
    if (verdict === null) {
      stats.nonComparable += 1;
    } else if (verdict) {
      stats.comparable += 1;
      stats.agree += 1;
    } else {
      stats.comparable += 1;
      stats.disagree += 1;
      if (stats.disagreements.length < MAX_EXAMPLES) {
        stats.disagreements.push({
          state: bounded(entry.state),
          heuristic: bounded(entry.heuristic),
          jev: bounded(entry.jev),
        });
      }
    }
    if (entry.usage && typeof entry.usage === 'object') {
      stats.usage ??= { inputTokens: 0, outputTokens: 0 };
      stats.usage.inputTokens += typeof entry.usage.input_tokens === 'number' ? entry.usage.input_tokens : 0;
      stats.usage.outputTokens += typeof entry.usage.output_tokens === 'number' ? entry.usage.output_tokens : 0;
    }
  }

  const points = [...byPoint.values()].sort((a, b) => (a.point < b.point ? -1 : 1));
  for (const stats of points) {
    if (stats.comparable > 0) {
      stats.agreementRate = round2(stats.agree / stats.comparable);
    }
    const durations = stats._durations.sort((a, b) => a - b);
    const mean = durations.length ? durations.reduce((sum, d) => sum + d, 0) / durations.length : 0;
    const p95Index = Math.max(0, Math.ceil(0.95 * durations.length) - 1);
    stats.durationMs = { mean: round2(mean), p95: durations[p95Index] ?? 0 };
    delete stats._durations;
  }

  return {
    logPath,
    totalLines,
    malformed,
    points,
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/** Render the report as a human-readable table. */
export function formatReport(report) {
  const lines = [
    `jev shadow-log eval: ${report.logPath}`,
    `lines: ${report.totalLines}  malformed: ${report.malformed}  points: ${report.points.length}`,
    '',
  ];
  if (Array.isArray(report.logFiles)) {
    lines.splice(1, 0, `files: ${report.logFiles.length} (rotated logs included, oldest first)`);
  }
  for (const stats of report.points) {
    const modeSummary = MODES.filter((m) => stats.modes[m] > 0)
      .map((m) => `${m}=${stats.modes[m]}`)
      .join(' ') || 'none';
    const rate = stats.agreementRate === null ? 'n/a (no comparable pairs)' : `${(stats.agreementRate * 100).toFixed(1)}%`;
    lines.push(`== ${stats.point} ==`);
    lines.push(`  requests: ${stats.requests}   modes: ${modeSummary}`);
    lines.push(`  comparable: ${stats.comparable}  agree: ${stats.agree}  disagree: ${stats.disagree}  nonComparable: ${stats.nonComparable}  agreement: ${rate}`);
    lines.push(`  durationMs: mean=${stats.durationMs.mean}  p95=${stats.durationMs.p95}`);
    if (stats.usage) {
      lines.push(`  usage: input=${stats.usage.inputTokens}  output=${stats.usage.outputTokens}`);
    }
    if (stats.disagreements.length > 0) {
      lines.push(`  disagreements (${stats.disagreements.length}, max ${MAX_EXAMPLES}):`);
      for (const ex of stats.disagreements) {
        lines.push(`    state=${ex.state}  heuristic=${ex.heuristic}  jev=${ex.jev}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

function usage() {
  return 'usage: node scripts/jev-eval.mjs [logPath] [--json] [--include-rotated]';
}

/**
 * Files that log rotation (OMC_JEV_LOG_MAX_MB, rotateJevLog in
 * jev-resolve.mjs and resolver.ts) renamed from logPath:
 * <name>-<YYYYMMDD-HHmmss>-<pid>.jsonl in the same directory, oldest first. The stamp is UTC and orders the stamps. Two processes
 * can rotate in the same second, and the process ID is no order for them: the archives that share a stamp come in the order of
 * their rows (orderByRowTime).
 */
export function rotatedLogPaths(logPath) {
  const dir = dirname(logPath);
  const name = basename(logPath).replace(/\.jsonl$/, '');
  const prefix = name + '-';
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => entry.startsWith(prefix) && /^\d{8}-\d{6}-\d+\.jsonl$/.test(entry.slice(prefix.length)))
    .sort();
  // The names sort by stamp, so the archives of one stamp are consecutive in `names`: each stamp keeps its first-seen order.
  const byStamp = new Map();
  for (const entry of names) {
    const stamp = entry.slice(prefix.length, prefix.length + STAMP_LENGTH);
    byStamp.set(stamp, [...(byStamp.get(stamp) ?? []), entry]);
  }
  return [...byStamp.values()].flatMap((group) => orderByRowTime(dir, group)).map((entry) => join(dir, entry));
}

/**
 * The archives of one stamp in the order of their rows: the file whose latest timed row is earlier comes first, so the file that
 * was closed first is read first. A file with no timed row counts as the earliest. Equal times keep the name order. Each file is
 * read on its own, and only its time is kept, so one file is in memory at a time. A group of one file is not read.
 */
function orderByRowTime(dir, names) {
  if (names.length < 2) return names;
  return names
    .map((entry) => ({ entry, time: latestRowTime(join(dir, entry)) }))
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
    .map(({ entry }) => entry);
}

/** The latest time of the rows of a log file whose `ts` is a readable ISO string, or -Infinity when there is none. */
function latestRowTime(file) {
  let text;
  try {
    text = readLogFile(file);
  } catch {
    return -Infinity;
  }
  let latest = -Infinity;
  for (const line of (text ?? '').split('\n')) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row === null || typeof row !== 'object' || typeof row.ts !== 'string') continue;
    const time = Date.parse(row.ts);
    if (time > latest) latest = time;
  }
  return latest;
}

/**
 * Read a log file, or null when it is gone: a hook can rotate the live log
 * between the existence check and the read.
 */
function readLogFile(file) {
  try {
    return readRegularFile(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Lines of several log files, one file in memory at a time, so the total is
 * not bound by the maximum string length. `read` collects the files read.
 */
function* linesOfFiles(files, read) {
  for (const file of files) {
    const text = readLogFile(file);
    if (text === null) continue;
    read.push(file);
    yield* text.split('\n');
  }
}

async function main(argv, env = process.env, cwd = process.cwd()) {
  let json = false;
  let includeRotated = false;
  let logPath = null;
  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg === '--include-rotated') {
      includeRotated = true;
    } else if (arg.startsWith('--')) {
      console.error(`unknown flag: ${arg}\n${usage()}`);
      return 1;
    } else if (logPath === null) {
      logPath = arg;
    } else {
      console.error(`unexpected argument: ${arg}\n${usage()}`);
      return 1;
    }
  }

  const path = logPath ?? await defaultLogPath(env, cwd);
  let report;
  if (includeRotated) {
    // A hook can rotate the live log while it is being read: the renamed file is then in
    // neither the list this pass started from nor the live file read at its end. Read again
    // from a fresh listing, oldest first, until a pass sees no new rotated file (bounded, so
    // a log that keeps rotating cannot loop forever). Each pass streams the files one at a time.
    let read;
    for (let pass = 1; ; pass += 1) {
      const rotated = rotatedLogPaths(path);
      read = [];
      report = analyzeLog(linesOfFiles([...rotated, path], read), path);
      const listed = new Set(rotated);
      if (rotatedLogPaths(path).every((file) => listed.has(file))) break;
      if (pass >= MAX_ROTATION_PASSES) {
        console.error('jev-eval: the log rotated again during the last pass; the newest rotated file is not in this report');
        break;
      }
    }

    if (read.length === 0) {
      console.log(`no shadow log at ${path} — nothing to evaluate (exit 0)`);
      return 0;
    }
    if (report.totalLines === 0) {
      console.log(`shadow log at ${path} is empty — nothing to evaluate (exit 0)`);
      return 0;
    }
    report.logFiles = read;
  } else {
    const text = existsSync(path) ? readLogFile(path) : null;
    if (text === null) {
      console.log(`no shadow log at ${path} — nothing to evaluate (exit 0)`);
      return 0;
    }
    if (!text.trim()) {
      console.log(`shadow log at ${path} is empty — nothing to evaluate (exit 0)`);
      return 0;
    }
    report = analyzeLog(text, path);
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  return 0;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exit(await main(process.argv.slice(2)));
