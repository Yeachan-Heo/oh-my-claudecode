#!/usr/bin/env node

/**
 * SessionStart advisory: stale-run reporter (the unattended-run watchdog).
 *
 * Scans the resolved .omc state root for persistent unattended-mode state
 * files (ralph, autopilot, team, ultragoal) left `active: true` with a
 * stale mtime — the signature of a run whose process died mid-flight —
 * and surfaces them as advisory SessionStart context.
 *
 * session-start.mjs calls staleRunContext in-process; the CLI entry below
 * runs the same check as a standalone hook for direct invocation.
 *
 * Doctrine: this hook OBSERVES and REPORTS only. It never mutates state,
 * never resumes a run, and never infers approval. Threshold and coverage
 * are documented in docs/HOOKS.md.
 */

import { realpathSync } from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { join } from 'path';
import { spawn } from 'child_process';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { findStaleRuns } from './lib/run-reaper.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';

// The time the resume check may take. It runs in its own process, which is killed at this budget: a synchronous scan cannot be
// interrupted from this process, and the advisory's own step budget is shorter than a slow scan. Past the budget, or on any failure,
// no session is named as resumable and the advisory keeps its text.
const RESUMABLE_BUDGET_MS = 600;
// The argument that makes this file run the resume check instead of the hook.
const RESUME_CHECK_ARG = '--resume-check';

// Session ids that `omc recover list` shows as resumable: the scanned interrupted sessions, without the ones the operator dismissed
// and without a degraded history (`omc recover resume` refuses those). Read only with OMC_RECOVER=1, and only when a stale entry names
// a session. The scan judges only those sessions.
async function resumableSessionIds(sessionIds) {
  if (sessionIds.length === 0) return new Set();
  let task;
  try {
    const { recoverEnabled, readMachineId, globalStateRoot } = await import('./lib/session-recover.mjs');
    if (!recoverEnabled()) return new Set();
    // `omc recover list` refuses without a machine id; so does this advisory.
    readMachineId();
    const bootOverride = Number(process.env.OMC_RECOVER_BOOT_TIME);
    task = {
      sessionIds,
      globalRoot: globalStateRoot(),
      bootTime: Number.isFinite(bootOverride) && bootOverride > 0 ? bootOverride : undefined,
      windowsLookup: process.platform === 'win32',
    };
  } catch {
    return new Set();
  }
  return new Set((await scanWithinBudget(task, RESUMABLE_BUDGET_MS)) ?? []);
}

// Runs one resume check in a child process and gives its answer, or null when it fails or does not answer within the budget.
function scanWithinBudget(task, budgetMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), RESUME_CHECK_ARG], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(null);
    }, budgetMs);
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve(null);
      try {
        resolve(JSON.parse(output));
      } catch {
        resolve(null);
      }
    });
    child.stdin.end(JSON.stringify(task));
  });
}

// The resume check, run in its own process: the scan of the named sessions, and the offers that dismiss them. It reads only the built
// product, whose offers module loads without zod.
async function runResumeCheck() {
  const task = JSON.parse(await readStdin(RESUMABLE_BUDGET_MS));
  process.stdout.write(JSON.stringify(await resumableSessionIdsOf(task)));
}

async function resumableSessionIdsOf({ sessionIds, globalRoot, bootTime, windowsLookup }) {
  // Built modules are loaded by file URL from the plugin root; join keeps each path visible to the shipping check.
  const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
  const { scanSessions } = await import(pathToFileURL(join(pluginRoot, 'dist', 'features', 'session-recovery', 'scan.js')).href);
  const { readOffers, isDismissed } = await import(pathToFileURL(join(pluginRoot, 'dist', 'features', 'session-recovery', 'offers-read.js')).href);
  const scan = scanSessions({
    globalRoot,
    sessionIds,
    ...(bootTime === undefined ? {} : { bootTime }),
    ...(windowsLookup ? { processInfo: windowsProcessLookup } : {}),
  });
  const offers = readOffers(globalRoot);
  return scan.candidates
    .filter((candidate) => candidate.kind !== 'degraded_history'
      && !isDismissed(offers, { sessionId: candidate.sessionId, interruption: candidate.interruption }))
    .map((candidate) => candidate.sessionId);
}

