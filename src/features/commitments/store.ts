/**
 * Commitment ledger behind OMC_FOLLOW_THROUGH=1: the owner's promises from authorized private conversations.
 *
 * The profile follows loopx docs/product/use-cases/office-operations/personal-follow-through.md (Apache-2.0): the
 * owner is recognised by platform id, quoted promises and other people's commitments are never promoted, a
 * source is never proposed twice, and a rejected source stays rejected. The ledger is its own file because a
 * commitment outlives a session, while the task list is per session.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getGlobalOmcStateRoot } from "../../utils/paths.js";
import { stripPrivate } from "../../../scripts/lib/private-tags.mjs";
import { loadSecretLiterals, maskStoredSecretsIn } from "../../../scripts/lib/secret-literals.mjs";
import { redactSecrets } from "../../hooks/memory-recall/gate.js";

/** Exit codes shared by the CLI and the ledger. 0 is success; 1 means the switch is off (CLI only). */
export const EXIT_REFUSED = 2;
export const EXIT_INTAKE_PAUSED = 3;
/** The change was saved, but the confirmation to the source chat did not reach it. */
export const EXIT_REPLY_NOT_DELIVERED = 4;

export const SOURCE_CHANNELS = ["tg", "dc", "sl", "lk"] as const;
export type SourceChannel = (typeof SOURCE_CHANNELS)[number];

export type CommitmentStatus = "proposed" | "open" | "done" | "rejected" | "paused";

export interface SourceRef {
  channel: SourceChannel;
  chat: string;
  messageId: string;
}

export interface Revision {
  at: string;
  action: "propose" | "correct" | "accept" | "reject" | "pause" | "resume" | "done";
  text: string;
  due: string | null;
  status: CommitmentStatus;
}

export interface Commitment {
  id: string;
  text: string;
  due: string | null;
  tz: string;
  sourceRef: SourceRef;
  status: CommitmentStatus;
  revisions: Revision[];
}

export interface Store {
  version: 1;
  intakePaused: boolean;
  /** Last inbox row consumed by `scan` or `batch`; rows at or below it are not read again. */
  inboxCursor: number;
  commitments: Commitment[];
}

/** `followThrough` of .omc-config.json: the owner's platform id and the chats that may be read. */
export interface FollowThroughPolicy {
  ownerId?: string;
  /** Chat references in the form `<channel>:<chat>`, e.g. `tg:1`. */
  sources: string[];
}

export class CommitmentError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = "CommitmentError";
    this.exitCode = exitCode;
  }
}

const MAX_TEXT_CHARS = 500;
const SOURCE_PATTERN = /^(tg|dc|sl|lk):([^:\s]+):([^:\s]+)$/;
const CHAT_PATTERN = /^(tg|dc|sl|lk):[^:\s]+$/;

/** True only when OMC_FOLLOW_THROUGH is exactly "1". Default off. */
export function followThroughEnabled(): boolean {
  return process.env.OMC_FOLLOW_THROUGH === "1";
}

export function commitmentsPath(): string {
  return join(getGlobalOmcStateRoot(), "commitments.json");
}

export function emptyStore(): Store {
  return { version: 1, intakePaused: false, inboxCursor: 0, commitments: [] };
}

export function loadStore(path: string): Store {
  if (!existsSync(path)) return emptyStore();
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
  if (parsed.version !== 1 || !Array.isArray(parsed.commitments)) {
    throw new CommitmentError(`unsupported commitments file at ${path}`, EXIT_REFUSED);
  }
  return {
    version: 1,
    intakePaused: parsed.intakePaused === true,
    inboxCursor: typeof parsed.inboxCursor === "number" ? parsed.inboxCursor : 0,
    commitments: parsed.commitments,
  };
}

/**
 * Writes the ledger through a temporary file, so a crash leaves the previous version, with mode 0600. The temporary
 * name is unique per write, so two writers never share one file.
 */
export function saveStore(path: string, store: Store): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export function parseSourceRef(raw: string): SourceRef {
  const match = SOURCE_PATTERN.exec(raw);
  if (!match) {
    throw new CommitmentError(`source must look like tg:<chat>:<message>, got "${raw}"`, EXIT_REFUSED);
  }
  return { channel: match[1] as SourceChannel, chat: match[2], messageId: match[3] };
}

/** Parses a `<channel>:<chat>` entry of followThrough.sources. */
export function parseChatRef(raw: string): string {
  if (!CHAT_PATTERN.test(raw)) {
    throw new CommitmentError(`followThrough.sources entry must look like tg:<chat>, got "${raw}"`, EXIT_REFUSED);
  }
  return raw;
}

export function sourceKey(ref: SourceRef): string {
  return `${ref.channel}:${ref.chat}:${ref.messageId}`;
}

export function chatKey(ref: SourceRef): string {
  return `${ref.channel}:${ref.chat}`;
}

/** True for a real calendar date written as YYYY-MM-DD. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * The text as the ledger and the inbox keep it: private blocks (OMC_PRIVATE_TAGS=1), stored secrets and secret-like values
 * removed. Null when the secret store cannot be read: the text cannot be masked, so it is not kept.
 */
export function maskKeptText(text: string): string | null {
  const secrets = loadSecretLiterals();
  if (secrets.notice !== "" || secrets.withheld !== "") return null;
  const visible = process.env.OMC_PRIVATE_TAGS === "1" ? stripPrivate(text) : text;
  return redactSecrets(maskStoredSecretsIn(visible, secrets.literals));
}

