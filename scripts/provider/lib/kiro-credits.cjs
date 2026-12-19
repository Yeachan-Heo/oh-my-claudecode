'use strict';
// Kiro credits of the accounts of a Kiro profile: GetUsageLimits (AmazonCodeWhispererService.GetUsageLimits) on the management
// host of the profile's region. The answer gives the plan credits with their monthly reset, the bonus grants and add-ons with
// their expiry, and the paid overage. Ported from oh-my-pi (MIT, packages/ai/src/usage/kiro.ts: the request body and the reading
// of the answer in parseKiroUsage). The key goes only in the Authorization header; a report holds numbers, times and labels.
// Nothing is sent unless the Kiro switch is on (OMC_KIRO=1) and the profile has a Kiro model.
const { accountsOf } = require('./profile.cjs');
const { readAccountKeys } = require('./account-keys.cjs');
const kiro = require('./kiro-wire.cjs');

const KIRO_RUNTIME = /^https:\/\/runtime\.([a-z]{2}(?:-[a-z0-9]+)+-\d+)\.kiro\.dev\/?$/;
const KIRO_TIMEOUT_MS = 10000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// A finite number, or a numeric string read as one; undefined otherwise.
function numberOf(value) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}

// The fractional counter (`<key>WithPrecision`) when the answer has it, else the rounded one.
const precise = (record, key) => numberOf(record[`${key}WithPrecision`]) ?? numberOf(record[key]);

// An epoch-seconds timestamp as milliseconds; undefined when it is missing or not positive.
function millisOf(seconds) {
  const number = numberOf(seconds);
  return number !== undefined && number > 0 ? number * 1000 : undefined;
}

const usesKiro = (profile) => Object.values(profile.models).some((entry) => entry && entry.wireApi === 'kiro');
const enabled = (profile, env) => env.OMC_KIRO === '1' && usesKiro(profile);

// Reads a GetUsageLimits answer at time `now` (ms). Null when the answer has no readable credit breakdown.
// Grants that are not active, have no limit, or have expired are left out.
function parseUsage(payload, now = Date.now()) {
  if (!isObject(payload) || !Array.isArray(payload.usageBreakdownList)) return null;
  const credit = payload.usageBreakdownList.find((entry) => isObject(entry) && entry.resourceType === 'CREDIT');
  if (!credit) return null;
  const used = precise(credit, 'currentUsage');
  const limit = precise(credit, 'usageLimit');
  if (used === undefined || limit === undefined || limit < 0) return null;
  const plan = { used, limit, resetAt: millisOf(credit.nextDateReset) ?? millisOf(payload.nextDateReset) ?? null };

  const bonuses = [];
  for (const entry of Array.isArray(credit.bonuses) ? credit.bonuses : []) {
    if (!isObject(entry) || entry.status !== 'ACTIVE') continue;
    const grant = grantOf(entry, numberOf(entry.currentUsage), numberOf(entry.usageLimit), now, 'Bonus credits');
    if (grant) bonuses.push(grant);
  }

  // The two lists project the same purchases. The current list is used when it has entries; the legacy one otherwise.
  const addOnMetadata = isObject(credit.addOnMetadata) ? credit.addOnMetadata : {};
  const purchases = Array.isArray(addOnMetadata.addOns) && addOnMetadata.addOns.length > 0
    ? addOnMetadata.addOns
    : (Array.isArray(credit.overageCredits) ? credit.overageCredits : []);
  const addOns = [];
  for (const entry of purchases) {
    if (!isObject(entry)) continue;
    const grant = grantOf(entry, precise(entry, 'currentUsage'), precise(entry, 'usageLimit'), now, 'Add-on credits');
    if (grant) addOns.push(grant);
  }

  const cap = precise(credit, 'overageCap') ?? 0;
  const overageOn = isObject(payload.overageConfiguration) && payload.overageConfiguration.overageStatus === 'ENABLED' && cap > 0;
  const overage = overageOn ? { used: precise(credit, 'currentOverages') ?? 0, cap } : null;
  return { plan, bonuses, addOns, overage };
}

