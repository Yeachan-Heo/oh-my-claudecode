// Reads what the account pool writes (scripts/provider/lib/accounts.cjs) in one state directory: the state file and the journal. The
// account notices (scripts/accounts-notice.mjs) and the HUD use the same reading. Ids, reasons and times only: nothing here reads a key,
// a token or a credential file, and no label is produced.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';

const STATE_FILE = 'state.json';
const JOURNAL_FILE = 'journal.jsonl';
// The HUD reads the end of the current journal only: this many bytes (see journalChanges).
const JOURNAL_WINDOW_BYTES = 256 * 1024;
// Journal reasons that name no account change and no bench: pins, leases and releases are session bookkeeping.
const BOOKKEEPING = new Set(['pin', 'unpin', 'lease', 'release']);
// Bench reasons in words for the notice. Keys are the reasons of scripts/provider/lib/vocab.cjs ACCOUNT_REASONS and the failure reasons.
const CAUSE_WORDS = {
  retry_after: 'limit',
  body_pattern: 'limit',
  unified_rejected: 'limit',
  throttle_limit: 'limit',
  rate_limit: 'limit',
  billing: 'billing',
  forbidden: 'forbidden',
  auth_rejected: 'auth rejected',
};

const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (object, key) => isPlain(object) && Object.prototype.hasOwnProperty.call(object, key);

// The state file as an object, or null when it is missing or unreadable (the pool has no state yet, or it is being replaced).
export function readState(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8'));
    return isPlain(raw) ? raw : null;
  } catch {
    return null;
  }
}

// The rows of journal text, one JSON object per line; a torn line is skipped.
function parseRows(text, rows) {
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (isPlain(row)) rows.push(row);
    } catch {
      // a partly written line
    }
  }
  return rows;
}

// Journal rows, oldest first: the rotated file, then the current one. A torn last line is skipped.
export function readJournal(dir) {
  const rows = [];
  for (const name of [`${JOURNAL_FILE}.1`, JOURNAL_FILE]) {
    let text;
    try {
      text = readFileSync(join(dir, name), 'utf8');
    } catch {
      continue;
    }
    parseRows(text, rows);
  }
  return rows;
}

// The rows of the last JOURNAL_WINDOW_BYTES of one journal file, and whether that window is the whole file. A window that starts inside the file
// drops its first line, which may be cut.
function readJournalWindow(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch {
    return { rows: [], whole: true };
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - JOURNAL_WINDOW_BYTES);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      const cut = text.indexOf('\n');
      text = cut < 0 ? '' : text.slice(cut + 1);
    }
    return { rows: parseRows(text, []), whole: start === 0 };
  } finally {
    closeSync(fd);
  }
}

// A row that moves a session from one account to another.
const isChange = (row) => row.from != null && row.to != null && row.from !== row.to && !BOOKKEEPING.has(row.reason);
// A row that benches an account (or one of its models): it names the account in `from` and has no `to`.
const isBench = (row) => row.from != null && row.to == null && !BOOKKEEPING.has(row.reason);

// The bench that moved a session away from its account: the newest bench of that account, among the benches before the change, that still lasts at the
// change. `benches` holds the benches of one account in journal order.
function causeOf(benches, row) {
  const at = Date.parse(row.t);
  for (let i = benches.length - 1; i >= 0; i -= 1) {
    if (Number(benches[i].reset) > at) return benches[i];
  }
  return null;
}

// The account changes of one session, oldest first: { t, from, to, reason, cause, reset }. `cause` is the reason of the bench that moved
// the session (see causeWord), `reset` the time that bench ends (epoch ms); both null when no bench was in force (a pin coming back).
// One pass over the rows: the benches are collected by account as they come, so each change looks only at the benches of its own account.
export function changesOf(rows, session) {
  const changes = [];
  const benches = new Map();
  for (const row of rows) {
    if (isBench(row)) {
      const list = benches.get(row.from) ?? [];
      list.push(row);
      benches.set(row.from, list);
      continue;
    }
    if (row.session !== session || !isChange(row)) continue;
    const cause = causeOf(benches.get(row.from) ?? [], row);
    changes.push({
      t: String(row.t),
      from: row.from,
      to: row.to,
      reason: row.reason,
      cause: cause ? cause.reason : null,
      reset: cause ? Number(cause.reset) : null,
    });
  }
  return changes;
}

// The changes of one session as the HUD reads them, from the end of the journal: { changes, fullRead }. The window is the last JOURNAL_WINDOW_BYTES of
// the current file. The HUD shows only the last change and its bench, and the window decides them when it holds a change of the session whose bench is
// found in it (the newest bench in the window is the newest in the whole journal too); otherwise the full read runs (the rotated file and the whole file).
export function journalChanges(dir, session) {
  const current = readJournalWindow(join(dir, JOURNAL_FILE));
  const windowed = changesOf(current.rows, session);
  const last = windowed.length > 0 ? windowed[windowed.length - 1] : null;
  const whole = current.whole && !existsSync(join(dir, `${JOURNAL_FILE}.1`));
  if (last !== null && (whole || last.cause !== null)) return { changes: windowed, fullRead: false };
  return { changes: changesOf(readJournal(dir), session), fullRead: true };
}

// Local date and time, minute precision: YYYY-MM-DD HH:MM.
export function formatTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// A bench reason in words: 'limit' for the quota benches, the reason itself for the others.
export function causeWord(reason) {
  return CAUSE_WORDS[reason] ?? reason;
}

// One line about a change, with ids only: "account changed from A to B, reason: limit, reset: <time>".
export function changeText(change) {
  const head = `account changed from ${change.from} to ${change.to}`;
  if (change.cause === null) return change.reason === 'pinned' ? `${head} (back to the pinned account)` : head;
  return `${head}, reason: ${causeWord(change.cause)}, reset: ${formatTime(change.reset)}`;
}

// Cursor of a session's notices: the time of the last change shown and how many changes with that time were shown.
// Times are ISO strings of a fixed width, so they compare as text.
export function cursorAfter(changes) {
  if (changes.length === 0) return null;
  const last = changes[changes.length - 1].t;
  return { t: last, n: changes.filter((change) => change.t === last).length };
}

// The changes not shown yet, given the cursor (null: none shown yet, so all of them are new).
export function unseenChanges(changes, cursor) {
  if (!cursor) return changes;
  const fresh = [];
  let shown = 0;
  for (const change of changes) {
    if (change.t < cursor.t) continue;
    if (change.t === cursor.t) {
      shown += 1;
      if (shown <= cursor.n) continue;
    }
    fresh.push(change);
  }
  return fresh;
}

// The pool view of one session from the state: the account, the mode (auto, soft pin, hard pin) and the account bench still in force.
export function sessionAccount(state, session, now) {
  const entry = hasOwn(state?.sessions, session) ? state.sessions[session] : null;
  const account = entry && typeof entry.account === 'string' ? entry.account : null;
  // The pin that applies is the session's own, else the global pin of the pool: the gateway applies the same order (entry?.pin ?? state.globalPin).
  const pin = entry && isPlain(entry.pin) ? entry.pin : isPlain(state?.globalPin) ? state.globalPin : null;
  const mode = pin === null ? 'auto' : pin.strict === true ? 'hard' : 'soft';
  const bench = account !== null && isPlain(state?.bench?.accounts) && hasOwn(state.bench.accounts, account)
    ? state.bench.accounts[account]
    : null;
  const benched = isPlain(bench) && Number(bench.until) > now ? { reason: String(bench.reason), reset: Number(bench.until) } : null;
  return { account, mode, benched };
}
