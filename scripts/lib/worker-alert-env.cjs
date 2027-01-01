'use strict';
/* global module */
/**
 * The chat settings of a Claude team worker's failed-turn alert. The lead puts its chat switches and the non-secret settings of
 * the alert into the worker's launch environment (OMC_WORKER_ALERT_LEAD): no token, no chat id. When the worker process starts,
 * its chat variables from the panel and from settings.json are added, with the lead's settings last, and the result is passed
 * as OMC_WORKER_ALERT_ENV. That value is set on the worker process only. It is never part of the launch specification, its digest,
 * argv or any file.
 *
 * A chat variable is a name that is a chat switch (CHAT_SWITCHES) or begins with one and an underscore. It is CommonJS with no
 * imports, so run.cjs and turn-failed-notify.mjs load it with require() without a build.
 */

// The chat switches that turn a platform on: the five built-in platforms and the switch of every built-in adapter.
const CHAT_SWITCHES = Object.freeze([
  'OMC_TELEGRAM', 'OMC_DISCORD', 'OMC_SLACK', 'OMC_FEISHU', 'OMC_WEBHOOK',
  'OMC_RELAY', 'OMC_NTFY', 'OMC_IRC', 'OMC_MATTERMOST', 'OMC_MATRIX', 'OMC_SIGNAL', 'OMC_SIMPLEX', 'OMC_SMS', 'OMC_LINE',
  'OMC_GOOGLE_CHAT', 'OMC_RAFT', 'OMC_BUZZ', 'OMC_DINGTALK', 'OMC_WECOM', 'OMC_WEIXIN', 'OMC_NEXTCLOUD_TALK',
  'OMC_SYNOLOGY_CHAT', 'OMC_ZALO_BOT', 'OMC_TEAMS', 'OMC_CLICKCLACK', 'OMC_TWITCH', 'OMC_NOSTR', 'OMC_QQBOT',
  'OMC_WHATSAPP', 'OMC_WHATSAPP_CLOUD', 'OMC_ZALO_PERSONAL', 'OMC_TLON',
]);

// Settings beyond the chat variables that a worker's alert needs to be delivered. None of them is a token.
const LEAD_SETTING_NAMES = Object.freeze([
  'OMC_NOTIFY_PROFILE', 'OMC_NOTIFY_OUTBOX', 'OMC_HOME', 'OMC_OFF_RECORD', 'OMC_HOOK_CONFIG',
  'OMC_SECRETS_HELPER', 'OMC_SECRETS_OP', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR',
]);

function isChatName(name) {
  return CHAT_SWITCHES.some((platform) => name === platform || name.startsWith(`${platform}_`));
}

// The entries of `source` whose values are strings and whose names pass `keep`.
function pick(source, keep) {
  const values = {};
  for (const [name, value] of Object.entries(source)) {
    if (typeof value === 'string' && keep(name)) values[name] = value;
  }
  return values;
}

// The object a JSON text holds; undefined when the text is not JSON, or JSON that is not a plain object.
function parseObject(text) {
  if (typeof text !== 'string') return undefined;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
}

/**
 * The value of OMC_WORKER_ALERT_LEAD for the workers the lead starts: JSON of the chat switches that are 1 and of the non-empty
 * LEAD_SETTING_NAMES. Undefined when OMC_NOTIFY is 0. With no switch set, the value stored at launch is kept, or undefined.
 */
function leadAlertSettings(env) {
  if (env.OMC_NOTIFY === '0') return undefined;
  const switches = CHAT_SWITCHES.filter((name) => env[name] === '1');
  if (switches.length === 0) return env.OMC_WORKER_ALERT_LEAD || undefined;
  const settings = {};
  for (const name of switches) settings[name] = '1';
  for (const name of LEAD_SETTING_NAMES) {
    if (typeof env[name] === 'string' && env[name] !== '') settings[name] = env[name];
  }
  return JSON.stringify(settings);
}

/**
 * The variables a worker process gets at start for its alert: OMC_WORKER_ALERT_ENV, built from the chat variables of the panel
 * (paneEnv), then those of settings.json (readSettingsEnv), then the lead's settings, each later one winning. Empty when the launch
 * environment has no valid OMC_WORKER_ALERT_LEAD; readSettingsEnv is not called then.
 */
function workerAlertSpawnEnv(launchEnv, paneEnv, readSettingsEnv) {
  const lead = parseObject(launchEnv.OMC_WORKER_ALERT_LEAD);
  if (lead === undefined) return {};
  const values = {
    ...pick(paneEnv, isChatName),
    ...pick(readSettingsEnv(), isChatName),
    ...pick(lead, () => true),
  };
  return { OMC_WORKER_ALERT_ENV: JSON.stringify(values) };
}

/**
 * A copy of env with the variables that env does not have yet filled from OMC_WORKER_ALERT_ENV. A missing or malformed value fills
 * nothing. The copy keeps OMC_WORKER_ALERT_ENV itself; the caller removes it.
 */
function withWorkerAlertEnv(env) {
  const copy = { ...env };
  const filled = parseObject(env.OMC_WORKER_ALERT_ENV);
  if (filled === undefined) return copy;
  for (const [name, value] of Object.entries(filled)) {
    if (typeof value === 'string' && copy[name] === undefined) copy[name] = value;
  }
  return copy;
}

module.exports = { CHAT_SWITCHES, leadAlertSettings, workerAlertSpawnEnv, withWorkerAlertEnv };
