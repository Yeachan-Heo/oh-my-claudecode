#!/usr/bin/env node

/**
 * SessionStart advisory: runs reconciler (P2 Part A).
 *
 * Reads the run ledger tail and surfaces ended unattended runs whose
 * closeout was never written — the advisory reconciliation that makes the
 * run ledger actionable. Doctrine: advisory only; it never mutates state
 * and never re-runs anything.
 *
 * session-start.mjs calls runsReconciliationContext in-process; the CLI entry
 * below runs the same check as a standalone hook for direct invocation.
 */

import { realpathSync } from 'fs';
import { open } from 'node:fs/promises';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';

const LOOKBACK_MS = 7 * 24 * 3600_000;

// Keep storage waits off the hook's event loop and bound decoding even for a huge ledger.
const MAX_TAIL_BYTES = 512 * 1024;

async function readLedgerTail(stateRoot, maxLines = 200) {
  const path = join(stateRoot, 'state', 'runs', 'ledger.jsonl');
  let file, raw;
  try {
    file = await open(path, 'r');
    const { size } = await file.stat();
    const start = Math.max(0, size - MAX_TAIL_BYTES - 1);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    if (bytesRead !== buffer.length) return [];
    // The extra byte lets us keep a complete first line but discard a partial one.
    const offset = size > MAX_TAIL_BYTES ? buffer.indexOf(10) + 1 : 0;
    if (size > MAX_TAIL_BYTES && !offset) return [];
    raw = buffer.toString('utf8', offset);
  } catch {
    return [];
  } finally {
    await file?.close().catch(() => {});
  }
  const lines = raw.split('\n').filter((line) => line.trim().length > 0).slice(-maxLines);
  const entries = [];
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry && entry.run && entry.event) entries.push(entry);
    } catch {
      // skip malformed lines
    }
  }
  return entries;
}

function reconcile(entries) {
  const now = Date.now();
  const lastEnd = new Map();
  const started = new Map();
  for (const entry of entries) {
    const key = `${entry.run}:${entry.sessionId ?? 'legacy'}`;
    if (entry.event === 'start') started.set(key, entry);
    if (entry.event === 'end') lastEnd.set(key, entry);
  }
  const findings = [];
  for (const [, entry] of lastEnd) {
    if (entry.closeoutWritten !== false) continue;
    const ts = Date.parse(entry.ts);
    if (!Number.isFinite(ts) || now - ts > LOOKBACK_MS) continue;
    findings.push(entry);
  }
  findings.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  return findings;
}

// Advisory text for the unreconciled runs under stateRoot, or null when there are none.
// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the ledger fields are cleaned before they are injected.
// The module is loaded only when the switch is on; with the switch off the fields are injected unchanged.
export async function runsReconciliationContext({ stateRoot }) {
  const findings = reconcile(await readLedgerTail(stateRoot));
  if (findings.length === 0) return null;

  // Ledger fields are data. With the switch on the run and the session id are identifiers: each is written exactly (escaped,
  // not cleaned; a written form over 200 characters is replaced by a notice), and the time is cleaned to one line.
  const sanitize = await loadContextText();
  const field = (value) => (sanitize ? sanitize.cleanHostText(value, 200) : value);
  const identifier = (value) => (sanitize ? sanitize.escapeIdentifier(value, 200) : value);
  const lines = [
    `[RUN RECONCILIATION] ${findings.length} unattended run(s) ended without a notepad closeout — the run's friction was not captured:`,
    ...findings.map((entry) => `- ${identifier(entry.run)}${entry.sessionId ? ` (session ${identifier(entry.sessionId)})` : ''}: ended ${field(entry.ts)} without a notepad closeout`),
    'Nothing was changed automatically. If a lesson was learned in those runs, record it now (the notepad is the refit surface); otherwise acknowledge and move on.',
  ];

  // The number of findings is not bounded, so with the switch on the whole message is also bounded where it is emitted.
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

  const cwd = typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();

  let stateRoot;
  try {
    stateRoot = await resolveOmcStateRoot(cwd);
  } catch {
    stateRoot = null;
  }
  const context = stateRoot ? await runsReconciliationContext({ stateRoot }) : null;
  if (!context) {
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    return;
  }
  console.log(JSON.stringify({
    continue: true,
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
  }));
}

if (isCliEntry()) await main();
