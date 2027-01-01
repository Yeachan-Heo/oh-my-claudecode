import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { validateSessionId } from '../../lib/worktree-paths.js';
import { MAX_VERIFY_COMMANDS, MAX_VERIFY_COMMAND_LENGTH, VERIFY_COMMAND_PATTERN } from '../../hooks/session-end/routing.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import type { EventRule, RuleEvent } from './types.js';

/** Same rule as JOB_NAME in cli/commands/cron.ts, which is not exported; keep the two in step. */
const RULE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const REPO_NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const PROMPT_MAX_NEW = 8000;
const PROMPT_MAX_SESSION = 4000;
const MAX_RUNS_PER_DAY = 100;
const LOCK_TIMEOUT_MS = 3_000;
const CI_EVENTS: ReadonlySet<RuleEvent> = new Set<RuleEvent>(['ci-passed', 'ci-failed']);

const sessionTarget = z
  .object({ kind: z.literal('session'), sessionId: z.string().min(1) })
  .strict();

const newTarget = z
  .object({
    kind: z.literal('new'),
    cwd: z.string().min(1),
    access: z.enum(['read', 'edit']),
    remote: z.string().min(1).optional(),
    commands: z.array(z.string().min(1)),
    maxUsd: z.number(),
    model: z.string().min(1).optional(),
    claude: z.string().min(1),
  })
  .strict();

/** Types only. The rules that span fields are in ruleProblem. */
const ruleSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    repo: z.string(),
    on: z.enum(['pr-merged', 'ci-passed', 'ci-failed', 'issue-opened']),
    filter: z
      .object({
        pr: z.number().optional(),
        author: z.string().min(1).optional(),
        label: z.string().min(1).optional(),
        branch: z.string().min(1).optional(),
        title: z.string().min(1).optional(),
      })
      .strict(),
    prompt: z.string().min(1),
    target: z.discriminatedUnion('kind', [sessionTarget, newTarget]),
    maxRunsPerDay: z.number(),
    enabled: z.boolean(),
    enabledAt: z.string().datetime().optional(),
  })
  .strict();

/** The first rule the parsed rule breaks, or null. Checks that need two fields, and ranges the schema does not express. */
function ruleProblem(rule: EventRule): string | null {
  if (!RULE_NAME.test(rule.name)) {
    return `invalid rule name "${rule.name}": use lowercase letters, digits and dashes, starting with a letter, at most 40 characters`;
  }
  const [owner, repo] = rule.repo.split('/');
  if (!REPO_NAME.test(rule.repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return `invalid repo "${rule.repo}": use owner/repo`;
  }

  const { pr, label, branch, author } = rule.filter;
  if (pr !== undefined && (!Number.isInteger(pr) || pr < 1)) return 'pr must be a positive whole number';
  if (pr !== undefined && rule.on !== 'pr-merged') return `pr only works with pr-merged, not ${rule.on}`;
  if (label !== undefined && CI_EVENTS.has(rule.on)) return `label does not apply to ${rule.on}`;
  if (branch !== undefined && rule.on === 'issue-opened') return 'branch does not apply to issue-opened';
  if (!Number.isInteger(rule.maxRunsPerDay) || rule.maxRunsPerDay < 1 || rule.maxRunsPerDay > MAX_RUNS_PER_DAY) {
    return `maxRunsPerDay must be a whole number from 1 to ${MAX_RUNS_PER_DAY}`;
  }

  const { target } = rule;
  if (target.kind === 'session') {
    try {
      validateSessionId(target.sessionId);
    } catch (error) {
      return messageOf(error);
    }
    return rule.prompt.length > PROMPT_MAX_SESSION ? `prompt is longer than ${PROMPT_MAX_SESSION} characters` : null;
  }
  if (rule.prompt.length > PROMPT_MAX_NEW) return `prompt is longer than ${PROMPT_MAX_NEW} characters`;
  if (!Number.isFinite(target.maxUsd) || target.maxUsd <= 0) return 'maxUsd must be a positive number';
  if (target.access === 'read' && target.commands.length > 0) return 'commands need access edit';
  if (target.access === 'edit' && rule.on === 'issue-opened' && author === undefined) {
    return '--access edit on issue-opened needs --author: anyone can open an issue';
  }
  if (target.commands.length > MAX_VERIFY_COMMANDS) return `at most ${MAX_VERIFY_COMMANDS} commands`;
  for (const command of target.commands) {
    if (command.length > MAX_VERIFY_COMMAND_LENGTH) {
      return `command is longer than ${MAX_VERIFY_COMMAND_LENGTH} characters`;
    }
    if (!VERIFY_COMMAND_PATTERN.test(command)) return `command "${command}" has characters outside the allowed set`;
  }
  return null;
}

/** Validates a rule from the file or from the command line. Throws with the first problem found. */
export function parseRule(value: unknown): EventRule {
  const parsed = ruleSchema.safeParse(value);
  if (!parsed.success) {
    const [first] = parsed.error.issues.map((issue) =>
      issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
    );
    throw new Error(first ?? 'invalid rule');
  }
  const problem = ruleProblem(parsed.data);
  if (problem) throw new Error(problem);
  return parsed.data;
}

/** The rules file: event-watch/rules.json under the global OMC state root. */
export function eventRulesFile(): string {
  return getGlobalOmcStatePath('event-watch', 'rules.json');
}

export interface UnreadableRule {
  /** The name written in the entry, or `#<position>` when the entry has none. */
  readonly name: string;
  readonly reason: string;
}

export interface RuleList {
  readonly rules: EventRule[];
  readonly unreadable: UnreadableRule[];
}

/** What `addRule` takes: every field but the ones the module sets. */
export type NewRule = Omit<EventRule, 'id' | 'enabled' | 'enabledAt'>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The entries as stored. A broken file (not JSON, or without a rules list) throws, naming the file, and is never
 * overwritten. Entries are returned unparsed, so writes keep unreadable ones exactly as they were.
 */
function readEntries(file: string): unknown[] {
  if (!existsSync(file)) return [];
  // A read error (EACCES, EISDIR) is not a JSON error: it reaches the caller as it is.
  const text = readFileSync(file, 'utf8');
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${messageOf(error)}`);
  }
  const rules = (content as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(rules)) throw new Error(`${file} has no "rules" list`);
  return rules;
}

function entryName(entry: unknown, position: number): string {
  const name = typeof entry === 'object' && entry !== null ? (entry as { name?: unknown }).name : undefined;
  return typeof name === 'string' ? name : `#${position}`;
}

/**
 * Every entry that parses is a rule; the rest are listed by name with the reason. Reads the file without the lock: it is
 * replaced by rename, so a reader sees the old file or the new one.
 */
export function listRules(file: string = eventRulesFile()): RuleList {
  const rules: EventRule[] = [];
  const unreadable: UnreadableRule[] = [];
  readEntries(file).forEach((entry, position) => {
    try {
      rules.push(parseRule(entry));
    } catch (error) {
      unreadable.push({ name: entryName(entry, position), reason: messageOf(error) });
    }
  });
  return { rules, unreadable };
}

/**
 * Runs `change` under the lock on a fresh read of the file, then writes the entries back. If `change` throws, nothing
 * is written.
 */
function mutateEntries<T>(file: string, change: (entries: unknown[]) => T): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return withFileLockSync(
    lockPathFor(file),
    () => {
      const entries = readEntries(file);
      const result = change(entries);
      atomicWriteJsonSync(file, { rules: entries }, undefined, undefined, true);
      return result;
    },
    { timeoutMs: LOCK_TIMEOUT_MS, retryDelayMs: 10 },
  );
}

