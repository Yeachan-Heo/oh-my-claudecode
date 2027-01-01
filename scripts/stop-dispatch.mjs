#!/usr/bin/env node

/**
 * OMC Stop dispatcher.
 *
 * With OMC_STOP_PRIMARY=1 it runs the Stop hooks of PRIMARY_ORDER side by side, each through run.cjs with
 * OMC_STOP_DISPATCH_CHILD=1, and prints one answer (see lib/stop-primary.mjs). Every hook gets the time limit of its
 * Stop entry in hooks.json; a hook that runs past it is stopped and counts as no answer. Each decision is appended to
 * <session state>/stop-primary.jsonl. Without the switch it prints continue and does nothing else.
 *
 * Fail-open: the dispatcher always prints one JSON object and exits 0.
 */

import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import {
  ONE_TIME_SOURCES,
  PRIMARY_ORDER,
  STOP_DISPATCH_CHILD_ENV,
  combineStopOutputs,
  isStopPrimaryEnabled,
} from './lib/stop-primary.mjs';
import { isCodeSimplifierEnabled, readGlobalOmcConfig } from './lib/global-omc-config.mjs';

const ownDir = dirname(fileURLToPath(import.meta.url));
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const KILL_GRACE_MS = 1000;
// run.cjs stops a hook that runs past its own limit: it prints this on stderr, prints no output and exits 0.
const RUN_CJS_TIMEOUT_RE = /timed out after \d+ms/;
// A hook that blocks the host exits with code 2 and prints the reason on stderr (budget-guard does so); stdout stays empty.
const BLOCK_EXIT_CODE = 2;
const STDERR_SCAN_BYTES = 4096;

/** The time limit of each Stop hook in milliseconds: the timeout of its entry in hooks.json. */
function stopLimitsMs(pluginRoot) {
  const limits = new Map();
  let hooksJson;
  try {
    hooksJson = JSON.parse(readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf-8'));
  } catch {
    return limits;
  }
  for (const group of hooksJson.hooks?.Stop ?? []) {
    for (const hook of group.hooks ?? []) {
      const script = Array.isArray(hook.args) ? hook.args.at(-1) : undefined;
      if (typeof script !== 'string' || typeof hook.timeout !== 'number') continue;
      limits.set(basename(script, '.mjs'), hook.timeout * 1000);
    }
  }
  return limits;
}

/** A hook answers with one JSON object on stdout; empty output is continue, `continue: false` is stop, anything else is an error. */
function parseHookOutput(text) {
  const trimmed = text.trim();
  if (trimmed === '') return { status: 'continue', output: null };
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { status: 'error', output: null };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { status: 'error', output: null };
  let status = 'continue';
  if (value.continue === false) status = 'stop';
  else if (value.decision === 'block') status = 'block';
  return { status, output: value };
}

/** Signals run.cjs, which runs the hook in its own process group and reaps it on SIGTERM. */
function signalChild(child, detached, signal) {
  try {
    if (detached) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process is already gone.
    }
  }
}

