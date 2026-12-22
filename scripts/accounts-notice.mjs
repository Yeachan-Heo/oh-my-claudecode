/* global process */
// Account pool notices for an account session (OMC_ACCOUNTS_STATE_DIR set by scripts/provider/provider-accounts-launch.cjs). Hooks:
//   Stop, UserPromptSubmit: systemMessage with the account changes of this session that were not shown yet (cursor per session in
//     accounts/cursors/<session>, so each change is shown once). UserPromptSubmit also restarts the account gateway when it is down
//     (OMC_ACCOUNT_POOL set; the port is fixed, so the address in the session stays valid) and says so.
//   StopFailure: appends one row to accounts/failures.jsonl under the pool lock and returns only terminalSequence (a desktop notification
//     and a bell, OSC 777 and OSC 9). Claude Code drops every other output of this event.
// Outside an account session (no OMC_ACCOUNTS_STATE_DIR) the script ends at once with no output. Only ids, reasons, error codes and times
// are written or printed: no token, key, key path or label.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changeText, changesOf, cursorAfter, readJournal, unseenChanges } from './lib/accounts-view.mjs';

const require = createRequire(import.meta.url);
const { mask } = require('./provider/lib/redact.cjs');
const HERE = dirname(fileURLToPath(import.meta.url));
const GATEWAY_START_MS = 25_000;
// After a failed restart the hook does not start the gateway again for this long: each prompt would otherwise wait for GATEWAY_START_MS.
const GATEWAY_RETRY_MS = 60_000;
const GATEWAY_RESTART_FAILED = 'gateway-restart-failed';
// A cursor write removes the cursors of sessions untouched for this long: their sessions have ended.
const CURSOR_MAX_AGE_MS = 30 * 86_400_000;
const FAILURE_DETAIL_MAX = 500;
const WORKER_ID_MAX = 200;
const ERROR_CODE_RE = /^[a-z_]{1,40}$/;
const CURSOR_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]{8,16}Z$/;
const TERMINAL_TEXT = 'Account session stopped on an API error. Continue after the account reset.';

const nonEmpty = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

// The gateway state directory, as scripts/provider/lib/profile.cjs resolves it: the explicit variable, else the sibling of the accounts directory.
const gatewayDirOf = (env, accountsDir) => (nonEmpty(env.OMC_PROVIDER_PROXY_DIR) ? resolve(env.OMC_PROVIDER_PROXY_DIR) : join(dirname(accountsDir), 'proxy'));

function readCursor(file) {
  try {
    const cursor = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof cursor?.t !== 'string' || !CURSOR_RE.test(cursor.t) || !Number.isSafeInteger(cursor.n) || cursor.n < 1) return null;
    return { t: cursor.t, n: cursor.n };
  } catch {
    return null;
  }
}

function writeCursor(dir, file, cursor) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(cursor)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  sweepCursors(dir, basename(file));
}

// Removes the cursors (and cursor temporaries) older than CURSOR_MAX_AGE_MS, except the one just written.
function sweepCursors(dir, keep) {
  for (const name of readdirSync(dir)) {
    if (name === keep) continue;
    try {
      if (Date.now() - statSync(join(dir, name)).mtimeMs > CURSOR_MAX_AGE_MS) rmSync(join(dir, name), { force: true });
    } catch { /* raced with another session */ }
  }
}

const GATEWAY_DOWN_TEXT = 'The account gateway is not running and could not be restarted.';
// True when the last restart failed less than GATEWAY_RETRY_MS ago (the stamp file is written by the failed start).
const recentRestartFailure = (stamp, now) => { try { return now - statSync(stamp).mtimeMs < GATEWAY_RETRY_MS; } catch { return false; } };

// Starts the gateway with the profile of the session. provider-proxy.mjs start is idempotent and keeps the fixed port.
function startGateway(env) {
  const profile = nonEmpty(env.OMC_ACCOUNTS_PROFILE);
  if (!profile) return false;
  const started = spawnSync(process.execPath, [join(HERE, 'provider', 'provider-proxy.mjs'), 'start', '--profile', profile], {
    env,
    stdio: 'ignore',
    timeout: GATEWAY_START_MS,
  });
  return started.status === 0;
}

