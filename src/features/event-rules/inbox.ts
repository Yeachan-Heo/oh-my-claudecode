/**
 * The inbox of event-rule messages. A rule whose target is a session writes each matching event here, one file per session:
 * event-watch/inbox/<sessionId>.json. Writes and claims read and write the file under its lock, so two writers do not lose a
 * message and a claim hands a message out once. Readers take no lock: the file is replaced by rename, so a reader sees the old
 * file or the new one.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { validateSessionId } from '../../lib/worktree-paths.js';
import { isProcessAlive } from '../../platform/index.js';
import { eventWatchStateDir } from '../event-watch/paths.js';
import { prWatchRoot } from '../pr-watch/store.js';
import { eventRulesFile, listRules } from './rules.js';

const LOCK_TIMEOUT_MS = 3_000;
const LOCK_RETRY_MS = 10;

export interface RuleMessage {
  id: string;
  rule: string;
  prompt: string;
  event: string;
  addedAt: string;
  noticedAt?: string;
}

/** What addMessage takes. The id belongs to the caller, so a repeated write with the same id adds nothing. */
export type NewRuleMessage = Pick<RuleMessage, 'id' | 'rule' | 'prompt' | 'event'>;

/** The inbox file of a session. Throws on a session id that is not safe to use as a file name. */
export function inboxFile(sessionId: string, dir: string = eventWatchStateDir()): string {
  validateSessionId(sessionId);
  return join(dir, 'inbox', `${sessionId}.json`);
}

function readMessages(file: string): RuleMessage[] {
  if (!existsSync(file)) return [];
  let content: unknown;
  try {
    content = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const messages = (content as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) throw new Error(`${file} has no "messages" list`);
  return messages as RuleMessage[];
}

/** Runs `change` under the lock on a fresh read of the file, then writes the messages back. */
function mutate<T>(file: string, change: (messages: RuleMessage[]) => T): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return withFileLockSync(
    lockPathFor(file),
    () => {
      const messages = readMessages(file);
      const result = change(messages);
      atomicWriteJsonSync(file, { messages }, undefined, undefined, true);
      return result;
    },
    { timeoutMs: LOCK_TIMEOUT_MS, retryDelayMs: LOCK_RETRY_MS },
  );
}

/** Adds a message for the session. Returns false, and writes nothing new, when a message with the same id is already there. */
export function addMessage(sessionId: string, input: NewRuleMessage, dir: string = eventWatchStateDir()): boolean {
  return mutate(inboxFile(sessionId, dir), (messages) => {
    if (messages.some((message) => message.id === input.id)) return false;
    messages.push({
      id: input.id,
      rule: input.rule,
      prompt: input.prompt,
      event: input.event,
      addedAt: new Date().toISOString(),
    });
    return true;
  });
}

/** The messages waiting for the session, oldest first. Takes no lock; see the module comment. */
export function peekMessages(sessionId: string, dir: string = eventWatchStateDir()): RuleMessage[] {
  return readMessages(inboxFile(sessionId, dir));
}

/**
 * Sets noticedAt on the message with this id. Returns true only when the message is still waiting and had no notice yet; otherwise
 * the messages stay as they are and it returns false.
 */
export function markNoticed(sessionId: string, id: string, at: string, dir: string = eventWatchStateDir()): boolean {
  return mutate(inboxFile(sessionId, dir), (messages) => {
    const message = messages.find((candidate) => candidate.id === id);
    if (message === undefined || message.noticedAt !== undefined) return false;
    message.noticedAt = at;
    return true;
  });
}

/** Removes the messages with these ids. Ids that are not there are ignored. */
export function confirmMessages(sessionId: string, ids: readonly string[], dir: string = eventWatchStateDir()): void {
  const drop = new Set(ids);
  mutate(inboxFile(sessionId, dir), (messages) => {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (drop.has(messages[index].id)) messages.splice(index, 1);
    }
  });
}

/**
 * Removes the messages of a rule from the inbox of every session. The rule's name is the only link a message keeps to its rule, and
 * a rule may be unreadable, so the inboxes are scanned rather than the rule's target.
 */
export function removeRuleMessages(rule: string, dir: string = eventWatchStateDir()): void {
  const inbox = join(dir, 'inbox');
  if (!existsSync(inbox)) return;
  for (const name of readdirSync(inbox)) {
    if (!name.endsWith('.json')) continue;
    mutate(join(inbox, name), (messages) => {
      for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index].rule === rule) messages.splice(index, 1);
      }
    });
  }
}

/**
 * Removes the message with this id and returns it, so only one caller gets it. Returns undefined when no such message is
 * waiting, including when another caller has already claimed it.
 */
export function claimMessage(sessionId: string, id: string, dir: string = eventWatchStateDir()): RuleMessage | undefined {
  return mutate(inboxFile(sessionId, dir), (messages) => {
    const index = messages.findIndex((message) => message.id === id);
    return index < 0 ? undefined : messages.splice(index, 1)[0];
  });
}

/** Whether a rule targets the session, enabled or not: a disabled rule still means the session is waiting for events. */
export function hasRuleFor(sessionId: string, rulesFile: string = eventRulesFile()): boolean {
  return listRules(rulesFile).rules.some(
    (rule) => rule.target.kind === 'session' && rule.target.sessionId === sessionId,
  );
}

/**
 * Whether the session's wake hook is running now: its waiter record names a live process. The record is
 * waiter-<sessionId>.json in the pr-watch directory, written by the wake hook.
 */
export function sessionListening(sessionId: string, root: string = prWatchRoot()): boolean {
  validateSessionId(sessionId);
  let waiter: unknown;
  try {
    waiter = JSON.parse(readFileSync(join(root, `waiter-${sessionId}.json`), 'utf8'));
  } catch {
    return false;
  }
  const pid = (waiter as { pid?: unknown } | null)?.pid;
  return typeof pid === 'number' && isProcessAlive(pid);
}
