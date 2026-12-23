#!/usr/bin/env node
// Verdict of the session premise audit: checks the critic's answer and writes the verdict for the next session.
//
//   node scripts/session-audit-verdict.mjs --session <id> [--cwd <dir>] [--in <file>]   (the answer on stdin without --in)
//
// The answer must start with `TOKEN: <control token>` from pending.json, carry `VERDICT: <word>` with one of the
// four audit words (OKAY, ITERATE, REJECT, INSUFFICIENT_EVIDENCE) and one `SUMMARY:` line (advisor-verdict.cjs, profile
// `audit`). A valid answer is masked, cut to 2000 characters and written to <state root>/audits/<id>/verdict.md; the
// pointer <state root>/audits/latest.json {sessionId, verdictPath, verdict, publishedAt, consumed: false} lets the next start after
// /clear show it once. Exit codes: 0 written, 2 usage error, 3 invalid answer (nothing written).
// verdictHook (called by subagent-tracker.mjs on every stop) never fails the session: it writes only when the payload is the
// critic's and carries the token.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { atomicWriteFileSync, withStateFileLockSync } from './lib/atomic-write.mjs';

const require = createRequire(import.meta.url);
const verdictLib = require('./provider/lib/advisor-verdict.cjs');
const { mask } = require('./provider/lib/redact.cjs');

export const VERDICT_CHARS = 2000;

// Checks the answer against the pending bundle of the session and writes verdict.md and latest.json.
// Returns { status: 'ok', verdict, verdictPath } or { status: 'invalid', reason }.
export async function judgeAnswer({ sessionId, cwd, answer }) {
  const stateRoot = await resolveOmcStateRoot(resolve(cwd));
  const auditDir = join(stateRoot, 'audits', sessionId);
  const pendingPath = join(auditDir, 'pending.json');
  if (!existsSync(pendingPath)) return { status: 'invalid', reason: 'no-pending-bundle' };
  let pending;
  try { pending = JSON.parse(readFileSync(pendingPath, 'utf8')); } catch { return { status: 'invalid', reason: 'bad-pending-file' }; }
  const parsed = verdictLib.parse(String(answer ?? ''), { protocol: 'audit', token: pending.controlToken });
  if (parsed.state !== 'ok') return { status: 'invalid', reason: parsed.reason };
  const text = verdictLib.capAdvice(mask(String(answer)), VERDICT_CHARS).text;
  const verdictPath = join(auditDir, 'verdict.md');
  mkdirSync(auditDir, { recursive: true, mode: 0o700 });
  writeFileSync(verdictPath, `${text}\n`, { mode: 0o600 });
  const latestPath = join(stateRoot, 'audits', 'latest.json');
  const published = withStateFileLockSync(latestPath, () => {
    atomicWriteFileSync(latestPath, `${JSON.stringify({ sessionId, verdictPath, verdict: parsed.verdict, publishedAt: new Date().toISOString(), consumed: false })}\n`);
    return true;
  });
  if (!published.value || (!published.acquired && !published.callbackRan)) {
    throw new Error('session audit: could not publish latest.json');
  }
  return { status: 'ok', verdict: parsed.verdict, verdictPath };
}

function parseArgs(argv) {
  const opts = { session: null, cwd: process.cwd(), input: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      i += 1;
      return v;
    };
    switch (flag) {
      case '--session': opts.session = value(); break;
      case '--cwd': opts.cwd = value(); break;
      case '--in': opts.input = value(); break;
      default: throw new Error(`unknown argument: ${flag}`);
    }
  }
  return opts;
}

// SubagentStop payload: the critic of the audit (agent_type ends with `critic`) whose last message carries the pending token.
// subagent-tracker.mjs calls it on every stop; it never throws. Returns true when the message was a token-validated audit
// answer (so the stop verdict gate can accept the audit vocabulary).
export async function verdictHook(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (!/(^|:)critic$/.test(String(payload.agent_type ?? ''))) return false;
  if (typeof payload.session_id !== 'string' || typeof payload.last_assistant_message !== 'string') return false;
  try {
    const result = await judgeAnswer({ sessionId: payload.session_id, cwd: payload.cwd || process.cwd(), answer: payload.last_assistant_message });
    return result?.status === 'ok';
  } catch { /* an invalid or missing bundle writes nothing */ return false; }
}

async function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (error) {
    process.stderr.write(`session audit verdict: ${error.message}\n`);
    return 2;
  }
  if (!opts.session || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(opts.session)) {
    process.stderr.write('session audit verdict: give --session <id>\n');
    return 2;
  }
  const answer = opts.input ? readFileSync(resolve(opts.input), 'utf8') : readFileSync(0, 'utf8');
  const result = await judgeAnswer({ sessionId: opts.session, cwd: opts.cwd, answer });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.status === 'ok' ? 0 : 3;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
