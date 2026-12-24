#!/usr/bin/env node
/* global process, console */
// Owner probe for the request router (profile router.*, lib/router.cjs). It needs a logged-in Claude Code session, so it is
// not run by the tests. Steps: 1) write a router module whose route() answers the other of two model ids of one provider on
// every call (keep the prior state in `state`); 2) set router.enabled and router.virtualModels to a virtual id, and give
// Claude Code that virtual id as its model (the --model flag or ANTHROPIC_MODEL); 3) start the gateway with --profile;
// 4) run a Claude Code session of 5 turns that uses tools; 5) run this script with --state-dir <gateway state dir> --session <session id>.
// The script reads the route journal and the gateway log and reports whether the session went through with no error row,
// with the model changing every turn, and with no answer above 399 from the provider. Exit 0 when all three hold, 1 otherwise.
//
//   node scripts/provider/probe-route.mjs --state-dir DIR --session ID

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hardenWindowsExeSearch } from '../lib/windows-search.mjs';

hardenWindowsExeSearch();

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : args[at + 1] ?? null;
};

const stateDir = flag('--state-dir');
const session = flag('--session');
if (!stateDir || !session) {
  console.error('usage: probe-route.mjs --state-dir DIR --session ID');
  process.exit(2);
}

const journalFile = join(stateDir, 'route', 'journal.jsonl');
const logFile = join(stateDir, 'proxy.log');
const rows = existsSync(journalFile)
  ? readFileSync(journalFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : [];
const mine = rows.filter((row) => row.session === session);
const routed = mine.filter((row) => row.outcome === 'routed');
const errors = mine.filter((row) => row.outcome === 'error');
const models = routed.map((row) => row.model);
const alternates = models.length >= 5 && models.every((model, i) => i === 0 || model !== models[i - 1]);
const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
const badAnswers = log.split('\n').filter((line) => /held status=(4\d\d|5\d\d)\b/.test(line) || /status=(4\d\d|5\d\d)\b/.test(line));

console.log(JSON.stringify({ session, routed: routed.length, errors: errors.length, models, badAnswers: badAnswers.length }));
const ok = alternates && errors.length === 0 && badAnswers.length === 0;
console.log(ok ? 'probe: ok' : 'probe: failed (see the counts above)');
process.exit(ok ? 0 : 1);
