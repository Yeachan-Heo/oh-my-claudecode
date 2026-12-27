/**
 * Notification event ledger (opt-in: OMC_EVENT_LEDGER=1).
 *
 * Append-only log of public notification metadata, written after the
 * dispatcher accepts the notification, so a failed delivery leaves no record and
 * its retry is sent again. The record field set is closed: no message text and no
 * raw payload is ever stored. `keywords` are the lowercase words of `reason`,
 * `activeMode` and `agentType`; callers pass short codes there. A record whose key
 * is already in the day segment is not appended and suppresses the notification.
 * Appends and compaction are serialised by file locks because several hook
 * processes call notify at the same time. Raw segments older than seven days are
 * compacted into per-session summaries, and summaries older than ninety days are
 * deleted.
 *
 * Source: clawhip docs/event-ledger.md (MIT). Idea and bounds only.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { getGlobalOmcStatePath } from "../utils/paths.js";
import { withFileLock, withFileLockSync } from "../lib/file-lock.js";
import { atomicWriteFileSync } from "../lib/atomic-write.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const RECORD_FIELDS = ["v", "id", "key", "event", "ts", "source", "session", "project", "keywords"];
const REJECTED_FIELDS = ["raw", "rawPayload", "retainRaw", "storeRaw"];
const SOURCE = "notify";
const MAX_RECORD_BYTES = 8192;
const MAX_KEYWORDS = 16;
const MAX_KEYWORD_BYTES = 48;
const MAX_SUMMARY_IDS = 64;
const RAW_RETENTION_MS = 7 * DAY_MS;
const SUMMARY_RETENTION_MS = 90 * DAY_MS;
const COMPACTION_INTERVAL_MS = 60 * 60 * 1000;
const MAX_RECORDS_PER_COMPACTION = 5000;
const DEFAULT_QUERY_LIMIT = 50;
const MAX_QUERY_RESULTS = 200;
const LOCK_OPTIONS = { timeoutMs: 10_000, retryDelayMs: 10 };
const SEGMENT_NAME = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const KEY_SHAPE = /^[0-9a-f]{64}$/;
const KEYWORD_SHAPE = /^[a-z0-9-]+$/;

export interface LedgerRecord {
  v: 1;
  id: string;
  key: string;
  event: string;
  ts: string;
  source: string;
  session: string;
  project: string | null;
  keywords: string[];
}

interface SummaryRow {
  day: string;
  project: string | null;
  session: string;
  count: number;
  first: string;
  last: string;
  keywords: string[];
  ids: string[];
}

export type LedgerInput = Record<string, unknown>;
export type AppendOutcome = "appended" | "duplicate";

export interface LedgerQuery {
  project?: string;
  sessionId?: string;
  event?: string;
  since?: string;
  until?: string;
  keywords?: string[];
  limit?: number;
}

export interface LedgerVerifyError {
  file: string;
  line?: number;
  message: string;
}

export interface LedgerVerifyResult {
  ok: boolean;
  errors: LedgerVerifyError[];
}

export interface CompactionResult {
  ran: boolean;
  compacted: number;
  expired: number;
}

function ledgerRoot(): string {
  return getGlobalOmcStatePath("event-ledger");
}

function rawDir(): string {
  return join(ledgerRoot(), "raw");
}

function summaryDir(): string {
  return join(ledgerRoot(), "summaries");
}

/** UTC calendar day of an ISO timestamp, the same day that names the segment. */
function dayOf(ts: string | number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function assertClosedInput(data: LedgerInput): void {
  for (const field of REJECTED_FIELDS) {
    if (data[field] !== undefined) {
      throw new Error(`event ledger rejects field: ${field}`);
    }
  }
}

function keywordsFrom(values: unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const word of value.toLowerCase().split(/[^a-z0-9-]+/)) {
      if (word === "" || Buffer.byteLength(word) > MAX_KEYWORD_BYTES || out.includes(word)) continue;
      out.push(word);
      if (out.length === MAX_KEYWORDS) return out;
    }
  }
  return out;
}

