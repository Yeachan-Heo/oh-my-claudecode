/* global process */

/**
 * Token spend alerts over rolling windows of the usage ledger, shown at session start.
 *
 *   OMC_SPEND_ALERT_TOKENS_24H, OMC_SPEND_ALERT_TOKENS_7D, OMC_SPEND_ALERT_TOKENS_30D
 *
 * When the tokens of the last 24 hours, 7 days or 30 days across the project's
 * sessions exceed a limit, the message lists the windows that are over. Unset or
 * non-positive limits do nothing, and the ledger is not read.
 * The alert idea (24 h, 7 d and 30 d spend alerts) follows Kilo's cost-controls
 * docs (MIT).
 */

import { readUsageRows, sumSince } from './usage-ledger.mjs';

const WINDOWS = [
  { env: 'OMC_SPEND_ALERT_TOKENS_24H', label: '24 h', ms: 24 * 60 * 60 * 1000 },
  { env: 'OMC_SPEND_ALERT_TOKENS_7D', label: '7 d', ms: 7 * 24 * 60 * 60 * 1000 },
  { env: 'OMC_SPEND_ALERT_TOKENS_30D', label: '30 d', ms: 30 * 24 * 60 * 60 * 1000 },
];

function positive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** The message for the windows over their limit, or null. */
export function spendAlertMessage(stateRoot, nowMs, env = process.env) {
  const limits = WINDOWS.map(window => ({ window, limit: positive(env[window.env]) })).filter(({ limit }) => limit !== null);
  if (limits.length === 0) return null;
  const rows = readUsageRows(stateRoot);
  const over = [];
  for (const { window, limit } of limits) {
    const tokens = sumSince(rows, nowMs - window.ms, nowMs);
    if (tokens > limit) over.push(`${tokens} tokens in the last ${window.label} (limit ${limit})`);
  }
  if (over.length === 0) return null;
  return `[BUDGET] Token spend over the alert limit: ${over.join('; ')}.`;
}
