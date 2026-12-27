/* global process, Buffer */
// Test double for the provider command of the effect journal. It reads one JSON request from stdin and answers describe,
// accept or query. argv[2] is the directory that holds the optional `mode` file, the call log and the committed effects.
// Modes: accept (default), unqualified (describe names no guarantee), crash_after_effect (accept commits and exits 1),
// crash_and_query_down (accept commits and exits 1, query exits 1), hang (accept never answers), garbage (accept exits 0
// with output that is not JSON), bad_shape (accept exits 0 with an answer that has no receipt_id), describe_down (describe
// exits 1), describe_bad_shape (describe answers guarantees as a string), no_readback (describe declares the guarantees but
// readback false), rejected and no_change (accept and query answer that decision), crash_rejected and crash_no_change
// (accept stores that decision and exits 1), slow_query (query answers unknown after 400 ms), deep_projection and
// deep_projection_array (accept and query answer a receipt whose projection is nested too deeply), nonfinite_projection
// (accept and query answer a receipt whose projection contains 1e400), gated_describe (describe answers once the
// describe-gate file exists), describe_mixed_shape (describe lists the strict guarantee with a non-string element),
// describe_string_readback (describe declares readback as the string 'false'), invalid_utf8 (accept and query write
// invalid UTF-8 inside the receipt_id string), truncated_utf8 (accept and query write an unfinished UTF-8 byte at EOF),
// split_utf8 (accept writes a valid receipt with a multibyte character split across stdout chunks), describe_null
// (describe answers JSON null), gated_accept (accept answers once the accept-gate file exists), null_projection
// (accept and query answer a receipt with nested null projection values), weak_only (describe advertises only the
// explicit_no_blind_retry guarantee), gated_unqualified (describe answers no guarantees once the describe-gate exists),
// slow_accept (accept stores and answers accepted after 400 ms).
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

function deepProjectionResponse(effectId, container = 'object') {
  const depth = 5_000;
  const projection =
    container === 'object'
      ? '{"next":'.repeat(depth) + '1' + '}'.repeat(depth)
      : `{"items":${'['.repeat(depth)}1${']'.repeat(depth)}}`;
  return `{"decision":"accepted","receipt_id":"r-${effectId}","projection":${projection}}`;
}

function nonFiniteProjectionResponse(effectId) {
  return `{"decision":"accepted","receipt_id":"r-${effectId}","projection":{"amount":1e400}}`;
}

function writeInvalidUtf8Response() {
  process.stdout.write(
    Buffer.concat([
      Buffer.from('{"decision":"accepted","receipt_id":"bad'),
      Buffer.from([0xff]),
      Buffer.from('id","projection":{}}\n'),
    ]),
  );
}

function writeTruncatedUtf8Response(effectId) {
  process.stdout.write(
    Buffer.concat([
      Buffer.from(`{"decision":"accepted","receipt_id":"r-${effectId}","projection":{}}`),
      Buffer.from([0xe2]),
    ]),
  );
}

function writeSplitUtf8Response(effectId) {
  const bytes = Buffer.from(`{"decision":"accepted","receipt_id":"r-€-${effectId}","projection":{}}`);
  const cut = bytes.indexOf(0xe2) + 1;
  process.stdout.write(bytes.subarray(0, cut), () => setTimeout(() => process.stdout.write(bytes.subarray(cut)), 50));
}

function nullProjectionResponse(effectId) {
  return `{"decision":"accepted","receipt_id":"r-${effectId}","projection":{"target":null,"items":[null]}}`;
}

// The decision a mode settles on: rejected and no_change modes answer that decision, every other mode answers accepted.
function decisionFor(m) {
  if (m.endsWith('rejected')) return 'rejected';
  if (m.endsWith('no_change')) return 'no_change';
  return 'accepted';
}

