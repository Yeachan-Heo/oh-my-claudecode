/* global process */
// Account pool notices for an account session (OMC_ACCOUNTS_STATE_DIR set by scripts/provider/provider-accounts-launch.cjs). Hooks:
//   Stop, UserPromptSubmit: systemMessage with the account changes of this session that were not shown yet (cursor per session in
//     accounts/cursors/<session>, so each change is shown once). UserPromptSubmit also restarts the account gateway when it is down
//     (OMC_ACCOUNT_POOL set; the port is fixed, so the address in the session stays valid) and says so.
//   Stop: also removes the rate limit notice of the session (the next turn that ends normally clears it).
//   StopFailure: appends one row to accounts/failures.jsonl under the pool lock (worker_id from OMC_ACCOUNTS_WORKER_ID, set for a Claude
//     worker of the pool) and returns only terminalSequence (a desktop notification
//     and a bell, OSC 777 and OSC 9). Claude Code drops every other output of this event. A rate limit in a session without the gateway
//     (no OMC_ACCOUNT_POOL marker, not a Claude pool worker) also writes accounts/notices/<session>.json (and <session>.txt with the command alone) and benches that account for 5 minutes: the next free account and the command that resumes the
//     session there; the terminal sequence then carries that command in a window title (OSC 2).
// Outside an account session (no OMC_ACCOUNTS_STATE_DIR) the script ends at once with no output. Only ids, reasons, error codes and times
// are written or printed: no token, key, key path or label.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changeText, changesOf, cursorAfter, readJournal, readState, sessionAccount, unseenChanges } from './lib/accounts-view.mjs';

const require = createRequire(import.meta.url);
const { mask } = require('./provider/lib/redact.cjs');
const { accountsOf, loadProfile } = require('./provider/lib/profile.cjs');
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
const RESUME_TEXT = 'OMC: account limit reached, the status line names the free account and the file with the resume command';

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

// A notice older than this is not shown (the HUD drops it at the same age), so its file is removed by the next notice write.
const NOTICE_MAX_AGE_MS = 3_600_000;
// The account of a rate limit in a session without the gateway is benched for this long: the hook has no reset time, so the first rung of the worker
// ladder (5 minutes, provider-worker.cjs LIMIT_BENCH_MS) is used. Until the account's own reset is known, the next choice must not offer it.
const NOTICE_BENCH_MS = 5 * 60_000;
const { ACCOUNT_REASONS } = require('./provider/lib/vocab.cjs');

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
  const worker = nonEmpty(env.OMC_ACCOUNTS_WORKER_ID);
  if (worker) row.worker_id = worker.slice(0, WORKER_ID_MAX);
  return row;
}

// The command that resumes a session on an account: the launcher with the profile, the account and the session. It carries no secret.
const quote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;
// The variables the start of the session set for itself (the profiles file and the state directory) travel with the command: a shell that runs it
// later finds the same profile and the same pool state. Windows gets PowerShell syntax; the other shells get the POSIX form.
const quotePowerShell = (text) => `'${String(text).replace(/'/g, "''")}'`;
function resumeCommandOf(profile, account, session, env) {
  const launcher = join(HERE, 'provider', 'provider-accounts-launch.cjs');
  const variables = [['OMC_PROVIDER_PROFILE', profile], ['OMC_PROVIDER_PROFILES_FILE', nonEmpty(env.OMC_PROVIDER_PROFILES_FILE)], ['OMC_PROVIDER_STATE_DIR', nonEmpty(env.OMC_PROVIDER_STATE_DIR)]].filter(([, value]) => value !== null);
  const launch = [process.execPath, launcher].map((path) => (process.platform === 'win32' ? quotePowerShell(path) : quote(path)));
  const tail = ['--resume-on', account, '--session', session];
  if (process.platform === 'win32') {
    return [...variables.map(([name, value]) => `$env:${name} = ${quotePowerShell(value)}`), ['&', ...launch, ...tail].join(' ')].join('; ');
  }
  return [...variables.map(([name, value]) => `${name}=${quote(value)}`), ...launch, ...tail].join(' ');
}

// Removes the notice files older than NOTICE_MAX_AGE_MS, except the one of `keep` (the notice just written).
function sweepNotices(dir, keep) {
  for (const name of readdirSync(dir)) {
    if (name === keep) continue;
    try {
      if (Date.now() - statSync(join(dir, name)).mtimeMs > NOTICE_MAX_AGE_MS) rmSync(join(dir, name), { force: true });
    } catch { /* raced with another session */ }
  }
}