function buildRecord(event: string, data: LedgerInput): LedgerRecord {
  if (typeof data.sessionId !== "string" || data.sessionId === "") {
    throw new Error("event ledger requires sessionId");
  }
  const session = data.sessionId;
  const ts = new Date(typeof data.timestamp === "string" ? data.timestamp : Date.now()).toISOString();
  const eventId = typeof data.eventId === "string" && data.eventId !== "" ? data.eventId : null;
  const key = sha256(eventId !== null ? `${event}|${session}|${eventId}` : `${event}|${session}|${ts}`);
  const project =
    typeof data.projectName === "string"
      ? data.projectName
      : typeof data.projectPath === "string"
        ? basename(data.projectPath)
        : null;
  return {
    v: 1,
    id: randomUUID(),
    key,
    event,
    ts,
    source: SOURCE,
    session,
    project,
    keywords: keywordsFrom([data.activeMode, data.agentType, data.reason]),
  };
}

function segmentNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => SEGMENT_NAME.test(name))
    .sort();
}

function dayFromName(name: string): string {
  return (SEGMENT_NAME.exec(name) as RegExpExecArray)[1];
}

function readText(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function readLines(file: string): string[] {
  return readText(file)
    .split("\n")
    .filter((line) => line !== "");
}

/**
 * Records of a segment text. A line that is not a JSON object (a torn write from a
 * crash) is skipped, so it neither blocks appends nor suppresses a notification;
 * `verifyLedger` still reports it.
 */
function parseRecords(text: string): LedgerRecord[] {
  const records: LedgerRecord[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed === "object" && parsed !== null) records.push(parsed as LedgerRecord);
  }
  return records;
}

function readRecords(file: string): LedgerRecord[] {
  return parseRecords(readText(file));
}

/**
 * Append one notification event. Resolves "appended" after the line is
 * fsynced, "duplicate" when the key is already in the day segment, and
 * rejects (writing nothing) on a forbidden field, an oversized record or any
 * I/O error.
 */
export async function appendEvent(event: string, data: LedgerInput): Promise<AppendOutcome> {
  return appendRecord(prepareLedgerRecord(event, data));
}

/**
 * Validate an event and build its record. Writes nothing; throws on a forbidden
 * field, a missing session or an oversized record.
 */
export function prepareLedgerRecord(event: string, data: LedgerInput): LedgerRecord {
  assertClosedInput(data);
  const record = buildRecord(event, data);
  if (Buffer.byteLength(`${JSON.stringify(record)}\n`) > MAX_RECORD_BYTES) {
    throw new Error(`event ledger record exceeds ${MAX_RECORD_BYTES} bytes`);
  }
  return record;
}

/**
 * True when the day segment of the record already holds its key. A read error counts
 * as not recorded, so the notification is sent. The check is not held across the send:
 * it suppresses sequential retries only, not two concurrent calls with the same key.
 */
export function isLedgerRecorded(record: LedgerRecord): boolean {
  try {
    return readRecords(join(rawDir(), `events-${dayOf(record.ts)}.jsonl`))
      .some((existing) => existing.key === record.key);
  } catch {
    return false;
  }
}

/**
 * Append a prepared record. Resolves "appended" after the line is fsynced and
 * "duplicate" when the key is already in the day segment; rejects on any I/O error.
 */
