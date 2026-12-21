/* global process */
// Human-attention wishes. A wish is a note for a person: it never blocks work, never notifies and grants no permission.
// Kinds and field rules follow the `wish` kind of human-attention-wishlist-v0.md from loopx (Apache-2.0).
// Dependency-free: the hooks, the MCP tool, the CLI and `omc attention` read the same file.
//
// Storage: <omc root>/state/wishes.jsonl, append-only. Each line is a full wish record; the last line for a wish_key
// is the current state. The turn counter lives in <omc root>/state/wishes-turn.json.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { dirname, join } from 'node:path';

export const WISH_KINDS = ['question', 'decision', 'review', 'idea'];
export const WISH_STATUSES = ['open', 'done', 'dropped'];
export const OPEN_WISH_LIMIT = 20;
export const WISH_TEXT_MAX = 300;
export const WISH_EVIDENCE_MAX = 300;
export const WISH_KEY_PATTERN = /^[a-z0-9:_-]{1,80}$/;
export const WISH_BOUND_AGENT_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;
export const WISH_SUMMARY_BYTES = 400;

const SUMMARY_ITEMS = 3;
const INPUT_FIELDS = new Set(['wish_key', 'kind', 'text', 'evidence', 'bound_agent']);

export class WishInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WishInputError';
  }
}

export function wishesPath(omcRoot) {
  return join(omcRoot, 'state', 'wishes.jsonl');
}

function turnPath(omcRoot) {
  return join(omcRoot, 'state', 'wishes-turn.json');
}

/** The current record of every wish_key in the file, in the order the keys were first written. */
function currentRecords(omcRoot) {
  const records = new Map();
  const path = wishesPath(omcRoot);
  if (!existsSync(path)) return records;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record && typeof record.wish_key === 'string') records.set(record.wish_key, record);
  }
  return records;
}

function appendRecord(omcRoot, record) {
  const path = wishesPath(omcRoot);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** Checks a capture input against the field rules and returns its fields; an unknown field is refused. */
function normalizeInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new WishInputError('the wish must be an object');
  }
  for (const field of Object.keys(input)) {
    if (!INPUT_FIELDS.has(field)) throw new WishInputError(`unknown field: ${field}`);
  }
  const { wish_key: wishKey, kind, text, evidence } = input;
  const boundAgent = input.bound_agent ?? 'main';
  if (typeof wishKey !== 'string' || !WISH_KEY_PATTERN.test(wishKey)) {
    throw new WishInputError('wish_key must match [a-z0-9:_-]{1,80}');
  }
  if (!WISH_KINDS.includes(kind)) throw new WishInputError(`kind must be one of ${WISH_KINDS.join(', ')}`);
  if (typeof text !== 'string' || text.trim() === '' || [...text.trim()].length > WISH_TEXT_MAX) {
    throw new WishInputError(`text is required, at most ${WISH_TEXT_MAX} characters`);
  }
  if (typeof evidence !== 'string' || evidence.trim() === '' || [...evidence.trim()].length > WISH_EVIDENCE_MAX) {
    throw new WishInputError(`evidence is required, at most ${WISH_EVIDENCE_MAX} characters: a commit, file:line or PR`);
  }
  if (typeof boundAgent !== 'string' || !WISH_BOUND_AGENT_PATTERN.test(boundAgent)) {
    throw new WishInputError('bound_agent must be main or an agent id');
  }
  return { wish_key: wishKey, kind, text: text.trim(), evidence: evidence.trim(), bound_agent: boundAgent };
}

/** The turn counter and the turn in which a new wish was last accepted; a missing file reads as turn 0. */
export function readWishTurn(omcRoot) {
  try {
    const parsed = JSON.parse(readFileSync(turnPath(omcRoot), 'utf8'));
    if (Number.isInteger(parsed.turn)) {
      return { turn: parsed.turn, capturedTurn: Number.isInteger(parsed.captured_turn) ? parsed.captured_turn : null };
    }
  } catch {
    // no counter yet, or a damaged one: start from turn 0
  }
  return { turn: 0, capturedTurn: null };
}

function writeWishTurn(omcRoot, state) {
  const path = turnPath(omcRoot);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ turn: state.turn, captured_turn: state.capturedTurn }), { mode: 0o600 });
  renameSync(temp, path);
}

