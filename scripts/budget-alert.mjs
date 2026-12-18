#!/usr/bin/env node
/* global process, console, Buffer */

/**
 * SessionStart: token alerts over rolling windows of the usage ledger.
 *
 *   OMC_SPEND_ALERT_TOKENS_24H, OMC_SPEND_ALERT_TOKENS_7D, OMC_SPEND_ALERT_TOKENS_30D
 *
 * When the tokens of the last 24 hours, 7 days or 30 days across the project's
 * sessions exceed a limit, one systemMessage for the user lists the windows that
 * are over. Unset or non-positive limits do nothing.
 * The alert idea (24 h, 7 d and 30 d spend alerts) follows Kilo's cost-controls
 * docs (MIT).
 */

import { pathToFileURL } from 'node:url';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { readUsageRows, sumSince } from './lib/usage-ledger.mjs';

const WINDOWS = [
  { env: 'OMC_SPEND_ALERT_TOKENS_24H', label: '24 h', ms: 24 * 60 * 60 * 1000 },
  { env: 'OMC_SPEND_ALERT_TOKENS_7D', label: '7 d', ms: 7 * 24 * 60 * 60 * 1000 },
  { env: 'OMC_SPEND_ALERT_TOKENS_30D', label: '30 d', ms: 30 * 24 * 60 * 60 * 1000 },
];

function positive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export function alertMessage(rows, nowMs, env = process.env) {
  const over = [];
  for (const window of WINDOWS) {
    const limit = positive(env[window.env]);
    if (limit === null) continue;
    const tokens = sumSince(rows, nowMs - window.ms, nowMs);
    if (tokens > limit) over.push(`${tokens} tokens in the last ${window.label} (limit ${limit})`);
  }
  if (over.length === 0) return null;
  return `[BUDGET] Token spend over the alert limit: ${over.join('; ')}.`;
}

async function main() {
  let stateRoot;
  try {
    stateRoot = await resolveOmcStateRoot(process.cwd());
  } catch {
    process.exit(0);
  }
  const message = alertMessage(readUsageRows(stateRoot), Date.now());
  if (message !== null) console.log(JSON.stringify({ systemMessage: message }));
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