export async function appendRecord(record: LedgerRecord): Promise<AppendOutcome> {
  const file = join(rawDir(), `events-${dayOf(record.ts)}.jsonl`);
  mkdirSync(rawDir(), { recursive: true });
  return withFileLock(
    join(ledgerRoot(), ".append.lock"),
    (): AppendOutcome => {
      const text = readText(file);
      if (parseRecords(text).some((existing) => existing.key === record.key)) return "duplicate";
      // A torn line left by a crash has no newline: this record starts on a line of its own.
      const data = `${text !== "" && !text.endsWith("\n") ? "\n" : ""}${JSON.stringify(record)}\n`;
      const fd = openSync(file, "a", 0o600);
      try {
        if (writeSync(fd, data) !== Buffer.byteLength(data)) {
          throw new Error("event ledger short write");
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return "appended";
    },
    LOCK_OPTIONS,
  );
}

/**
 * Whether the record that appendEvent would write for this event and data is
 * already in its day segment. Writes nothing.
 */
export function hasLedgerRecord(event: string, data: LedgerInput): boolean {
  const record = buildRecord(event, data);
  return readRecords(join(rawDir(), `events-${dayOf(record.ts)}.jsonl`)).some((existing) => existing.key === record.key);
}

/** Query raw segments, newest first. Returns at most 200 records. */
export function queryLedger(query: LedgerQuery): LedgerRecord[] {
  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_QUERY_LIMIT), MAX_QUERY_RESULTS);
  const since = query.since !== undefined ? Date.parse(query.since) : -Infinity;
  const until = query.until !== undefined ? Date.parse(query.until) : Infinity;
  if (Number.isNaN(since) || Number.isNaN(until)) {
    throw new Error("event ledger time bound is not a date");
  }
  const matches = (record: LedgerRecord): boolean => {
    const at = Date.parse(record.ts);
    if (query.project !== undefined && record.project !== query.project) return false;
    if (query.sessionId !== undefined && record.session !== query.sessionId) return false;
    if (query.event !== undefined && record.event !== query.event) return false;
    if (at < since || at > until) return false;
    return (query.keywords ?? []).every((word) => record.keywords.includes(word));
  };
  const out: LedgerRecord[] = [];
  const files = segmentNames(rawDir()).reverse();
  for (const name of files) {
    const records = readRecords(join(rawDir(), name));
    for (let i = records.length - 1; i >= 0; i--) {
      if (!matches(records[i])) continue;
      out.push(records[i]);
      if (out.length === limit) return out;
    }
  }
  return out;
}

function toRow(day: string, record: LedgerRecord): SummaryRow {
  return {
    day,
    project: record.project,
    session: record.session,
    count: 1,
    first: record.ts,
    last: record.ts,
    keywords: record.keywords,
    ids: [record.id],
  };
}

/** Merge rows of one day that share a project and session. */
function mergeRows(rows: SummaryRow[]): SummaryRow[] {
  const groups = new Map<string, SummaryRow>();
  for (const row of rows) {
    const groupKey = JSON.stringify([row.project, row.session]);
    const current = groups.get(groupKey);
    if (current === undefined) {
      groups.set(groupKey, { ...row, keywords: [...row.keywords], ids: [...row.ids] });
      continue;
    }
    current.count += row.count;
    if (row.first < current.first) current.first = row.first;
    if (row.last > current.last) current.last = row.last;
    for (const word of row.keywords) {
      if (current.keywords.length < MAX_KEYWORDS && !current.keywords.includes(word)) {
        current.keywords.push(word);
      }
    }
    for (const id of row.ids) {
      if (current.ids.length < MAX_SUMMARY_IDS) current.ids.push(id);
    }
  }
  return [...groups.values()];
}

function readSummaryRows(file: string): SummaryRow[] {
  return readLines(file).map((line) => JSON.parse(line) as SummaryRow);
}

function readLastCompaction(statePath: string): number | null {
  if (!existsSync(statePath)) return null;
  try {
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { lastRunAt?: unknown };
    return typeof state.lastRunAt === "number" ? state.lastRunAt : null;
  } catch {
    return null;
  }
}

/**
 * Compact raw segments older than seven days into summaries, at most once an
 * hour and at most 5000 records per pass. Summaries older than ninety days are
 * deleted. A raw segment is removed only after its summary is written.
 */
export function compactLedger(nowMs: number = Date.now()): CompactionResult {
  const root = ledgerRoot();
  if (!existsSync(root)) return { ran: false, compacted: 0, expired: 0 };
  // Serialised: several hook processes may call notify in the same hour.
  return withFileLockSync(join(root, ".compact.lock"), () => compactUnderLock(nowMs), LOCK_OPTIONS);
}