/** Starts a new user turn. Called once per user prompt, before the hook can return early. */
export function advanceWishTurn(omcRoot) {
  const state = readWishTurn(omcRoot);
  const next = { turn: state.turn + 1, capturedTurn: state.capturedTurn };
  writeWishTurn(omcRoot, next);
  return next.turn;
}

/**
 * Records a wish. A wish_key already on file is updated (`duplicate`) and does not count toward the turn limit; a done
 * or dropped wish keeps its status, so a repeated key never reopens it.
 * A new wish is refused with `wish_limit_turn` when one was already accepted in the current user turn, and with
 * `wish_list_full` when OPEN_WISH_LIMIT wishes are open. The turn is counted by the keyword-detector hook
 * (OMC_WISHLIST=1); while no turn has been counted, the first new wish still blocks the next one until a turn counts.
 * Invalid input throws WishInputError.
 * @returns {{ status: 'accepted' | 'duplicate' | 'wish_limit_turn' | 'wish_list_full', wish?: object }}
 */
export function captureWish(omcRoot, input, now = new Date()) {
  const fields = normalizeInput(input);
  const records = currentRecords(omcRoot);
  const stamp = now.toISOString();

  const existing = records.get(fields.wish_key);
  if (existing) {
    const wish = { ...existing, ...fields, status: existing.status, updated_at: stamp };
    appendRecord(omcRoot, wish);
    return { status: 'duplicate', wish };
  }

  const turn = readWishTurn(omcRoot);
  if (turn.capturedTurn === turn.turn) return { status: 'wish_limit_turn' };
  if (listFrom(records, 'open').length >= OPEN_WISH_LIMIT) return { status: 'wish_list_full' };

  const wish = { ...fields, status: 'open', created_at: stamp, updated_at: stamp };
  appendRecord(omcRoot, wish);
  writeWishTurn(omcRoot, { turn: turn.turn, capturedTurn: turn.turn });
  return { status: 'accepted', wish };
}

/** Sets a wish to done or dropped. Returns the new record, or null when no wish has that key. */
export function setWishStatus(omcRoot, wishKey, status, now = new Date()) {
  if (!WISH_STATUSES.includes(status)) throw new WishInputError(`status must be one of ${WISH_STATUSES.join(', ')}`);
  const existing = currentRecords(omcRoot).get(wishKey);
  if (!existing) return null;
  const wish = { ...existing, status, updated_at: now.toISOString() };
  appendRecord(omcRoot, wish);
  return wish;
}

function listFrom(records, status) {
  return [...records.values()].filter((record) => status === undefined || record.status === status);
}

/** Wish records, in the order their keys were first written; with a status, only those in it. */
export function listWishes(omcRoot, status) {
  return listFrom(currentRecords(omcRoot), status);
}

export function openWishes(omcRoot) {
  return listWishes(omcRoot, 'open');
}

/** The first `maxBytes` bytes of `text`, cut at a character and ending with `...` when it is longer. */
function fitBytes(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  if (maxBytes < 4) return null;
  let out = '';
  for (const character of text) {
    if (Buffer.byteLength(`${out}${character}...`) > maxBytes) break;
    out += character;
  }
  return `${out}...`;
}

/**
 * The SessionStart summary: `[WISHES n open]` and up to three open wishes, one line each, within WISH_SUMMARY_BYTES.
 * Empty when no wish is open.
 */
export function wishSummary(omcRoot) {
  const open = openWishes(omcRoot);
  if (open.length === 0) return '';
  const lines = [`[WISHES ${open.length} open]`];
  for (const wish of open.slice(0, SUMMARY_ITEMS)) {
    const prefix = `- ${wish.wish_key} (${wish.kind}): `;
    const room = WISH_SUMMARY_BYTES - Buffer.byteLength(`${lines.join('\n')}\n${prefix}`);
    // Angle brackets go: the text must not close the <wishes-context> block it is put in.
    const text = fitBytes(wish.text.replace(/\s+/g, ' ').replace(/[<>]/g, ''), room);
    if (text === null) break;
    lines.push(`${prefix}${text}`);
  }
  return lines.join('\n');
}
