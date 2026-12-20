'use strict';
// Batch context: the switch, the profile, the wire chosen by batch.wireApi, and the state directory of one run of the engine.
// The CLI (provider-batch.cjs) and the SessionStart collect (scripts/lib/batch-autocollect.mjs) both build their context here.

const { loadProfile } = require('./profile.cjs');
const { BatchError } = require('./batch-plan.cjs');
const { batchRoot } = require('./batch-ledger.cjs');
const { EXIT } = require('./vocab.cjs');
const anthropic = require('./batch-client-anthropic.cjs');
const openai = require('./batch-client-openai.cjs');

// Wires by the name batch.wireApi takes. DEFAULT_WIRE is the wire used when batch.wireApi is absent; none is the default yet.
const WIRES = Object.freeze({ [anthropic.name]: anthropic, [openai.name]: openai });
const DEFAULT_WIRE = null;

function selectWire(batch) {
  if (batch.wireApi === null) {
    if (DEFAULT_WIRE === null) throw new BatchError(EXIT.CONFIG, 'batch.wireApi is not set and this build has no default batch wire');
    return WIRES[DEFAULT_WIRE];
  }
  if (!Object.hasOwn(WIRES, batch.wireApi)) throw new BatchError(EXIT.CONFIG, `unknown batch.wireApi: ${batch.wireApi}`);
  return WIRES[batch.wireApi];
}

// The engine context for `root`. Throws BatchError when the switch is off or the profile names no endpoint.
function contextOf(env, root) {
  if (env.OMC_BATCH !== '1') throw new BatchError(EXIT.CONFIG, 'batch is off: set OMC_BATCH=1 to use it');
  const { profile } = loadProfile(env);
  const wire = selectWire(profile.batch);
  const baseUrl = profile.batch.baseUrl ?? wire.defaultBaseUrl;
  if (baseUrl === null) throw new BatchError(EXIT.CONFIG, `batch.baseUrl is not set; ${wire.name} has no default endpoint`);
  return { profile, env, wire, baseUrl, store: batchRoot(profile, env), root };
}

module.exports = { contextOf, selectWire, WIRES, DEFAULT_WIRE };
