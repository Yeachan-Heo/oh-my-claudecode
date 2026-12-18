'use strict';
// Model call without the gateway, for work that runs inside OMC rather than inside a Claude Code session.
// The Anthropic Messages request is sent to the profile's provider in the wire format of the model (wireApi), with the
// profile's key, and the answer is returned as an Anthropic message. The model is a tier (opus, sonnet, haiku) or the name
// of an extra model (profile.extraModels). Non-streaming only.

const { readKey } = require('./settings.cjs');
const wire = require('./wire.cjs');

const TIER_NAMES = ['opus', 'sonnet', 'haiku'];

function entryOf(profile, ref) {
  if (Object.prototype.hasOwnProperty.call(profile.extraModels ?? {}, ref)) return profile.extraModels[ref];
  return TIER_NAMES.includes(ref) ? profile.models[ref] : profile.models.sonnet;
}

async function callModel(profile, ref, request, { env = process.env, fetchImpl = fetch, timeoutMs = profile.requestTimeoutMs } = {}) {
  const entry = entryOf(profile, ref);
  const wireApi = entry.wireApi ?? 'anthropic';
  const keyResult = readKey(profile, env);
  if (keyResult.error) throw new Error(keyResult.error);

  const ids = new wire.ToolIds();
  const body = { ...request, model: entry.id, stream: false };
  let path = '/v1/messages';
  let payload = body;
  if (wireApi !== 'anthropic') {
    const prepared = wire.prepareRequest(wireApi, body, ids);
    path = prepared.path;
    payload = prepared.body;
  }

  const response = await fetchImpl(`${profile.baseUrl.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${keyResult.key}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    const failure = wire.classifyUpstreamError(response.status, text);
    throw new Error(`provider answered ${failure.status} ${failure.error.type}: ${failure.error.message}`);
  }
  const json = JSON.parse(text);
  if (wireApi === 'anthropic') return json;
  return wire.toAnthropicResponse(wireApi, json, entry.id, ids);
}

module.exports = { callModel };
