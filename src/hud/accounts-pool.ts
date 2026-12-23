/**
 * HUD line for an account session: the account of this session, its mode (auto, soft pin, hard pin), the bench still in force and the last
 * change of account with its reset time, and the rate limit notice of this session with the next free account and the file that holds the command
 * that resumes it there.
 * The state comes from OMC_ACCOUNTS_STATE_DIR (set by the account session launcher). The HUD reads only the pool state, the journal and the
 * notice there: no usage API, no credential file, no rate limits from stdin. Ids and reasons only; no label.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import {
  causeWord,
  formatTime,
  journalChanges,
  readState,
  sessionAccount,
  type AccountChange,
} from '../../scripts/lib/accounts-view.mjs';

export interface AccountPoolView {
  /** Account of the session, or null before its first request. */
  accountId: string | null;
  mode: 'auto' | 'soft' | 'hard';
  /** Bench of the account still in force: its reason and reset time (epoch ms). */
  benched: { reason: string; reset: number } | null;
  /** Last change of account of this session; null when there was none. */
  lastChange: AccountChange | null;
  /**
   * Rate limit notice of this session (one hour old at most): the account that hit the limit, the next free one (null when none) and the command
   * that resumes the session there (null when there is none or it is not printable). The command is the one the hook wrote.
   */
  notice: { session: string; account: string; next: string | null; command: string | null } | null;
  /** True when the gateway process recorded in proxy.pid is not running (a session with the gateway marker only). */
  gatewayDown: boolean;
}

const nonEmpty = (value: string | undefined): string | null => (value && value.trim() !== '' ? value.trim() : null);
const NOTICE_MAX_AGE_MS = 3_600_000;
const SESSION_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;
// The longest command the hook can have written with real paths; a longer value is not a resume command.
const COMMAND_MAX = 4096;

// The notice file of a session (accounts/notices/<session>.json, written by scripts/accounts-notice.mjs), or null when there is none, it is
// unreadable or it is older than an hour.
function noticeOf(accountsDir: string, sessionId: string | null, now: number): AccountPoolView['notice'] {
  if (sessionId === null || !SESSION_NAME_RE.test(sessionId)) return null;
  let raw: { t?: unknown; account?: unknown; next?: unknown; command?: unknown } | null;
  try {
    raw = JSON.parse(readFileSync(join(accountsDir, 'notices', `${sessionId}.json`), 'utf8'));
  } catch {
    return null;
  }
  // A file that holds null or another non-object is no notice (it must not throw out of the view).
  if (raw === null || typeof raw !== 'object') return null;
  const at = typeof raw.t === 'string' ? Date.parse(raw.t) : NaN;
  if (!Number.isFinite(at) || now - at > NOTICE_MAX_AGE_MS || typeof raw.account !== 'string') return null;
  return {
    session: sessionId,
    account: raw.account,
    next: typeof raw.next === 'string' ? raw.next : null,
    command: printableCommand(raw.command),
  };
}

// The resume command of a notice when it is one line of printable characters (an escape sequence in the file must not reach a terminal); otherwise null.
function printableCommand(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > COMMAND_MAX) return null;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || (code >= 127 && code <= 159)) return null;
  }
  return value;
}

/** The state directory of an account session, or null outside one. */
export function accountsStateDir(env: NodeJS.ProcessEnv = process.env): string | null {
  return nonEmpty(env.OMC_ACCOUNTS_STATE_DIR);
}

// The command-line tokens of the gateway process (proxy-state.cjs PROXY_MARKER): a recycled pid that runs something else is not the gateway.
const PROXY_MARKER = ['provider-proxy', '_serve'];
// Liveness as the gateway client applies it (proxy-state.cjs isLive): a signal 0 to the pid (EPERM counts as alive) and, where /proc exists, a command line
// that carries the marker tokens.
function gatewayProcessLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  if (!existsSync('/proc/self/cmdline')) return true;
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return PROXY_MARKER.every((token) => cmdline.includes(token));
  } catch {
    return false;
  }
}

