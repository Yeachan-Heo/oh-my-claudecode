#!/usr/bin/env node
/**
 * Manager report command. Prints one JSON document on stdout.
 *
 *   node report.mjs status --root <dir> [--root <dir>]... [--since <date|wall|instant>] [--tz <zone>] [--now <wall|instant>]
 *   node report.mjs periodic --root <dir>... --cadence <1d|12h|1w> [--tz <zone>] [--state-dir <dir>] [--now <wall|instant>] [--commit]
 *
 * `status` reports the window from the local midnight before `now` (or from --since) to `now`.
 * `periodic` reports the newest full cadence window after the stored lastEnd and lists the missed ones.
 * Without a stored lastEnd it only records `now` as the start, so the first report covers the first full cadence.
 * With --commit the reported window's end is stored as lastEnd; a window already reported is not reported again.
 *
 * Exit codes: 1 bad input, 3 inventory_unavailable (the plan inventory is not installed; no state is written).
 * Periodic state lives in <state-dir>/report-state.json (default: state/manager under the OMC state root of the working directory).
 * It stores lastEnd with the zone, cadence and sorted roots it was written with; a run with another zone, cadence or set of roots is refused. A run that falls back to the home
 * directory prints a warning on stderr. The default moved from the working directory to the OMC state root; SKILL.md says so.
 *
 * Periodic report rules adapted from loopx (Apache-2.0): loopx/capabilities/manager_context/templates/REPORTING.md.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readPortfolio } from './portfolio.mjs';
import { defaultWindow, nextWindow, sinceWall, toWall } from './window.mjs';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

const STATE_FILE = 'report-state.json';
const VALUE_FLAGS = new Set(['--root', '--since', '--tz', '--now', '--cadence', '--state-dir']);

class UsageError extends Error {}

function parseArgs(argv) {
  const [mode, ...tokens] = argv;
  if (mode !== 'status' && mode !== 'periodic') throw new UsageError('Mode must be status or periodic.');
  const options = { mode, roots: [], commit: false };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--commit') {
      options.commit = true;
      continue;
    }
    if (!VALUE_FLAGS.has(token) || index + 1 >= tokens.length) throw new UsageError(`Unknown or incomplete option: ${token}`);
    index += 1;
    const value = tokens[index];
    if (token === '--root') options.roots.push(value);
    else if (token === '--state-dir') options.stateDir = value;
    else options[token.slice(2)] = value;
  }
  if (options.roots.length === 0) throw new UsageError('At least one --root is required.');
  return options;
}

async function readState(stateDir) {
  let text;
  try {
    text = await readFile(join(stateDir, STATE_FILE), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  let state;
  try {
    state = JSON.parse(text);
  } catch {
    throw new UsageError(`${STATE_FILE} is not valid JSON; move it aside or repair it before the next run.`);
  }
  if (typeof state?.lastEnd !== 'string') throw new UsageError(`${STATE_FILE} has no lastEnd.`);
  return state;
}

async function writeLastEnd(stateDir, lastEnd, { tz, cadence, roots }) {
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, STATE_FILE);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ lastEnd, tz, cadence, roots }, null, 2)}\n`);
  await rename(temp, path);
}

// The default periodic state is the OMC state root of the working directory. Outside git and workspaces that root is the
// shared home directory, which is warned about.
async function defaultStateDir() {
  const cwd = process.cwd();
  const omcRoot = await resolveOmcStateRoot(cwd);
  const stateDir = join(omcRoot, 'state', 'manager');
  if (omcRoot === join(homedir(), '.omc')) {
    process.stderr.write(`manager: warning: ${cwd} is not in a git repository or a workspace, so its periodic state is shared by every such directory at ${stateDir}. Pass --state-dir to keep it apart.\n`);
  }
  return stateDir;
}

async function runStatus(options, tz, now) {
  const window = options.since === undefined
    ? defaultWindow(now, tz)
    : { start: sinceWall(options.since, tz), end: toWall(now, tz), tz };
  return { mode: 'status', portfolio: await readPortfolio({ roots: options.roots, window }) };
}

async function runPeriodic(options, tz, now) {
  if (options.cadence === undefined) throw new UsageError('periodic needs --cadence.');
  const stateDir = options.stateDir ?? (await defaultStateDir());
  const nowWall = toWall(now, tz);
  const state = await readState(stateDir);
  const lastEnd = state?.lastEnd ?? null;
  if (state?.tz !== undefined && state.tz !== tz) {
    throw new UsageError(`${STATE_FILE} was written for zone ${state.tz}; run with --tz ${state.tz}, or move the file.`);
  }
  const roots = [...new Set(options.roots.map((root) => resolve(root)))].sort();
  if (state !== null && (state.cadence !== options.cadence || JSON.stringify(state.roots) !== JSON.stringify(roots))) {
    throw new UsageError(`${STATE_FILE} was written for another cadence or set of roots; pass a --state-dir of its own.`);
  }
  if (lastEnd === null) {
    if (options.commit) await writeLastEnd(stateDir, nowWall, { tz, cadence: options.cadence, roots });
    return { mode: 'periodic', initialized: true, lastEnd: nowWall, window: null, missedWindows: [], missedCount: 0, coverageGaps: [] };
  }
  const next = nextWindow({ lastEnd, cadence: options.cadence, now: nowWall });
  const coverageGaps = next.missedCount > 0
    ? [{ reason: 'missed_cadence', missed: next.missedCount }]
    : [];
  if (next.window === null) {
    return { mode: 'periodic', initialized: false, lastEnd, window: null, missedWindows: [], missedCount: 0, coverageGaps };
  }
  const portfolio = await readPortfolio({ roots: options.roots, window: { ...next.window, tz } });
  if (options.commit) await writeLastEnd(stateDir, next.window.end, { tz, cadence: options.cadence, roots });
  return {
    mode: 'periodic',
    initialized: false,
    lastEnd: next.window.end,
    window: next.window,
    missedWindows: next.missedWindows,
    missedCount: next.missedCount,
    coverageGaps: [...portfolio.coverageGaps, ...coverageGaps],
    portfolio,
  };
}

async function main(argv) {
  const options = parseArgs(argv);
  const tz = options.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = options.now ?? new Date().toISOString();
  const result = options.mode === 'status'
    ? await runStatus(options, tz, now)
    : await runPeriodic(options, tz, now);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`manager: ${error.code ?? 'error'}: ${error.message}\n`);
  if (error instanceof UsageError) process.exitCode = 1;
  else process.exitCode = error.code === 'inventory_unavailable' ? 3 : 1;
});