function runSource(source, limitMs, pluginRoot, input) {
  return new Promise((settle) => {
    const detached = process.platform !== 'win32';
    const chunks = [];
    const errChunks = [];
    let errBytes = 0;
    let child;
    let finished = false;
    let timedOut = false;
    let limitTimer;
    let graceTimer;

    const finish = (status, output = null) => {
      if (finished) return;
      finished = true;
      clearTimeout(limitTimer);
      clearTimeout(graceTimer);
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      settle({ source, status, output });
    };

    try {
      child = spawn(process.execPath, [join(ownDir, 'run.cjs'), join(pluginRoot, 'scripts', `${source}.mjs`)], {
        env: { ...process.env, [STOP_DISPATCH_CHILD_ENV]: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached,
        windowsHide: true,
      });
    } catch {
      finish('error');
      return;
    }

    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => {
      if (errBytes >= STDERR_SCAN_BYTES) return;
      errChunks.push(chunk);
      errBytes += chunk.length;
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', () => finish('error'));
    child.on('exit', () => {
      if (timedOut) finish('timeout');
    });
    child.on('close', (code) => {
      if (timedOut) return;
      const stderr = Buffer.concat(errChunks).toString('utf-8');
      if (RUN_CJS_TIMEOUT_RE.test(stderr)) {
        finish('timeout');
        return;
      }
      const stdout = Buffer.concat(chunks).toString('utf-8');
      if (code === BLOCK_EXIT_CODE && stdout.trim() === '') {
        const reason = stderr.trim() || `${source} blocked the stop with exit code ${BLOCK_EXIT_CODE}.`;
        finish('block', { decision: 'block', reason });
        return;
      }
      const parsed = parseHookOutput(stdout);
      finish(parsed.status, parsed.output);
    });

    limitTimer = setTimeout(() => {
      timedOut = true;
      signalChild(child, detached, 'SIGTERM');
      graceTimer = setTimeout(() => {
        signalChild(child, detached, 'SIGKILL');
        finish('timeout');
      }, KILL_GRACE_MS);
    }, limitMs);
  });
}

async function recordDecision(data, results, output) {
  const sessionId = data.session_id || data.sessionId;
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return;
  try {
    const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
    const dir = join(await resolveOmcStateRoot(cwd), 'state', 'sessions', sessionId);
    // The outcome follows the same order as combineStopOutputs: a stop wins over a block.
    const blocking = results.filter((result) => result.status === 'block').map((result) => result.source);
    // A one-time source held back did not run, but combineStopOutputs names it as deferred in the reason; the log does the same.
    const held = results.filter((result) => result.status === 'held').map((result) => result.source);
    const row = {
      at: new Date().toISOString(),
      outcome: output.continue === false ? 'stop' : output.decision === 'block' ? 'block' : 'continue',
      sources: Object.fromEntries(results.map((result) => [result.source, result.status])),
    };
    if (row.outcome === 'block' && blocking.length > 0) {
      row.winner = blocking[0];
      row.deferred = [...blocking.slice(1), ...held];
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, 'stop-primary.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch {
    // The log is diagnostic: a failed write never changes the answer.
  }
}

async function main() {
  if (!isStopPrimaryEnabled()) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }
  const input = await readStdin();
  let data = {};
  try {
    data = JSON.parse(input);
  } catch {
    data = {};
  }

  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || resolve(ownDir, '..');
  const limits = stopLimitsMs(pluginRoot);
  const start = (source) => {
    const limitMs = limits.get(source);
    if (limitMs === undefined) return { source, status: 'missing', output: null };
    return runSource(source, limitMs, pluginRoot, input);
  };
  // code-simplifier takes part only with its switch on: with it off it is neither started nor named as deferred.
  const simplifierOn = isCodeSimplifierEnabled(readGlobalOmcConfig());
  const sources = PRIMARY_ORDER.filter((source) => source !== 'code-simplifier' || simplifierOn);
  const shared = await Promise.all(sources.filter((source) => !ONE_TIME_SOURCES.includes(source)).map(start));
  // A one-time source runs only when no other source blocks or stops; held back, it is listed as deferred.
  const held = shared.some((result) => result.status === 'block' || result.status === 'stop');
  const oneTime = await Promise.all(sources.filter((source) => ONE_TIME_SOURCES.includes(source)).map((source) =>
    (held ? { source, status: 'held', output: null } : start(source))));
  const results = sources.map((source) => [...shared, ...oneTime].find((result) => result.source === source));

  const output = combineStopOutputs(results);
  await recordDecision(data, results, output);
  console.log(JSON.stringify(output));
  // The team question is recorded only after the answer is printed, so it is shown again at the next Stop if this record is lost.
  const question = results.find((result) => result.output?.teamQuestion)?.output.teamQuestion;
  if (question && output.decision === 'block' && output.continue !== false) {
    try {
      const { recordTeamQuestion } = await import('./lib/stalled-waiters.mjs');
      recordTeamQuestion(question.path, question.messageIds);
    } catch {
      // The question is already shown; a failed import or write never changes the answer, and must not print a second object.
    }
  }
}

main().catch(() => {
  console.log(JSON.stringify({ continue: true }));
});
