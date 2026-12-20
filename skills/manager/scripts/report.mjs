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
 *
 * Periodic report rules adapted from loopx (Apache-2.0): loopx/capabilities/manager_context/templates/REPORTING.md.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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

async function readLastEnd(stateDir) {
  let text;
  try {
    text = await readFile(join(stateDir, STATE_FILE), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const { lastEnd } = JSON.parse(text);
  if (typeof lastEnd !== 'string') throw new UsageError(`${STATE_FILE} has no lastEnd.`);
  return lastEnd;
}

async function writeLastEnd(stateDir, lastEnd) {
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, STATE_FILE);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ lastEnd }, null, 2)}\n`);
  await rename(temp, path);
}

async function runStatus(options, tz, now) {
  const window = options.since === undefined
    ? defaultWindow(now, tz)
    : { start: sinceWall(options.since, tz), end: toWall(now, tz), tz };
  return { mode: 'status', portfolio: await readPortfolio({ roots: options.roots, window }) };
}

async function runPeriodic(options, tz, now) {
  if (options.cadence === undefined) throw new UsageError('periodic needs --cadence.');
  const stateDir = options.stateDir ?? join(await resolveOmcStateRoot(process.cwd()), 'state', 'manager');
  const nowWall = toWall(now, tz);
  const lastEnd = await readLastEnd(stateDir);
  if (lastEnd === null) {
    if (options.commit) await writeLastEnd(stateDir, nowWall);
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
  if (options.commit) await writeLastEnd(stateDir, next.window.end);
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
