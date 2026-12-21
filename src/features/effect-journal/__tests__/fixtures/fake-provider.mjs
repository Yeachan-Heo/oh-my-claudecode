/* global process */
// Test double for the provider command of the effect journal. It reads one JSON request from stdin and answers describe,
// accept or query. argv[2] is the directory that holds the optional `mode` file, the call log and the committed effects.
// Modes: accept (default), unqualified (describe names no guarantee), crash_after_effect (accept commits and exits 1),
// crash_and_query_down (accept commits and exits 1, query exits 1), hang (accept never answers), stubborn_hang (accept
// never answers and records SIGTERM in cleanup-started before cleanup kills it), garbage (accept exits 0
// with output that is not JSON), bad_shape (accept exits 0 with an answer that has no receipt_id).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers';

const dir = process.argv[2];
const modePath = join(dir, 'mode');
const mode = existsSync(modePath) ? readFileSync(modePath, 'utf8').trim() : 'accept';
const request = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(join(dir, 'calls.log'), `${request.op}\n`);

const storedPath = join(dir, `effect-${request.effect_id}.json`);

function respond(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function stored() {
  return JSON.parse(readFileSync(storedPath, 'utf8'));
}

if (request.op === 'describe') {
  const guarantees = mode === 'unqualified' ? [] : ['strict_provider_acceptance_v0', 'explicit_no_blind_retry_v0'];
  respond({ guarantees, readback: true });
} else if (request.op === 'accept') {
  if (existsSync(storedPath)) {
    respond(stored());
  } else if (mode === 'hang' || mode === 'stubborn_hang') {
    if (mode === 'stubborn_hang') {
      process.on('SIGTERM', () => {
        writeFileSync(join(dir, 'cleanup-started'), '1');
      });
    }
    // Never answers: the caller's timeout ends the call.
    setTimeout(() => undefined, 5_000);
  } else if (mode === 'garbage') {
    process.stdout.write('not json\n');
  } else if (mode === 'bad_shape') {
    respond({ decision: 'accepted', projection: {} });
  } else {
    const decision = { decision: 'accepted', receipt_id: `r-${request.effect_id}`, projection: { tag: request.binding.args.tag } };
    writeFileSync(storedPath, JSON.stringify(decision));
    if (mode.startsWith('crash')) process.exitCode = 1;
    else respond(decision);
  }
} else if (request.op === 'query') {
  if (mode === 'crash_and_query_down') process.exitCode = 1;
  else if (existsSync(storedPath)) respond(stored());
  else respond({ decision: 'unknown' });
} else {
  process.exitCode = 2;
}
