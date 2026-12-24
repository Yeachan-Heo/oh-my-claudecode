'use strict';
// Runs a user-configured secret command and reads its KEY=VALUE output.
// Shared by the provider key helper (key command) and the notification secrets helper.
// The command runs as argv without a shell, with stdin closed and stderr dropped, under a time limit
// and an output limit. Callers get the exit status and signal only, never the command's stderr.

const { spawnSync } = require('node:child_process');

const MAX_OUTPUT_BYTES = 1024 * 1024;

// argv[0] is the program, the rest are its arguments. The child gets `env` when given, else this process's environment.
// Returns { ok, stdout, status, signal, timedOut }.
function runSecretCommand(argv, timeoutMs, env) {
  const run = spawnSync(argv[0], argv.slice(1), {
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_OUTPUT_BYTES,
    windowsHide: true,
    env,
  });
  return {
    ok: !run.error && run.status === 0,
    stdout: run.stdout ?? '',
    status: run.status,
    signal: run.signal,
    timedOut: run.error?.code === 'ETIMEDOUT',
  };
}

// A quoted value keeps its inside verbatim. An unquoted value drops an inline "# comment" and surrounding spaces.
// Nothing is expanded. A value that is only spaces counts as absent.
function parseValue(rest) {
  const quote = rest[0];
  if ((quote === '"' || quote === "'") && rest.length >= 2 && rest.endsWith(quote)) {
    return rest.slice(1, -1);
  }
  // A quoted value followed by an inline comment: the value is what sits between the two quotes.
  if (quote === '"' || quote === "'") {
    const close = rest.indexOf(quote, 1);
    if (close > 0 && /^\s+#/.test(rest.slice(close + 1))) {
      return rest.slice(1, close);
    }
  }
  return rest.replace(/\s+#.*$/, '').trim();
}

// Reads lines of the form KEY=VALUE (an optional leading "export " is allowed). Comments and malformed lines are skipped.
function readEnvLines(text) {
  const values = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    const value = parseValue(match[2]);
    if (value.trim() === '') continue;
    values[match[1]] = value;
  }
  return values;
}

module.exports = { MAX_OUTPUT_BYTES, readEnvLines, runSecretCommand };