function checkText(text: string): string {
  const masked = maskKeptText(text);
  if (masked === null) throw new CommitmentError("the secret store cannot be read, so the text is not kept", EXIT_REFUSED);
  const trimmed = masked.trim();
  if (trimmed === "") throw new CommitmentError("commitment text must not be empty", EXIT_REFUSED);
  if ([...trimmed].length > MAX_TEXT_CHARS) {
    throw new CommitmentError(`commitment text is longer than ${MAX_TEXT_CHARS} characters`, EXIT_REFUSED);
  }
  return trimmed;
}

function checkDue(due: string | undefined): string | null {
  if (due === undefined) return null;
  if (!isCalendarDate(due)) throw new CommitmentError(`due must be a calendar date YYYY-MM-DD, got "${due}"`, EXIT_REFUSED);
  return due;
}

export interface ProposeInput {
  source: string;
  text: string;
  due?: string;
  owner?: string;
  tz?: string;
}

export interface ProposeOutcome {
  /** False when the source already had an entry, whatever its status. */
  created: boolean;
  commitment: Commitment;
}

/**
 * Records a promise taken from a source message. One source yields at most one entry: a second proposal for the
 * same source returns the existing entry, and a rejected source is never proposed again.
 */
export function proposeEntry(
  store: Store,
  input: ProposeInput,
  policy: FollowThroughPolicy,
  now: Date,
): ProposeOutcome {
  if (store.intakePaused) {
    throw new CommitmentError("intake is paused; run `omc commitments resume --all`", EXIT_INTAKE_PAUSED);
  }
  const ref = parseSourceRef(input.source);
  if (!policy.ownerId) {
    throw new CommitmentError("followThrough.ownerId is not configured", EXIT_REFUSED);
  }
  const owner = input.owner ?? policy.ownerId;
  if (owner !== policy.ownerId) {
    throw new CommitmentError("owner is not followThrough.ownerId", EXIT_REFUSED);
  }
  if (!policy.sources.includes(chatKey(ref))) {
    throw new CommitmentError(`${chatKey(ref)} is not in followThrough.sources`, EXIT_REFUSED);
  }
  const text = checkText(input.text);
  const due = checkDue(input.due);

  const existing = store.commitments.find((entry) => sourceKey(entry.sourceRef) === sourceKey(ref));
  if (existing) return { created: false, commitment: existing };

  const at = now.toISOString();
  const commitment: Commitment = {
    id: randomUUID(),
    text,
    due,
    tz: input.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    sourceRef: ref,
    status: "proposed",
    revisions: [{ at, action: "propose", text, due, status: "proposed" }],
  };
  store.commitments.push(commitment);
  return { created: true, commitment };
}

export function findEntry(store: Store, id: string): Commitment {
  const entry = store.commitments.find((commitment) => commitment.id === id);
  if (!entry) throw new CommitmentError(`no commitment with id ${id}`, EXIT_REFUSED);
  return entry;
}

function record(entry: Commitment, action: Revision["action"], now: Date): void {
  entry.revisions.push({ at: now.toISOString(), action, text: entry.text, due: entry.due, status: entry.status });
}

/** Changes the due date or the text of an entry; the id stays and a revision is added. */
export function correctEntry(
  store: Store,
  id: string,
  change: { due?: string; text?: string },
  now: Date,
): Commitment {
  const entry = findEntry(store, id);
  if (entry.status === "done" || entry.status === "rejected") {
    throw new CommitmentError(`cannot correct a ${entry.status} commitment`, EXIT_REFUSED);
  }
  if (change.due !== undefined) entry.due = checkDue(change.due);
  if (change.text !== undefined) entry.text = checkText(change.text);
  record(entry, "correct", now);
  return entry;
}

/** A proposed entry becomes open after the owner accepts it. */
export function acceptEntry(store: Store, id: string, now: Date): Commitment {
  const entry = findEntry(store, id);
  if (entry.status !== "proposed") {
    throw new CommitmentError(`only a proposed commitment can be accepted, this one is ${entry.status}`, EXIT_REFUSED);
  }
  entry.status = "open";
  record(entry, "accept", now);
  return entry;
}

/** An open commitment becomes done once the owner has kept it; the entry stays in the ledger. */
export function completeEntry(store: Store, id: string, now: Date): Commitment {
  const entry = findEntry(store, id);
  if (entry.status !== "open") {
    throw new CommitmentError(`only an open commitment can be done, this one is ${entry.status}`, EXIT_REFUSED);
  }
  entry.status = "done";
  record(entry, "done", now);
  return entry;
}

export function rejectEntry(store: Store, id: string, now: Date): Commitment {
  const entry = findEntry(store, id);
  if (entry.status === "done" || entry.status === "rejected") {
    throw new CommitmentError(`cannot reject a ${entry.status} commitment`, EXIT_REFUSED);
  }
  entry.status = "rejected";
  record(entry, "reject", now);
  return entry;
}

export function pauseEntry(store: Store, id: string, now: Date): Commitment {
  const entry = findEntry(store, id);
  if (entry.status !== "proposed" && entry.status !== "open") {
    throw new CommitmentError(`cannot pause a ${entry.status} commitment`, EXIT_REFUSED);
  }
  entry.status = "paused";
  record(entry, "pause", now);
  return entry;
}

/** Restores the status an entry had before it was paused. */
export function resumeEntry(store: Store, id: string, now: Date): Commitment {
  const entry = findEntry(store, id);
  if (entry.status !== "paused") {
    throw new CommitmentError(`only a paused commitment can be resumed, this one is ${entry.status}`, EXIT_REFUSED);
  }
  const before = [...entry.revisions].reverse().find((revision) => revision.status !== "paused");
  entry.status = before?.status ?? "open";
  record(entry, "resume", now);
  return entry;
}

/** Stops or restarts intake of new commitments for every source. */
export function setIntakePaused(store: Store, paused: boolean): void {
  store.intakePaused = paused;
}
