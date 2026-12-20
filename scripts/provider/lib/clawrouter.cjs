// ClawRouter as a provider (quota.adapter "clawrouter-usage"): the budget read, the model catalog import and the
// identity headers the proxy sends upstream. The shapes of /v1/usage and /v1/catalog are assumed until a recording
// (provider-quota --raw) is on record; every shape assumption sits in this file.
'use strict';

const HEADER_MAX = 256;
// Catalog api field to the wire format of the model; other apis (image.generation) cannot serve a request here.
const WIRE_BY_API = new Map([
  ['llm.messages', 'anthropic'],
  ['llm.chat', 'chat-completions'],
  ['llm.responses', 'responses'],
]);

// The model catalog lives on the host of the base URL.
function catalogUrl(baseUrl) {
  return new URL('/v1/catalog', baseUrl).href;
}

// Reset time of the budget in milliseconds: an ISO date string, epoch seconds or epoch milliseconds (below 1e12 it is seconds).
// Anything else is no reset time, and the gate uses its own fallback.
function resetTimeMs(value) {
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  return undefined;
}

// The usage answer as the quota gate reads it: one BUDGET limit with the percentage of the budget used. Without a
// budget on the key there is no limit, so no percentage is read and the gate lets the start through.
function normalizeUsage(data) {
  const limits = [];
  const budget = data.budget;
  if (budget && typeof budget === 'object') {
    const { limitUsd, usedUsd, resetAt } = budget;
    if (typeof limitUsd === 'number' && limitUsd > 0 && typeof usedUsd === 'number' && usedUsd >= 0) {
      limits.push({
        type: 'BUDGET',
        unit: 5,
        number: 1,
        percentage: (usedUsd * 100) / limitUsd,
        nextResetTime: resetTimeMs(resetAt),
        currentValue: usedUsd,
        usage: limitUsd,
        remaining: limitUsd - usedUsd,
      });
    }
  }
  return { success: true, data: { level: null, limits } };
}

// Identity headers of ClawRouter: the client's session and agent ids (Claude Code sends both), capped at 256 characters.
function identityHeaders(clientHeaders) {
  const out = { 'X-ClawRouter-Client': 'omc' };
  const session = clientHeaders['x-claude-code-session-id'];
  if (typeof session === 'string' && session !== '') out['X-ClawRouter-Session-Id'] = session.slice(0, HEADER_MAX);
  const agent = clientHeaders['x-claude-code-agent-id'];
  if (typeof agent === 'string' && agent !== '') out['X-ClawRouter-Agent-Id'] = agent.slice(0, HEADER_MAX);
  return out;
}

// Catalog entries that can serve a request, as { id, wireApi, input }. Entries with another api are left out.
function catalogModels(body) {
  if (!body || !Array.isArray(body.data)) throw new Error('catalog has no data list of models');
  const out = [];
  for (const entry of body.data) {
    const wireApi = entry ? WIRE_BY_API.get(entry.api) : undefined;
    if (!wireApi || typeof entry.id !== 'string' || entry.id === '') continue;
    out.push({ id: entry.id, wireApi, input: Array.isArray(entry.input) ? entry.input : [] });
  }
  return out;
}

module.exports = { catalogUrl, normalizeUsage, identityHeaders, catalogModels };