if (request.op === 'describe') {
  if (mode === 'describe_down') {
    process.exitCode = 1;
  } else if (mode === 'describe_bad_shape') {
    respond({ guarantees: 'strict_provider_acceptance_v0', readback: true });
  } else if (mode === 'describe_mixed_shape') {
    respond({ guarantees: ['strict_provider_acceptance_v0', 7], readback: true });
  } else if (mode === 'describe_null') {
    respond(null);
  } else if (mode === 'weak_only') {
    respond({ guarantees: ['explicit_no_blind_retry_v0'], readback: true });
  } else if (mode === 'describe_string_readback') {
    respond({ guarantees: ['strict_provider_acceptance_v0'], readback: 'false' });
  } else if (mode === 'gated_describe' || mode === 'gated_unqualified') {
    const gate = join(dir, 'describe-gate');
    const respondWhenOpen = () => {
      if (existsSync(gate)) {
        respond(
          mode === 'gated_describe'
            ? { guarantees: ['strict_provider_acceptance_v0', 'explicit_no_blind_retry_v0'], readback: true }
            : { guarantees: [], readback: true },
        );
      } else {
        setTimeout(respondWhenOpen, 20);
      }
    };
    respondWhenOpen();
  } else {
    const guarantees = mode === 'unqualified' ? [] : ['strict_provider_acceptance_v0', 'explicit_no_blind_retry_v0'];
    respond({ guarantees, readback: mode !== 'no_readback' });
  }
} else if (request.op === 'accept') {
  if (existsSync(storedPath)) {
    respond(stored());
  } else if (mode === 'deep_projection') {
    process.stdout.write(`${deepProjectionResponse(request.effect_id)}\n`);
  } else if (mode === 'deep_projection_array') {
    process.stdout.write(`${deepProjectionResponse(request.effect_id, 'array')}\n`);
  } else if (mode === 'nonfinite_projection') {
    process.stdout.write(`${nonFiniteProjectionResponse(request.effect_id)}\n`);
  } else if (mode === 'invalid_utf8') {
    writeInvalidUtf8Response();
  } else if (mode === 'truncated_utf8') {
    writeTruncatedUtf8Response(request.effect_id);
  } else if (mode === 'split_utf8') {
    writeSplitUtf8Response(request.effect_id);
  } else if (mode === 'gated_accept') {
    const gate = join(dir, 'accept-gate');
    const respondWhenOpen = () => {
      if (existsSync(gate)) {
        respond({ decision: 'accepted', receipt_id: `r-${request.effect_id}`, projection: {} });
      } else {
        setTimeout(respondWhenOpen, 20);
      }
    };
    respondWhenOpen();
  } else if (mode === 'null_projection') {
    process.stdout.write(`${nullProjectionResponse(request.effect_id)}\n`);
  } else if (mode === 'hang') {
    // Never answers: the caller's timeout ends the call.
    setTimeout(() => undefined, 5_000);
  } else if (mode === 'garbage') {
    process.stdout.write('not json\n');
  } else if (mode === 'bad_shape') {
    respond({ decision: 'accepted', projection: {} });
  } else if (mode === 'slow_accept') {
    const decision = {
      decision: decisionFor(mode),
      receipt_id: `r-${request.effect_id}`,
      projection: { tag: request.binding.args.tag },
    };
    setTimeout(() => {
      writeFileSync(storedPath, JSON.stringify(decision));
      respond(decision);
    }, 400);
  } else {
    const decision = {
      decision: decisionFor(mode),
      receipt_id: `r-${request.effect_id}`,
      projection: { tag: request.binding.args.tag },
    };
    writeFileSync(storedPath, JSON.stringify(decision));
    if (mode.startsWith('crash')) process.exitCode = 1;
    else respond(decision);
  }
} else if (request.op === 'query') {
  if (mode === 'crash_and_query_down') process.exitCode = 1;
  else if (mode === 'deep_projection') process.stdout.write(`${deepProjectionResponse(request.effect_id)}\n`);
  else if (mode === 'deep_projection_array') {
    process.stdout.write(`${deepProjectionResponse(request.effect_id, 'array')}\n`);
  } else if (mode === 'nonfinite_projection') {
    process.stdout.write(`${nonFiniteProjectionResponse(request.effect_id)}\n`);
  } else if (mode === 'invalid_utf8') {
    writeInvalidUtf8Response();
  } else if (mode === 'truncated_utf8') {
    writeTruncatedUtf8Response(request.effect_id);
  } else if (mode === 'split_utf8') {
    writeSplitUtf8Response(request.effect_id);
  } else if (mode === 'null_projection') {
    process.stdout.write(`${nullProjectionResponse(request.effect_id)}\n`);
  } else if (mode === 'slow_query') setTimeout(() => respond({ decision: 'unknown' }), 400);
  else if (existsSync(storedPath)) respond(stored());
  else respond({ decision: 'unknown' });
} else {
  process.exitCode = 2;
}
