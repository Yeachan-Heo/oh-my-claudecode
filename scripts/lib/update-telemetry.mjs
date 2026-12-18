/* global process, URL, AbortController, fetch, setTimeout, clearTimeout */
/**
 * Update telemetry core: allowlisted event shape, install ID and the enable switch.
 *
 * Ported in part from gajae-code packages/coding-agent/src/telemetry/events.ts
 * (MIT, Yeachan-Heo and Gajae Code Contributors): the allowlist, the forbidden
 * key pattern and the closed value sets. The install ID is a random UUID v4
 * stored once under the global OMC state root.
 */

import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getClaudeConfigDir } from './config-dir.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';

export const TELEMETRY_SCHEMA_VERSION = 1;
export const TELEMETRY_INSTALL_ID_FILE = 'telemetry-install-id';

const EVENT_NAMES = new Set([
  'update_check_started',
  'update_check_completed',
  'update_install_started',
  'update_install_completed',
  'update_install_failed',
]);
const RESULTS = new Set(['available', 'up_to_date', 'installed', 'failed', 'blocked_plugin_session']);
const INSTALL_METHODS = new Set(['script', 'npm', 'source', 'plugin']);
const FORBIDDEN_KEY = /(?:prompt|argv|path|env|secret|account|model|provider|repo|error|hostname|username|machine|ip)/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Build the only event shape that may leave the machine. Returns null when a
 * key matches the forbidden pattern or a value falls outside its closed set.
 * Keys not on the allowlist are dropped.
 */
export function buildEvent(input) {
  if (typeof input !== 'object' || input === null) return null;
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_KEY.test(key)) return null;
  }
  if (!EVENT_NAMES.has(input.event)) return null;
  if (!UUID_V4.test(String(input.installId ?? ''))) return null;
  if (input.result !== undefined && !RESULTS.has(input.result)) return null;
  if (input.installMethod !== undefined && !INSTALL_METHODS.has(input.installMethod)) return null;

  const event = {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    event: input.event,
    installId: input.installId,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
  };
  if (input.result !== undefined) event.result = input.result;
  if (input.installMethod !== undefined) event.installMethod = input.installMethod;
  return event;
}

function readInstallId(path) {
  try {
    const value = readFileSync(path, 'utf-8').trim();
    return UUID_V4.test(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Return the install ID, creating it on first use. The new ID is written to a
 * temporary file and hard-linked into place, so two processes that race agree
 * on one winner: the loser's link fails with EEXIST and it reads the winner.
 * Returns null when the state directory cannot be used; telemetry is best-effort.
 */
export function getInstallId() {
  const target = getGlobalOmcStatePath(TELEMETRY_INSTALL_ID_FILE);
  const existing = readInstallId(target);
  if (existing) return existing;

  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temporary, `${randomUUID()}\n`, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    try {
      linkSync(temporary, target);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    return readInstallId(target);
  } catch {
    return null;
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readConfigFile() {
  try {
    const parsed = JSON.parse(readFileSync(join(getClaudeConfigDir(), '.omc-config.json'), 'utf-8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Telemetry is off unless telemetry.enabled is true in the config file.
 * OMC_DISABLE_TELEMETRY=1 always wins.
 */
export function isTelemetryEnabled() {
  if (process.env.OMC_DISABLE_TELEMETRY === '1') return false;
  return readConfigFile().telemetry?.enabled === true;
}

const SEND_TIMEOUT_MS = 1500;
const MAX_CONCURRENT_SENDS = 2;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const sendQueue = [];
const inFlight = new Set();
let activeSends = 0;

/** OMC_TELEMETRY_URL overrides telemetry.endpoint from the config file. */
function configuredEndpoint() {
  const fromEnv = process.env.OMC_TELEMETRY_URL?.trim();
  if (fromEnv) return fromEnv;
  const fromConfig = readConfigFile().telemetry?.endpoint;
  return typeof fromConfig === 'string' ? fromConfig.trim() : '';
}

/** https always; plain http only to a loopback host. Anything else sends nothing. */
function allowedEndpoint(raw) {
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return url.href;
  return null;
}

async function postEvent(href, event) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    await fetch(href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event),
      signal: controller.signal,
    });
  } catch {
    // Best-effort: a failed send is dropped and never reaches the update flow.
  } finally {
    clearTimeout(timer);
  }
}

function pumpSends() {
  while (activeSends < MAX_CONCURRENT_SENDS && sendQueue.length > 0) {
    const { href, event } = sendQueue.shift();
    activeSends++;
    const send = postEvent(href, event).finally(() => {
      activeSends--;
      inFlight.delete(send);
      pumpSends();
    });
    inFlight.add(send);
  }
}

/** Queue an event for POST to the configured endpoint. No-op without an allowed endpoint. */
export function sendEvent(event) {
  const href = allowedEndpoint(configuredEndpoint());
  if (!href || !event) return;
  sendQueue.push({ href, event });
  pumpSends();
}

function waitForFirstSettle(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    Promise.race(inFlight).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Wait for queued and in-flight sends, for at most maxMs in total. */
export async function flushUpdateTelemetry(maxMs = SEND_TIMEOUT_MS) {
  const deadline = Date.now() + maxMs;
  while (inFlight.size > 0 || sendQueue.length > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    await waitForFirstSettle(remaining);
  }
}

/** Build and send one event with the install ID, only when telemetry is enabled. */
export function emitUpdateTelemetry(input) {
  if (!isTelemetryEnabled()) return;
  const installId = getInstallId();
  if (!installId) return;
  sendEvent(buildEvent({ ...input, installId }));
}
