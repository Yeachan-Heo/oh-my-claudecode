'use strict';
// Model call without the gateway, for work that runs inside OMC rather than inside a Claude Code session.
// The Anthropic Messages request is sent to the profile's provider in the wire format of the model (wireApi), with the
// profile's key, and the answer is returned as an Anthropic message. The model is a tier (opus, sonnet, haiku) or the name
// of an extra model (profile.extraModels). Non-streaming only.

const { readKey } = require('./settings.cjs');
const wire = require('./wire.cjs');

const TIER_NAMES = ['opus', 'sonnet', 'haiku'];
// The gateway sends the client's version header; a call made here has no client, so the version of the Messages API is set.
const ANTHROPIC_VERSION = '2023-06-01';

function entryOf(profile, ref) {
  if (Object.prototype.hasOwnProperty.call(profile.extraModels ?? {}, ref)) return profile.extraModels[ref];
  return TIER_NAMES.includes(ref) ? profile.models[ref] : profile.models.sonnet;
}

// apiKey: the key the caller already holds (null: no key). Without it the profile's first account key is read through the helper.
// signal: an abort from the caller, combined with the timeout.
async function callModel(profile, ref, request, { env = process.env, fetchImpl = fetch, timeoutMs = profile.requestTimeoutMs, apiKey, signal } = {}) {
  const entry = entryOf(profile, ref);
  const wireApi = entry.wireApi ?? 'anthropic';
  const keyResult = apiKey === undefined ? readKey(profile, env) : { key: apiKey };
  if (keyResult.error) throw new Error(keyResult.error);

  const ids = new wire.ToolIds();
  const body = { ...request, model: entry.id, stream: false };
  let path = '/v1/messages';
  let payload = body;
  if (wireApi !== 'anthropic') {
    const prepared = wire.prepareRequest(wireApi, body, ids);
    path = prepared.path;
    payload = prepared.body;
  } else {
    // The model goes out without the context-window suffix only (wire.bareModelId); a local/ prefix stays, since that rule belongs to the translated wires (wire.providerModel).
    payload = { ...body, model: wire.bareModelId(entry.id) };
  }
  // As the gateway does: the profile's extra fields are merged into the request body last, for every wire format.
  payload = { ...payload, ...(profile.extraBody ?? {}) };

  // The profile's extra headers are sent as the gateway sends them; the key is set last.
  const headers = {
    'content-type': 'application/json',
    ...(wireApi === 'anthropic' ? { 'anthropic-version': ANTHROPIC_VERSION } : {}),
    ...(profile.extraHeaders ?? {}),
    ...(keyResult.key ? { authorization: `Bearer ${keyResult.key}` } : {}),
  };
  const response = await fetchImpl(`${profile.baseUrl.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
  });
  const text = await response.text();
  if (!response.ok) {
    const failure = wire.classifyUpstreamError(response.status, text);
    const error = new Error(`provider answered ${failure.status} ${failure.error.type}: ${failure.error.message}`);
    error.status = response.status;
    throw error;
  }
  const json = JSON.parse(text);
  if (wireApi === 'anthropic') return json;
  return wire.toAnthropicResponse(wireApi, json, entry.id, ids);
}

module.exports = { callModel };