function indexOfRule(entries: unknown[], name: string): number {
  const index = entries.findIndex((entry, position) => entryName(entry, position) === name);
  if (index < 0) throw new Error(`no rule named ${name}`);
  return index;
}

function parseEntryAt(entries: unknown[], index: number, name: string): EventRule {
  try {
    return parseRule(entries[index]);
  } catch (error) {
    throw new Error(`rule ${name} is unreadable: ${messageOf(error)}`);
  }
}

/** Adds a rule, always disabled. Throws when the name is taken, including by an unreadable entry. */
export function addRule(input: NewRule, file: string = eventRulesFile()): EventRule {
  const rule = parseRule({ ...input, id: randomUUID(), enabled: false });
  return mutateEntries(file, (entries) => {
    if (entries.some((entry, position) => entryName(entry, position) === rule.name)) {
      throw new Error(`rule ${rule.name} already exists`);
    }
    entries.push(rule);
    return rule;
  });
}

/**
 * Enables a rule and stamps `enabledAt`: only events after this moment are for it. A rule that is already on keeps its
 * `enabledAt`, so enabling it again does not drop the events since it was turned on.
 */
export function enableRule(name: string, file: string = eventRulesFile(), now: Date = new Date()): EventRule {
  return mutateEntries(file, (entries) => {
    const index = indexOfRule(entries, name);
    const rule = parseEntryAt(entries, index, name);
    const since = rule.enabled && rule.enabledAt !== undefined ? rule.enabledAt : now.toISOString();
    const enabled: EventRule = { ...rule, enabled: true, enabledAt: since };
    entries[index] = enabled;
    return enabled;
  });
}

/** Disables a rule and clears `enabledAt`; enabling it again stamps a new one. */
export function disableRule(name: string, file: string = eventRulesFile()): EventRule {
  return mutateEntries(file, (entries) => {
    const index = indexOfRule(entries, name);
    const disabled: EventRule = { ...parseEntryAt(entries, index, name), enabled: false };
    delete disabled.enabledAt;
    entries[index] = disabled;
    return disabled;
  });
}

/** Removes a rule. Works on an unreadable entry too, so a broken rule can be deleted by name. */
export function removeRule(name: string, file: string = eventRulesFile()): void {
  mutateEntries(file, (entries) => {
    entries.splice(indexOfRule(entries, name), 1);
  });
}
