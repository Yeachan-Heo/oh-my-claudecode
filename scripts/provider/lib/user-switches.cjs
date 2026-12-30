'use strict';
// Switches that the user sets in the env block of settings.json, read by the provider programs that a terminal starts
// (see the callers in scripts/provider: launchers, provider-team, provider-task, provider-proxy and the other commands).
// Claude Code passes that env block to sessions and hooks, not to these programs, so a switch set in the panel never
// reached them. The rules are those of src/cli/settings-env.ts for the omc commands: a value the shell sets wins (also
// an empty one), only the names listed here are read, a value the code that reads the switch does not accept is
// skipped, and project settings files are never read.

const { readFileSync, statSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { configDirOf } = require('./env.cjs');

const isOneOrZero = (value) => value === '1' || value === '0';
const RESCUE_MODE_VALUES = new Set(['off', 'shadow', 'active']);
// The catalog address is used only when it is https (refreshProviderCatalog in lib/model-catalog.cjs).
const isHttpsUrl = (value) => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

// Each name with the test of the values its reader accepts. The test-only variables of the programs (OMC_PROVIDER_API_KEY_FILE,
// OMC_PROVIDER_BASE_URL, OMC_PROVIDER_CLAUDE_BIN, OMC_PROVIDER_MODEL_CATALOG_URL, OMC_PROVIDER_QUOTA_URL) are not here.
const SWITCHES = new Map([
  ['OMC_KIRO', isOneOrZero], // lib/profile.cjs (loadProfile: every program that loads a profile), lib/kiro-credits.cjs
  ['OMC_MOA', isOneOrZero], // provider-proxy.mjs (main), lib/moa.cjs
  ['OMC_PROVIDER_MODEL_CATALOG', isOneOrZero], // lib/model-catalog.cjs (catalogEnabled, startCatalogRefresh in provider-launch.cjs)
  ['OMC_PROVIDER_MODEL_CATALOG_REFRESH', isOneOrZero], // lib/model-catalog.cjs (refreshEnabled)
  ['OMC_PROVIDER_CATALOG_AUTO_UPDATE', isOneOrZero], // lib/model-catalog.cjs (providerRefreshEnabled)
  ['OMC_PROVIDER_CATALOG_URL', isHttpsUrl], // lib/model-catalog.cjs (providerRefreshEnabled, refreshProviderCatalog), provider-catalog.cjs
  ['OMC_PROVIDER_TRANSLATED_MAIN', isOneOrZero], // provider-launch.cjs (the refusal of a translated main session)
  // Rescue modes of lib/hook-rescue.cjs (rescueParams). provider-worker.cjs copies the value into the rescue settings of a worker
  // (rescueEnv: a value in its environment wins over the profile), so a switch set here reaches the workers through the pane environment.
  ['OMC_PROVIDER_RESCUE', (value) => RESCUE_MODE_VALUES.has(value)],
  ['OMC_PROVIDER_DENIAL_NOTICE', isOneOrZero], // lib/task-result.cjs (denialNoticeOn), provider-task-log.cjs (denialNoticeOn)
]);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The env object of the settings.json in dir. A missing file or a file without an env object gives {}. A file that cannot be read, or
// that is not a regular file (a FIFO would block the read), or that is not JSON, is reported with one fixed line, and gives {}.
// The report never carries the file content.
function readUserEnv(path, reportError) {
  let text;
  try {
    if (!statSync(path).isFile()) {
      reportError(`settings.json could not be read: ${path}`);
      return {};
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') reportError(`settings.json could not be read: ${path}`);
    return {};
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    reportError(`settings.json is not valid JSON: ${path}`);
    return {};
  }
  const env = isRecord(data) ? data.env : undefined;
  return isRecord(env) ? env : {};
}

// Sets in `env` each listed switch of the user's settings.json that `env` does not have (the value of `env` wins, also an empty one).
// The config directory is the one of configDirOf: CLAUDE_CONFIG_DIR, otherwise OMC_CLAUDE_CONFIG_DIR, otherwise ~/.claude.
// Call it at the start of a program, before the program reads env.
function loadUserSwitches(env = process.env, { home = homedir(), reportError = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const fileEnv = readUserEnv(join(configDirOf(env, home), 'settings.json'), reportError);
  for (const [name, accepts] of SWITCHES) {
    const value = fileEnv[name];
    if (env[name] !== undefined || typeof value !== 'string' || !accepts(value)) continue;
    env[name] = value;
  }
}

module.exports = { loadUserSwitches };