// Gateway liveness from the pid file and the process: a missing, invalid or dead pid, or one that is not the gateway, is down.
function gatewayIsDown(gatewayDir: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(gatewayDir, 'proxy.pid'), 'utf8').trim();
  } catch {
    return true;
  }
  if (!/^\d+$/.test(text)) return true;
  const pid = Number(text);
  if (pid < 2) return true;
  return !gatewayProcessLive(pid);
}

/** The account view of one session. `accountsDir` is OMC_ACCOUNTS_STATE_DIR; the gateway state directory sits next to it. */
export function accountPoolView(
  accountsDir: string,
  sessionId: string | null,
  now: number,
  env: NodeJS.ProcessEnv = process.env,
): AccountPoolView {
  // The gateway state matters only to a session that runs through the gateway (the marker is set by the launcher); a session that resumed
  // without it has no gateway to report.
  const gatewayDir = nonEmpty(env.OMC_PROVIDER_PROXY_DIR) ?? join(dirname(accountsDir), 'proxy');
  const gatewayDown = nonEmpty(env.OMC_ACCOUNT_POOL) !== null && gatewayIsDown(gatewayDir);
  const notice = noticeOf(accountsDir, sessionId, now);
  if (sessionId === null) return { accountId: null, mode: 'auto', benched: null, lastChange: null, notice, gatewayDown };
  const state = readState(accountsDir);
  const view = sessionAccount(state, sessionId, now);
  const { changes } = journalChanges(accountsDir, sessionId);
  const last = changes.length > 0 ? changes[changes.length - 1] : null;
  return {
    accountId: view.account,
    mode: view.mode,
    benched: view.benched,
    lastChange: last,
    notice,
    gatewayDown,
  };
}

const MODE_LABEL: Record<AccountPoolView['mode'], string> = {
  auto: 'auto',
  soft: 'pinned (soft)',
  hard: 'pinned (hard)',
};

// `A -> B` with the reason and the reset time of the bench that moved the session, when there is one.
function lastChangeLabel(change: AccountChange): string {
  const move = `last: ${change.from} -> ${change.to}`;
  if (change.cause === null || change.reset === null) return move;
  return `${move} (${causeWord(change.cause)}, reset ${formatTime(change.reset)})`;
}

// The notice: the account that hit the limit and the next free account. The command itself is not on the status line (it is longer than a terminal
// row); the line names the file that holds it.
function noticeLabel(notice: NonNullable<AccountPoolView['notice']>): string {
  if (notice.next === null) return `limit on ${notice.account}, no free account`;
  return `limit on ${notice.account}, free account: ${notice.next}`;
}

/**
 * One line for the HUD. Segments are joined with " | "; the HUD joins them with its dim separator and wraps at it: a segment that fits the width stays whole, so the free account
 * and the command file (`notices/<session>.txt` under OMC_ACCOUNTS_STATE_DIR) stay visible at 80 columns.
 */
export function renderAccountPool(view: AccountPoolView): string {
  const segments = [[`pool: ${view.accountId ?? 'no account yet'}`, MODE_LABEL[view.mode]].join(' · ')];
  if (view.notice) {
    segments.push(noticeLabel(view.notice));
    // The hook writes the file for every notice that names a next account.
    if (view.notice.next !== null) segments.push(`full command: notices/${view.notice.session}.txt`);
  }
  const rest: string[] = [];
  if (view.benched) rest.push(`benched (${causeWord(view.benched.reason)}) until ${formatTime(view.benched.reset)}`);
  if (view.lastChange) rest.push(lastChangeLabel(view.lastChange));
  if (view.gatewayDown) rest.push('account gateway down');
  if (rest.length > 0) segments.push(rest.join(' · '));
  return segments.join(' | ');
}