function failureRow(data, env, session, now) {
  const code = typeof data.error === 'string' && ERROR_CODE_RE.test(data.error) ? data.error : 'unknown';
  const row = {
    t: new Date(now).toISOString(),
    session_id: session,
    error: code,
    error_details: mask(String(data.error_details ?? '')).slice(0, FAILURE_DETAIL_MAX),
  };
  const worker = nonEmpty(env.OMC_TEAM_WORKER);
  if (worker) row.worker_id = worker.slice(0, WORKER_ID_MAX);
  return row;
}

// The terminal sequences of the StopFailure output: OSC 777 (Ghostty, Warp), OSC 9 (iTerm2, WezTerm) and BEL. The text is fixed.
function terminalSequence() {
  const osc777 = `\x1b]777;notify;OMC accounts;${TERMINAL_TEXT}\x07`;
  const osc9 = `\x1b]9;${TERMINAL_TEXT}\x07`;
  return `${osc777}${osc9}\x07`;
}

function main() {
  const env = process.env;
  const accountsDir = nonEmpty(env.OMC_ACCOUNTS_STATE_DIR);
  if (!accountsDir) return;
  let data;
  try {
    data = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  if (!data || typeof data !== 'object') return;
  const accounts = require('./provider/lib/accounts.cjs');
  const session = accounts.sessionName(data.session_id);
  if (!session) return;
  const event = data.hook_event_name;
  const now = Date.now();

  if (event === 'StopFailure') {
    const row = failureRow(data, env, session, now);
    // The notice is printed first: the row waits for the pool lock, which may take longer than the hook timeout.
    process.stdout.write(`${JSON.stringify({ terminalSequence: terminalSequence() })}\n`);
    try {
      accounts.withAccountsLock(accountsDir, () => {
        accounts.appendFailure(accountsDir, row);
        return true;
      });
    } catch {
      // the terminal notice does not depend on the row
    }
    return;
  }
  if (event !== 'Stop' && event !== 'UserPromptSubmit') return;

  const lines = [];
  if (event === 'UserPromptSubmit' && nonEmpty(env.OMC_ACCOUNT_POOL)) {
    const { readClient } = require('./provider/lib/proxy-state.cjs');
    const dir = gatewayDirOf(env, accountsDir);
    if (!readClient(dir)) {
      const stamp = join(accountsDir, GATEWAY_RESTART_FAILED);
      if (recentRestartFailure(stamp, now)) {
        lines.push(GATEWAY_DOWN_TEXT);
      } else {
        const restarted = startGateway(env) && readClient(dir) !== null;
        try {
          if (restarted) rmSync(stamp, { force: true });
          else writeFileSync(stamp, `${new Date(now).toISOString()}\n`, { mode: 0o600 });
        } catch { /* the next prompt may try again */ }
        lines.push(restarted ? 'The account gateway was restarted.' : GATEWAY_DOWN_TEXT);
      }
    }
  }

  const changes = changesOf(readJournal(accountsDir), session);
  const cursorDir = join(accountsDir, 'cursors');
  const cursorFile = join(cursorDir, session);
  const cursor = readCursor(cursorFile);
  // No cursor: the session's cursor was never written or was swept. A cursor is swept only when its file is older than CURSOR_MAX_AGE_MS, and a
  // cursor is written with the change it names, so every change older than that window was shown before the sweep: only the window is unseen.
  const unseen = cursor ? changes : changes.filter((change) => Date.parse(change.t) > now - CURSOR_MAX_AGE_MS);
  for (const change of unseenChanges(unseen, cursor)) lines.push(changeText(change));
  // The notice is printed before the cursor is written: a cursor that cannot be written makes the change show again, it does not hide the notice.
  if (lines.length > 0) process.stdout.write(`${JSON.stringify({ continue: true, systemMessage: lines.join('\n') })}\n`);
  const next = cursorAfter(changes);
  if (next && (!cursor || cursor.t !== next.t || cursor.n !== next.n)) {
    try { writeCursor(cursorDir, cursorFile, next); } catch { /* the change may be shown again */ }
  }
}

main();