function compactUnderLock(nowMs: number): CompactionResult {
  const root = ledgerRoot();
  const statePath = join(root, "compaction.json");
  const last = readLastCompaction(statePath);
  if (last !== null && nowMs - last < COMPACTION_INTERVAL_MS) {
    return { ran: false, compacted: 0, expired: 0 };
  }

  const retainBefore = dayOf(nowMs - RAW_RETENTION_MS);
  let processed = 0;
  let compacted = 0;
  for (const name of segmentNames(rawDir())) {
    const day = dayFromName(name);
    if (day >= retainBefore) break;
    const file = join(rawDir(), name);
    const records = readRecords(file);
    if (processed > 0 && processed + records.length > MAX_RECORDS_PER_COMPACTION) break;
    if (records.length > 0) {
      mkdirSync(summaryDir(), { recursive: true });
      const target = join(summaryDir(), name);
      const existing = existsSync(target) ? readSummaryRows(target) : [];
      const rows = mergeRows([...existing, ...records.map((record) => toRow(day, record))]);
      atomicWriteFileSync(target, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    }
    unlinkSync(file);
    processed += records.length;
    compacted++;
  }

  const expireBefore = dayOf(nowMs - SUMMARY_RETENTION_MS);
  let expired = 0;
  for (const name of segmentNames(summaryDir())) {
    if (dayFromName(name) < expireBefore) {
      unlinkSync(join(summaryDir(), name));
      expired++;
    }
  }

  atomicWriteFileSync(statePath, JSON.stringify({ lastRunAt: nowMs }));
  return { ran: true, compacted, expired };
}

function recordProblem(value: unknown, day: string): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "record is not an object";
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== [...RECORD_FIELDS].sort().join(",")) {
    return "field set differs from the closed list";
  }
  if (record.v !== 1) return "unknown schema version";
  if (typeof record.key !== "string" || !KEY_SHAPE.test(record.key)) {
    return "key is not a sha256 digest";
  }
  if (
    typeof record.id !== "string" ||
    typeof record.event !== "string" ||
    typeof record.source !== "string" ||
    typeof record.session !== "string"
  ) {
    return "string field has the wrong type";
  }
  if (typeof record.ts !== "string" || Number.isNaN(Date.parse(record.ts))) {
    return "ts is not a date";
  }
  if (dayOf(record.ts) !== day) return "ts does not match the segment day";
  if (record.project !== null && typeof record.project !== "string") {
    return "project has the wrong type";
  }
  if (!Array.isArray(record.keywords) || record.keywords.length > MAX_KEYWORDS) {
    return "keywords are out of bounds";
  }
  for (const word of record.keywords) {
    if (
      typeof word !== "string" ||
      Buffer.byteLength(word) > MAX_KEYWORD_BYTES ||
      !KEYWORD_SHAPE.test(word)
    ) {
      return "keyword is out of bounds";
    }
  }
  return null;
}

/**
 * Check raw segments: closed field set, key shape, UTC day against the file
 * name, field bounds and duplicate keys. Messages name the field, never its
 * value.
 */
export function verifyLedger(): LedgerVerifyResult {
  const errors: LedgerVerifyError[] = [];
  for (const name of segmentNames(rawDir())) {
    const day = dayFromName(name);
    const seen = new Set<string>();
    readLines(join(rawDir(), name)).forEach((line, index) => {
      const fail = (message: string): void => {
        errors.push({ file: name, line: index + 1, message });
      };
      if (Buffer.byteLength(line) + 1 > MAX_RECORD_BYTES) return fail("record exceeds byte bound");
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return fail("line is not JSON");
      }
      const problem = recordProblem(parsed, day);
      if (problem !== null) return fail(problem);
      const key = (parsed as LedgerRecord).key;
      if (seen.has(key)) return fail("duplicate key");
      seen.add(key);
    });
  }
  return { ok: errors.length === 0, errors };
}

/** Counts for `omc ledger status`. Contains no record content. */
export function ledgerStatus(): {
  rawSegments: number;
  rawRecords: number;
  summarySegments: number;
  lastCompactionAt: string | null;
} {
  const rawFiles = segmentNames(rawDir());
  const rawRecords = rawFiles.reduce((sum, name) => sum + readLines(join(rawDir(), name)).length, 0);
  const last = readLastCompaction(join(ledgerRoot(), "compaction.json"));
  return {
    rawSegments: rawFiles.length,
    rawRecords,
    summarySegments: segmentNames(summaryDir()).length,
    lastCompactionAt: last === null ? null : new Date(last).toISOString(),
  };
}