// Writes a notice file with the owner's rights only, by temp file and rename.
function writeOwnerOnly(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

// The notice of a rate limit in a session without the gateway: one row with the account of the session, the next free account of the pool
// (never that account) and the command that resumes the session there; next and command are null when no account is free. Written without the
// pool lock (one file per session, by temp file and rename: the terminal sequence that carries the command must not wait for the lock). The gateway
// moves the requests itself, so the caller writes this only for a session without the gateway.
function writeNotice(accounts, accountsDir, env, session, now) {
  const account = sessionAccount(readState(accountsDir), session, now).account;
  const profileName = nonEmpty(env.OMC_ACCOUNTS_PROFILE);
  let next = null;
  if (profileName) {
    try {
      const { profile } = loadProfile(env, { name: profileName });
      // An account that left the profile is not avoided: the selection would refuse it as an unknown id and the free accounts would go unnamed.
      const avoid = account !== null && accountsOf(profile).some((entry) => entry.id === account) ? [account] : [];
      const pick = accounts.next(profile, env, { session, avoid, now });
      if (pick.ok) next = pick.account;
    } catch {
      // no usable pool for this profile: the notice names no account
    }
  }
  const row = {
    t: new Date(now).toISOString(),
    session_id: session,
    error: 'rate_limit',
    account,
    next,
    command: next === null ? null : resumeCommandOf(profileName, next, session, env),
  };
  const dir = join(accountsDir, 'notices');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The command alone, in <session>.txt, for copying: the status line names this file. It is written before the notice, so a notice that names a
  // command always has its file; a notice without one removes the file of an earlier notice of the session.
  const commandFile = join(dir, `${session}.txt`);
  if (row.command === null) rmSync(commandFile, { force: true });
  else writeOwnerOnly(commandFile, `${row.command}\n`);
  writeOwnerOnly(join(dir, `${session}.json`), `${JSON.stringify(row)}\n`);
  sweepNotices(dir, `${session}.json`);
  return row;
}

// Benches the account of a rate limit notice for NOTICE_BENCH_MS, unless an account-wide bench that lasts as long already stands (a per-model bench does
// not count: the account is offered for the other models). A bench of another reason that ends sooner is replaced; a bench with the same reason that still stands is left as it is. Takes the pool lock, so it runs after the terminal
// sequence is printed.
function benchLimited(accounts, env, notice, session, now) {
  const profileName = nonEmpty(env.OMC_ACCOUNTS_PROFILE);
  if (!profileName || notice.account === null) return;
  const { profile } = loadProfile(env, { name: profileName });
  // An account that left the profile has no bench to write (markFailure refuses an unknown id).
  if (!accountsOf(profile).some((entry) => entry.id === notice.account)) return;
  const found = accounts.status(profile, env, { now }).accounts.find((item) => item.id === notice.account);
  if (found && found.benched.some((bench) => bench.model === null && bench.reset >= now + NOTICE_BENCH_MS)) return;
  accounts.markFailure(profile, env, { session, account: notice.account, reason: ACCOUNT_REASONS.RATE_LIMIT, resetAt: now + NOTICE_BENCH_MS, now });
}

// The terminal sequences of the StopFailure output: OSC 777 (Ghostty, Warp), OSC 9 (iTerm2, WezTerm) and BEL. Without a resume command the
// text is the fixed one; with one, the notification names the free account and the notice file, and the window title (OSC 2) carries the command.
function terminalSequence(command) {
  const text = command === null ? TERMINAL_TEXT : RESUME_TEXT;
  const title = command === null ? '' : `\x1b]2;${command}\x07`;
  const osc777 = `\x1b]777;notify;OMC accounts;${text}\x07`;
  const osc9 = `\x1b]9;${text}\x07`;
  return `${title}${osc777}${osc9}\x07`;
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
    let notice = null;
    // A Claude pool worker (OMC_ACCOUNTS_WORKER_ID) has no user to show a notice to: its rows go to failures.jsonl and provider-worker.cjs resumes it.
    if (data.error === 'rate_limit' && !nonEmpty(env.OMC_ACCOUNT_POOL) && !nonEmpty(env.OMC_ACCOUNTS_WORKER_ID)) {
      try {
        notice = writeNotice(accounts, accountsDir, env, session, now);
      } catch {
        // the terminal sequence goes out without the command
      }
    }
    // The terminal sequence is printed before the lock is taken: the bench and the row wait for the pool lock, which may take longer than the hook timeout.
    process.stdout.write(`${JSON.stringify({ terminalSequence: terminalSequence(notice?.command ?? null) })}\n`);
    if (notice) {
      try {
        benchLimited(accounts, env, notice, session, now);
      } catch {
        // the bench is not written: the next choice may offer the account once more
      }
    }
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
  if (event === 'Stop') {
    rmSync(join(accountsDir, 'notices', `${session}.json`), { force: true });
    rmSync(join(accountsDir, 'notices', `${session}.txt`), { force: true });
  }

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
