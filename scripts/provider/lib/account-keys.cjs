'use strict';
// Key sources of the provider accounts: the key of an account comes from the first of its sources that yields a non-empty
// key (a command that prints it, a file, or a variable of the server environment). Shared by the gateway, which keeps the
// keys in memory, and by the account command, which reads them for the Kiro credits. Failure messages name the source and
// never the key or its path.
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { expandHome } = require('./profile.cjs');

const KEY_COMMAND_TIMEOUT_MS = 10000;

function cleanKey(text) {
  const key = String(text ?? '').trim();
  if (!key) return { error: 'is empty' };
  if (/[\s\u0000-\u001f\u007f]/.test(key)) return { error: 'contains whitespace or control characters' };
  return { key };
}

// First source that yields a non-empty key wins. Failure messages name the source, never the key or its path.
function obtainKey(sources, env) {
  if (sources.none) return { key: null };
  const failures = [];
  if (sources.command) {
    const run = spawnSync(expandHome(sources.command), [], {
      stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: KEY_COMMAND_TIMEOUT_MS, env,
    });
    if (run.error || run.status !== 0) {
      failures.push(`key command ${run.error && run.error.code === 'ETIMEDOUT' ? 'timed out' : 'failed'}`);
    } else {
      const result = cleanKey(run.stdout);
      if (result.key) return { key: result.key };
      failures.push(`key command output ${result.error}`);
    }
  }
  if (sources.file) {
    let content = null;
    try {
      content = readFileSync(expandHome(sources.file), 'utf8');
    } catch {
      failures.push('key file cannot be read');
    }
    if (content !== null) {
      const result = cleanKey(content);
      if (result.key) return { key: result.key };
      failures.push(`key file ${result.error}`);
    }
  }
  if (sources.env) {
    const result = cleanKey(env[sources.env]);
    if (result.key) return { key: result.key };
    failures.push(`key variable ${result.error === 'is empty' ? 'is not set or empty' : result.error}`);
  }
  if (failures.length === 0) failures.push('no key source is configured');
  return { error: `no usable API key: ${failures.join('; ')}` };
}

const keySourcesOf = (key) => ({ command: key.command ?? null, file: key.file ?? null, env: key.env ?? null });

// Keys of the accounts, read once from each account's source: { keys: Map(id -> key), failed: [{ id }] }.
function readAccountKeys(accounts, env) {
  const keys = new Map();
  const failed = [];
  for (const account of accounts) {
    const result = obtainKey(keySourcesOf(account.key), env);
    if (result.key) keys.set(account.id, result.key);
    else failed.push({ id: account.id });
  }
  return { keys, failed };
}

module.exports = { KEY_COMMAND_TIMEOUT_MS, cleanKey, obtainKey, keySourcesOf, readAccountKeys };