// A prepaid grant: used and limit of it, and the expiry in milliseconds (null when it has none). Undefined when it is unusable or expired.
function grantOf(entry, used, limit, now, fallbackLabel) {
  if (used === undefined || limit === undefined || limit <= 0) return undefined;
  const expiresAt = millisOf(entry.expiresAt);
  if (expiresAt !== undefined && expiresAt <= now) return undefined;
  const label = typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim() : fallbackLabel;
  return { label, used, limit, expiresAt: expiresAt ?? null };
}

// One GetUsageLimits call for a key in a region: the parsed usage, or an Error whose message names the status and never the key.
async function fetchUsage(region, key, { now = Date.now() } = {}) {
  let response;
  try {
    response = await fetch(`https://management.${region}.kiro.dev/`, {
      method: 'POST',
      headers: kiro.serviceHeaders('GetUsageLimits', key),
      body: JSON.stringify({ origin: kiro.KIRO_ORIGIN, resourceType: 'AGENTIC_REQUEST' }),
      signal: AbortSignal.timeout(KIRO_TIMEOUT_MS),
    });
  } catch {
    throw new Error('Kiro GetUsageLimits cannot be reached');
  }
  if (!response.ok) throw new Error(`Kiro GetUsageLimits answered ${response.status}`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Kiro GetUsageLimits answered something other than JSON');
  }
  const usage = parseUsage(payload, now);
  if (usage === null) throw new Error('Kiro GetUsageLimits answered no credit breakdown');
  return usage;
}

// The credits of every account of a Kiro profile: Map(id -> { usage } | { error }). Null when the Kiro switch is off or the profile
// has no Kiro model; nothing is sent then. A key that cannot be read, or a failed request, is an error of its account only.
async function loadCredits(profile, env) {
  if (!enabled(profile, env)) return null;
  const match = KIRO_RUNTIME.exec(String(profile.baseUrl ?? ''));
  const { keys, failed } = readAccountKeys(accountsOf(profile), env);
  const found = new Map();
  for (const entry of failed) found.set(entry.id, { error: 'no usable API key' });
  await Promise.all([...keys].map(async ([id, key]) => {
    if (!match) {
      found.set(id, { error: 'the profile base URL is not a Kiro runtime address' });
      return;
    }
    try {
      found.set(id, { usage: await fetchUsage(match[1], key) });
    } catch (error) {
      found.set(id, { error: error.message });
    }
  }));
  return found;
}

const hasPrepaid = (usage) => [usage.plan, ...usage.bonuses, ...usage.addOns].some((grant) => grant.limit - grant.used > 0);

// The usage source of the account ranking (accounts.cjs, usageSource): 0 for an account whose answer shows prepaid credits left
// (plan, bonus or add-on), 1 for every other account, overage only included and an account without an answer too. Null when
// there are no credits (the switch is off).
function usageSource(found) {
  if (found === null) return null;
  return (id) => {
    const result = found.get(id);
    return result && result.usage && hasPrepaid(result.usage) ? 0 : 1;
  };
}

// The rows of one account for status: plan, bonus grants, add-ons and overage, with the reset or expiry of each.
function creditRows(id, usage) {
  const at = (ms) => (ms === null ? null : new Date(ms).toISOString());
  const rows = [{ id, bucket: 'plan', used: usage.plan.used, limit: usage.plan.limit, until: at(usage.plan.resetAt), name: null }];
  for (const grant of usage.bonuses) rows.push({ id, bucket: 'bonus', used: grant.used, limit: grant.limit, until: at(grant.expiresAt), name: grant.label });
  for (const grant of usage.addOns) rows.push({ id, bucket: 'add-on', used: grant.used, limit: grant.limit, until: at(grant.expiresAt), name: grant.label });
  if (usage.overage) rows.push({ id, bucket: 'overage', used: usage.overage.used, limit: usage.overage.cap, until: null, name: null });
  return rows;
}

module.exports = { parseUsage, fetchUsage, loadCredits, usageSource, creditRows };
