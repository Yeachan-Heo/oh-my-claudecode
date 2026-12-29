#!/usr/bin/env node
// Reads the provider usage quota (5 h window and week) without starting a model.
// Usage: provider-quota [--json]. The key comes from the profile key source and is never printed.
// provider-quota --raw prints the provider answers as they came (the quota endpoint and, for ClawRouter, the model
// catalog) with every string masked: the recording that fixes the answer shapes in lib/clawrouter.cjs.
// Test-only variables (loopback addresses only): OMC_PROVIDER_QUOTA_URL, and OMC_PROVIDER_BASE_URL with OMC_PROVIDER_API_KEY_FILE.
'use strict';
const { loadProfile } = require('./lib/profile.cjs');
const { readKey } = require('./lib/settings.cjs');
const { quotaUrl, readQuota } = require('./lib/quota.cjs');
const { catalogUrl } = require('./lib/clawrouter.cjs');
const { mask } = require('./lib/redact.cjs');
const { EXIT } = require('./lib/vocab.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');

const fail = (code, text) => {
  console.error(`provider-quota: ${mask(text)}`);
  process.exit(code);
};

// The switches of the user's settings.json go into the environment before the first read of process.env.
loadUserSwitches(process.env);
const env = process.env;
let profile;
try {
  profile = loadProfile(env).profile;
} catch (e) {
  fail(e.exit ?? EXIT.CONFIG, e.message);
}
if (!quotaUrl(profile, env)) fail(EXIT.CONFIG, 'no quota endpoint is configured (quota.adapter and quota.url in the profile)');
const key = readKey(profile, env);
if (key.error) fail(EXIT.MISSING, key.error);

// One GET of a provider answer, as JSON. A failure ends the run with the status; the answer is not printed on failure.
async function getRaw(url, authorization) {
  let response;
  try {
    response = await fetch(url, { headers: { Authorization: authorization }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    fail(EXIT.QUOTA_REFUSED, `no response from ${url} (${e.name})`);
  }
  if (!response.ok) fail(EXIT.QUOTA_REFUSED, `${url} answered ${response.status}`);
  try {
    return await response.json();
  } catch {
    fail(EXIT.QUOTA_REFUSED, `${url} answered something other than JSON`);
  }
}

// Every string of an answer through the redaction, so no key or token reaches the recording.
const maskDeep = (value) => {
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v)]));
  return value;
};

(async () => {
  if (process.argv.includes('--raw')) {
    const authorization = profile.quota.authScheme === 'raw' ? key.key : `Bearer ${key.key}`;
    const usage = await getRaw(quotaUrl(profile, env), authorization);
    const out = { usage: maskDeep(usage) };
    if (profile.quota.adapter === 'clawrouter-usage') {
      out.catalog = maskDeep(await getRaw(catalogUrl(profile.baseUrl), `Bearer ${key.key}`));
    }
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  const read = await readQuota(profile, env, key.key);
  if (read.error) fail(EXIT.QUOTA_REFUSED, read.error);
  const data = read.data;
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(data));
    return;
  }
  const windowName = (l) => (l.unit === 3 ? `${l.number} h window` : l.unit === 6 ? 'weekly' : l.unit === 5 ? 'monthly' : `unit ${l.unit} x${l.number}`);
  const resetAt = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : 'none');
  console.log(`Plan: ${data.data?.level ?? '?'}`);
  for (const l of data.data?.limits ?? []) {
    const used = l.currentValue != null ? `, ${l.currentValue} of ${l.usage ?? '?'}` : '';
    const left = l.remaining != null ? `, ${l.remaining} left` : '';
    console.log(`${windowName(l)} (${l.type}): ${l.percentage}% used${used}${left}, reset ${resetAt(l.nextResetTime)}`);
  }
})();
