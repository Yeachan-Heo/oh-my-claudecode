/**
 * Herdr status bridge: reports OMC lifecycle to the Herdr pane that hosts the
 * session, so the Herdr sidebar shows working, blocked or idle as OMC knows it.
 *
 * Ported from oh-my-codex (MIT, src/adapt/herdr: semantic.ts for the event
 * mapping, seq-store.ts for the durable sequence, transport.ts for the
 * trust-pinned CLI and the NDJSON socket). Inside a Herdr pane only, and only
 * with OMC_HERDR_BRIDGE=1; anywhere else every entry point returns at once.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { withStateFileLockSync } from './state-lock.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';

export const HERDR_BRIDGE_SOURCE = 'omc:runtime';
export const HERDR_BRIDGE_AGENT = 'claude';

const CLI_TIMEOUT_MS = 5000;
// Hooks wait for the bridge at most this long; the report may still finish after the hook moves on.
const HOOK_BUDGET_MS = 250;
const PANE_ID_PATTERN = /^w[0-9a-z]+:p[0-9a-z]+$/i;
const BLOCKING_NOTIFICATIONS = new Set([
  'permission_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

/** Gate: OMC_HERDR_BRIDGE=1, inside a Herdr pane, with a well-formed pane id. */
export function herdrBridgeEnabled(env = process.env) {
  return env.OMC_HERDR_BRIDGE === '1'
    && env.HERDR_ENV === '1'
    && PANE_ID_PATTERN.test(env.HERDR_PANE_ID ?? '');
}

/** Herdr semantic state for one OMC hook event. Unmapped events are `unknown`. */
export function mapLifecycleState(event, input = {}) {
  switch (event) {
    case 'SessionStart':
    case 'UserPromptSubmit':
    case 'PostToolUse':
      return { state: 'working' };
    case 'PermissionRequest':
      return { state: 'blocked' };
    case 'Notification':
      if (BLOCKING_NOTIFICATIONS.has(input.notification_type)) return { state: 'blocked' };
      if (input.notification_type === 'idle_prompt') return { state: 'idle' };
      return { state: 'unknown' };
    case 'Stop':
      return { state: input.blocking === true ? 'working' : 'idle' };
    case 'SessionEnd':
      return { state: 'idle' };
    default:
      return { state: 'unknown' };
  }
}

/** Trust-pin the Herdr binary: only an absolute path to an existing regular file. Never a PATH lookup. */
export function resolveTrustedHerdrBin(binPath) {
  const candidate = typeof binPath === 'string' ? binPath.trim() : '';
  if (candidate.length === 0 || !isAbsolute(candidate)) return null;
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function seqPath(stateRoot, source) {
  const stem = source.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'unknown-source';
  return join(stateRoot, 'adapters', 'herdr', 'seq', `${stem}.json`);
}

function readSeq(path) {
  try {
    const seq = JSON.parse(readFileSync(path, 'utf8')).seq;
    return Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
  } catch {
    return 0;
  }
}

/**
 * Next sequence number for a source, strictly increasing across concurrent hook
 * processes and restarts: read, increment and persist under the state-file lock.
 * Herdr ignores a report whose seq is not above the last accepted one, so an
 * in-memory counter would reset on every short-lived hook process.
 */
export function nextSeq(stateRoot, source = HERDR_BRIDGE_SOURCE) {
  const path = seqPath(stateRoot, source);
  mkdirSync(dirname(path), { recursive: true });
  const locked = withStateFileLockSync(path, () => {
    const next = readSeq(path) + 1;
    atomicWriteFileSync(path, `${JSON.stringify({ seq: next, updated_at: new Date().toISOString() })}\n`);
    return next;
  });
  if (locked.value !== undefined) return locked.value;
  // Lock contention: never drop the report and never go below the persisted value.
  return Math.max(readSeq(path) + 1, Date.now());
}

function reportArgs({ paneId, state, seq }) {
  return [
    'pane', 'report-agent', paneId,
    '--source', HERDR_BRIDGE_SOURCE,
    '--agent', HERDR_BRIDGE_AGENT,
    '--state', state,
    '--seq', String(seq),
  ];
}

function runCli(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (error) => {
        resolve(error
          ? { ok: false, detail: 'herdr report-agent failed', error: error.message }
          : { ok: true, detail: 'herdr report-agent ok' });
      });
    } catch (error) {
      resolve({ ok: false, detail: 'herdr report-agent failed', error: error instanceof Error ? error.message : String(error) });
    }
  });
}

function skipped(reason) {
  return { attempted: false, ok: false, skipped: true, reason };
}

/**
 * Report one OMC lifecycle event for the pane in `env`. Never throws: a failing
 * Herdr call is returned as `ok: false`.
 *
 * @param {string} event Claude Code hook event name
 * @param {object} input hook payload (cwd, notification_type, blocking, ...)
 * @param {NodeJS.ProcessEnv} env environment carrying HERDR_* and OMC_HERDR_BRIDGE
 * @param {{stateRoot?: string, timeoutMs?: number}} [options] state root override (default: resolved from
 *   input.cwd) and the per-call time limit
 */
export async function reportHerdrLifecycle(event, input = {}, env = process.env, options = {}) {
  if (!herdrBridgeEnabled(env)) return skipped('herdr-not-detected');
  const bin = resolveTrustedHerdrBin(env.HERDR_BIN_PATH);
  if (!bin) return skipped('no trust-pinned herdr binary (HERDR_BIN_PATH must be an absolute existing file)');
  try {
    const payload = input && typeof input === 'object' ? input : {};
    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    const stateRoot = options.stateRoot ?? await resolveOmcStateRoot(cwd);
    const { state } = mapLifecycleState(event, payload);
    const seq = nextSeq(stateRoot);
    const transport = await runCli(bin, reportArgs({ paneId: env.HERDR_PANE_ID, state, seq }), options.timeoutMs ?? CLI_TIMEOUT_MS);
    return { attempted: true, ok: transport.ok, skipped: false, reason: transport.detail, state, seq };
  } catch (error) {
    return { attempted: true, ok: false, skipped: false, reason: `report threw: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Hook entry point: reports within the hook budget (250 ms by default). When the
 * budget runs out the hook continues; the report is given the same time limit, so
 * it does not hold the hook process open either.
 */
export async function reportHerdrHook(event, input, options = {}) {
  if (!herdrBridgeEnabled(process.env)) return null;
  const budgetMs = options.budgetMs ?? HOOK_BUDGET_MS;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
  });
  try {
    return await Promise.race([
      reportHerdrLifecycle(event, input, process.env, { ...options, timeoutMs: budgetMs }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
