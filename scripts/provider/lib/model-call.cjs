'use strict';
// Model call without the gateway, for work that runs inside OMC rather than inside a Claude Code session.
// The Anthropic Messages request is sent to the profile's provider in the wire format of the tier
// (models.<tier>.wireApi), with the profile's key, and the answer is returned as an Anthropic message.
// Non-streaming only.

const { readKey } = require('./settings.cjs');
const wire = require('./wire.cjs');

async function callModel(profile, tier, request, { env = process.env, fetchImpl = fetch } = {}) {
  const entry = profile.models[tier] ?? profile.models.sonnet;
  const wireApi = entry.wireApi ?? 'anthropic';
  const keyResult = readKey(profile, env);
  if (keyResult.error) throw new Error(keyResult.error);

  const ids = new wire.ToolIds();
  const body = { ...request, model: entry.id, stream: false };
  let path = '/v1/messages';
  let payload = body;
  if (wireApi === 'kiro') throw new Error('a kiro model is served only through the provider gateway, not by this call');
  if (wireApi !== 'anthropic') {
    const prepared = wire.prepareRequest(wireApi, body, ids);
    path = prepared.path;
    payload = prepared.body;
  }
  payload = { ...payload, ...profile.extraBody };

  const response = await fetchImpl(`${profile.baseUrl.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...profile.extraHeaders, authorization: `Bearer ${keyResult.key}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(profile.requestTimeoutMs),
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