// Windows: the process table is not read here, since that starts PowerShell. A pid that does not exist is gone; a pid that exists has
// no start time this reader can read, so its record stays unknown and the session is not named.
function windowsProcessLookup(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return null;
    throw error;
  }
  throw new Error('the start time of a live process is not read without PowerShell');
}

// Advisory text for the stale runs under stateRoot, or null when there are none.
// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the state-file fields are cleaned before they are injected.
// The module is loaded only when the switch is on; with the switch off the fields are injected unchanged.
export async function staleRunContext({ stateRoot, sessionId }) {
  const stale = await findStaleRuns({ stateRoot, excludeSessionId: sessionId });
  if (stale.length === 0) return null;

  const crashed = stale.filter((entry) => !entry.awaitingConfirmation);
  const waiting = stale.filter((entry) => entry.awaitingConfirmation);
  const resumable = await resumableSessionIds(
    stale.map((entry) => entry.sessionId).filter((id) => typeof id === 'string'),
  );

  // State-file fields are data. With the switch on the mode, the session id and the path are identifiers: each is written
  // exactly (escaped, not cleaned; a written form over 200 characters, the path over 500, is replaced by a notice), and the
  // other fields are cleaned to one line.
  const sanitize = await loadContextText();
  const field = (value, max) => (sanitize ? sanitize.cleanHostText(value, max) : value);
  const identifier = (value, max) => (sanitize ? sanitize.escapeIdentifier(value, max) : value);
  // An entry whose session `omc recover list` shows gets the command that resumes it, on the line under the entry.
  const resumeLines = (entry) =>
    entry.sessionId && resumable.has(entry.sessionId)
      ? [`  resume it with: omc recover resume ${identifier(entry.sessionId, 200)}`]
      : [];
  const lines = [];
  if (crashed.length > 0) {
    lines.push(
      `[STALE RUN] ${crashed.length} unattended-run state file(s) look stale — likely a run whose process died mid-flight:`,
      ...crashed.flatMap((entry) => [
        `- ${identifier(entry.mode, 200)}${entry.sessionId ? ` (session ${identifier(entry.sessionId, 200)})` : ''}: active for ~${field(entry.ageHours, 200)}h — ${identifier(entry.path, 500)}`,
        ...resumeLines(entry),
      ]),
      'Nothing was changed automatically. To reclaim: run /oh-my-claudecode:cancel to clean up the state, or re-enter the mode to resume from its artifacts. Re-kicking is a human decision.',
    );
  }
  if (waiting.length > 0) {
    lines.push(
      `[AWAITING CONFIRMATION] ${waiting.length} unattended-run state file(s) are waiting for your confirmation and show no recent activity:`,
      ...waiting.flatMap((entry) => {
        const since = entry.awaitingConfirmationSetAt
          ? ` since ${field(entry.awaitingConfirmationSetAt, 200)}`
          : '';
        return [
          `- ${identifier(entry.mode, 200)}${entry.sessionId ? ` (session ${identifier(entry.sessionId, 200)})` : ''}: waiting for your confirmation${since}, no activity for ~${field(entry.ageHours, 200)}h — ${identifier(entry.path, 500)}`,
          ...resumeLines(entry),
        ];
      }),
      'Nothing was changed automatically. A parked prompt is not proof the run is still alive; answer it in its session, or run /oh-my-claudecode:cancel if it is gone. Re-kicking is a human decision.',
    );
  }

  // The number of runs is not bounded, so with the switch on the whole message is also bounded where it is emitted.
  const output = {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: lines.join('\n'),
    },
  };
  const cleaned = sanitize ? sanitize.cleanHookOutput(output) : output;
  return cleaned.hookSpecificOutput.additionalContext;
}

function isCliEntry() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

async function main() {
  const raw = await readStdin(3000);
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = null;
  }

  const directory =
    typeof payload?.cwd === 'string' && payload.cwd
      ? payload.cwd
      : process.cwd();
  const sessionId =
    typeof payload?.session_id === 'string' ? payload.session_id : undefined;

  let stateRoot;
  try {
    stateRoot = await resolveOmcStateRoot(directory);
  } catch {
    stateRoot = null;
  }
  const context = stateRoot ? await staleRunContext({ stateRoot, sessionId }) : null;
  if (!context) {
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    return;
  }
  console.log(JSON.stringify({
    continue: true,
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
  }));
}

if (process.argv[2] === RESUME_CHECK_ARG) {
  await runResumeCheck();
} else if (isCliEntry()) {
  await main();
}
