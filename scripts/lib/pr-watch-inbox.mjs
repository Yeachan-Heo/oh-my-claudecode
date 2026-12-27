/* global Buffer, process */
// PR watch inbox for the hooks: the pending events of the PRs bound to this session, as text for additionalContext.
// The events carry titles and comments from GitHub, so the text is framed as untrusted data (scripts/lib/context-text-sanitize.mjs).
// Everything here is fail-open: a hook never fails because the watch failed.
// A hook that shows events claims them, so no other hook or wake shows them again. A claim takes whole events within
// INBOX_BYTES; an event alone over that limit is claimed too and shown shortened. SessionStart peeks and confirms instead.

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnvelope } from './context-text-loader.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// Bytes of event summaries that one hook call shows. Events beyond it stay pending for the next claim.
const INBOX_BYTES = 4000;
const SHORTENED_MARK = '\n[omc pr-watch: event shortened to fit the delivery limit]';

/** The longest start of the text that is at most maxBytes in UTF-8, cut between characters. */
function clipBytes(text, maxBytes) {
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch) > maxBytes) break;
    out += ch;
  }
  return out;
}

async function watchStore() {
  try {
    return await import(pathToFileURL(join(HERE, '..', '..', 'dist', 'features', 'pr-watch', 'store.js')).href);
  } catch {
    return null;
  }
}

function sessionOf(data) {
  return data.session_id || data.sessionId || '';
}

function cwdOf(data) {
  return data.cwd || data.directory || process.cwd();
}

/**
 * The summaries of one claim, one per line, within maxBytes. Only an event that alone is longer than the limit can exceed it,
 * because a claim takes such an event whole: its text is cut and ends with a mark that says so.
 */
export function joinWithin(summaries, maxBytes) {
  const joined = summaries.join('\n');
  if (Buffer.byteLength(joined) <= maxBytes) return joined;
  return `${clipBytes(joined, maxBytes - Buffer.byteLength(SHORTENED_MARK))}${SHORTENED_MARK}`;
}

/** The framed text of the given event summaries. It ends with a blank line, so the next block does not join onto it. */
async function framedText(summaries) {
  const body = `[omc pr-watch]\n${joinWithin(summaries, INBOX_BYTES)}`;
  const envelope = await loadEnvelope();
  const text = (envelope && envelope.untrustedEnvelope(body, 'process-output')) || body;
  return `${text}\n\n`;
}

/**
 * The text to add to the hook output for the events this hook claims; '' when there are none. Every claim goes through here,
 * so the owner check (ownsWatchEvents) covers each hook that claims, UserPromptSubmit included.
 */
export async function prWatchInboxText(data) {
  if (process.env.OMC_PR_WATCH !== '1' || !ownsWatchEvents(data)) return '';
  try {
    const store = await watchStore();
    if (!store) return '';
    const events = store.claimPending(cwdOf(data), sessionOf(data), undefined, { maxBytes: INBOX_BYTES });
    if (events.length === 0) return '';
    return await framedText(events.map((event) => event.summary));
  } catch {
    return '';
  }
}

/**
 * The events pending for this directory and session, for SessionStart. Nothing is claimed here: the caller confirms the ids
 * of this text once the text is part of the final context. What a claim would take within INBOX_BYTES is offered, in order.
 */
export async function prWatchPeek(data) {
  const none = { ids: [], text: '' };
  if (process.env.OMC_PR_WATCH !== '1' || !ownsWatchEvents(data)) return none;
  try {
    const store = await watchStore();
    if (!store) return none;
    const picked = store.peekPending(cwdOf(data), sessionOf(data), undefined, { maxBytes: INBOX_BYTES });
    if (picked.length === 0) return none;
    return { ids: picked.map((item) => item.id), text: await framedText(picked.map((item) => item.event.summary)) };
  } catch {
    return none;
  }
}

/** Marks the events of prWatchPeek as shown. Ids that are no longer pending are ignored by the store. */
export async function prWatchConfirm(ids) {
  if (ids.length === 0) return;
  try {
    const store = await watchStore();
    if (store) store.confirmPending(ids);
  } catch {
    // Not confirmed means shown again at the next claim: a duplicate, never a loss.
  }
}

/**
 * Only the user's own session takes the watch events: a subagent, a team worker or a headless run leaves them pending for it.
 * Same rule as isTopLevelSession in session-start.mjs.
 */
export function ownsWatchEvents(data) {
  return !data.agent_id && !data.agentId && !process.env.OMC_TEAM_WORKER && !HEADLESS_ENTRYPOINTS.has(process.env.CLAUDE_CODE_ENTRYPOINT);
}

const HEADLESS_ENTRYPOINTS = new Set(['sdk-cli', 'session-summary']);

// A gh command that creates a comment or review. Its output links the session's own comment.
const CREATES_COMMENT = /\bgh\s+(?:pr|issue)\s+(?:comment|review)\b/;
const API_CALL = /\bgh\s+api\b/;
const API_METHOD = /(?:^|\s)(?:-X\s*|--method(?:=|\s+))([A-Za-z]+)/i;
const API_FIELD = /(?:^|\s)(?:-f|-F|--field|--raw-field|--input)(?:=|\s|$)/;
// The endpoint is `graphql` after options only: a flag, or a flag with its value (the value does not start with `-`).
const GRAPHQL_ENDPOINT = /\bgh\s+api\s+(?:-{1,2}[A-Za-z][\w-]*(?:(?:=|\s+)[^\s-]\S*)?\s+)*?graphql(?:\s|$)/;
const GRAPHQL_MUTATION = /\bmutation\b/;

/** True for a command that creates a comment: a comment or review command, or a gh api call that sends a POST body. */
function createsComment(command) {
  if (typeof command !== 'string') return false;
  if (CREATES_COMMENT.test(command)) return true;
  if (!API_CALL.test(command)) return false;
  // GraphQL is sent as POST, reads included: only a mutation creates anything. Quoted text is blanked before the endpoint
  // check, so a word inside a field value (-f body='fix graphql') is not taken for the endpoint.
  if (GRAPHQL_ENDPOINT.test(command.replace(/'[^']*'|"[^"]*"/g, "''"))) return GRAPHQL_MUTATION.test(command);
  const method = API_METHOD.exec(command);
  if (method) return method[1].toUpperCase() === 'POST';
  return API_FIELD.test(command);
}

/**
 * Remembers the comment keys of the links that a command printed, so the watch skips the session's own comments. Only a
 * command that creates a comment has such links of its own: a read (gh pr view --json comments) prints other people's.
 */
export async function prWatchRecordOwnComments(data) {
  if (process.env.OMC_PR_WATCH !== '1' || data.tool_name !== 'Bash' || !createsComment(data.tool_input?.command)) return;
  try {
    const store = await watchStore();
    if (!store) return;
    const response = data.tool_response;
    const text = typeof response === 'string' ? response : `${response?.stdout ?? ''}\n${response?.stderr ?? ''}`;
    store.recordPostedComments(text);
  } catch {
    // The skip list is best effort: a missed key only lets one own comment through.
  }
}
