#!/usr/bin/env node
/* global process */
/**
 * Hook entry of a coordinated session (plan C4-09). It is written into the --settings file of a session the session
 * coordinator starts: `command` is the node binary and `args` are this file and a mode. It is not run through run.cjs,
 * so it has no 60 s runner ceiling; the hook timeout comes from the settings file.
 *
 *   node coordinator-gate.mjs register       SessionStart: records session_registered
 *   node coordinator-gate.mjs stop-failure   StopFailure: records turn_failed with the error of the turn
 *
 * Without OMC_COORDINATOR_SESSION_KEY the script does nothing. It always exits 0 and writes no decision to stdout for these
 * modes, so the session is never blocked by a failing log.
 */
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { maskSecrets } from './lib/jev-mask.mjs';
import { appendCoordinatorEvent } from './lib/coordinator-events.mjs';

const MODES = new Set(['register', 'stop-failure']);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseInput(text) {
  if (!text.trim()) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

const text = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value));

export async function runGate(mode, input, key) {
  if (!MODES.has(mode) || !input || !key) return;
  const sessionId = input.session_id ?? input.sessionId ?? key;
  if (mode === 'register') {
    appendCoordinatorEvent(key, { type: 'session_registered', session_id: sessionId, cwd: text(input.cwd) });
    return;
  }
  // stop-failure: the host's error code of the turn, and its details when given (both masked, bounded).
  appendCoordinatorEvent(key, {
    type: 'turn_failed',
    session_id: sessionId,
    error: maskSecrets(text(input.error)).slice(0, 500),
    detail: maskSecrets(text(input.error_details)).slice(0, 2000),
  });
}

async function main() {
  const input = parseInput(await readStdin());
  await runGate(process.argv[2], input, process.env.OMC_COORDINATOR_SESSION_KEY?.trim());
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code), () => process.exit(0));
}
