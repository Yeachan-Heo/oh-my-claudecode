/**
 * HUD line for an account session: the account of this session, its mode (auto, soft pin, hard pin), the bench still in force and the last
 * change of account with its reset time, and the rate limit notice of this session with the command that resumes it on the next account.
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
   * that resumes the session there. `command` is null when no account is free or when the command is longer than NOTICE_COMMAND_MAX; `file` is the
   * notice file that holds the command.
   */
  notice: { session: string; account: string; next: string | null; command: string | null; file: string } | null;
  /** True when the gateway process recorded in proxy.pid is not running (a session with the gateway marker only). */
  gatewayDown: boolean;
}

const nonEmpty = (value: string | undefined): string | null => (value && value.trim() !== '' ? value.trim() : null);
const NOTICE_MAX_AGE_MS = 3_600_000;
const SESSION_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

// The command of a notice as the HUD shows it: no control characters (an escape sequence in the file must not reach the terminal). A command longer than
// NOTICE_COMMAND_MAX is no command at all: a cut one would resume the session with a broken id, so the HUD names the notice file instead. Null when
// nothing printable is left or the command is too long.
const NOTICE_COMMAND_MAX = 4096;
function printableCommand(text: string): string | null {
  const kept = Array.from(text).filter((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code >= 0x20 && (code < 0x7f || code > 0x9f);
  });
  const clean = kept.join('').trim();
  return clean === '' || clean.length > NOTICE_COMMAND_MAX ? null : clean;
}

// The notice file of a session (accounts/notices/<session>.json, written by scripts/accounts-notice.mjs), or null when there is none, it is
// unreadable or it is older than an hour.
function noticeOf(accountsDir: string, sessionId: string | null, now: number): AccountPoolView['notice'] {
  if (sessionId === null || !SESSION_NAME_RE.test(sessionId)) return null;
  const file = join(accountsDir, 'notices', `${sessionId}.json`);
  let raw: { t?: unknown; account?: unknown; next?: unknown; command?: unknown } | null;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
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
    command: typeof raw.command === 'string' ? printableCommand(raw.command) : null,
    file,
  };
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

// The notice: the account that hit the limit, then the command that resumes this session on the next free account.
function noticeLabel(notice: NonNullable<AccountPoolView['notice']>): string {
  // The command itself goes on its own line (noticeCommandOf): the pool line is truncated to the terminal width and a cut command does not run.
  if (notice.command !== null) return `limit on ${notice.account}, continue with the command printed below`;
  if (notice.next === null) return `limit on ${notice.account}, no free account`;
  // The writer sets no command without a next account, so a next account with no command means the command is too long to show.
  return `limit on ${notice.account}, continue on ${notice.next}: command in ${notice.file}`;
}

/** One line for the HUD. */
export function renderAccountPool(view: AccountPoolView): string {
  const parts = [`pool: ${view.accountId ?? 'no account yet'}`, MODE_LABEL[view.mode]];
  if (view.notice) parts.push(noticeLabel(view.notice));
  if (view.benched) parts.push(`benched (${causeWord(view.benched.reason)}) until ${formatTime(view.benched.reset)}`);
  if (view.lastChange) parts.push(lastChangeLabel(view.lastChange));
  if (view.gatewayDown) parts.push('account gateway down');
  return parts.join(' · ');
}

/** The resume command of the notice, or null. The HUD prints it whole on its own line, never inside the pool line that is truncated to the width. */
export function noticeCommandOf(view: AccountPoolView): string | null {
  return view.notice?.command ?? null;
}
