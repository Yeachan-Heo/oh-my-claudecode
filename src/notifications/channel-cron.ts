/**
 * Scheduled turns of a chat. `/schedule <cron> <prompt>` stores a job of the chat, and the dispatcher runs each due job
 * once. The run waits in the chat's queue, shared with the chat's own turns. The send goes through a delivery claim
 * that is written before the run: a restart during the run replays the job once, and a send that was started but not
 * confirmed is never repeated. Only an adapter with canColdSend sends scheduled turns.
 *
 * Cron fields: minute hour day-of-month month day-of-week, in local time. Each field takes `*`, numbers, ranges
 * `a-b`, lists `a,b` and steps `*\/n` or `a-b/n`. Day-of-week 7 means Sunday, as 0 does.
 */

import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";
import {
  appendAudit,
  consumeRun,
  queueChatTurn,
  readChannelMemory,
  readChatState,
  sessionKeyFor,
} from "./chat-state.js";
import { claimDelivery, claimStatus, deliverAsync, openClaimStore, type ClaimStore, type DeliveryResult } from "./delivery-claims.js";
import type { PersonaOptions } from "./group-persona.js";
import { redactTokens } from "./redact.js";

/** The account of the claims store that holds the sends of one adapter. */
const CLAIM_ACCOUNT = "default";
const JOBS_FILE = "schedule.json";
/** Longest search for the next run: five years covers a February 29 schedule. */
const MAX_SEARCH_MINUTES = 5 * 366 * 24 * 60;
/** Inclusive bounds of minute, hour, day-of-month, month and day-of-week. */
const FIELD_BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

export interface ChatJob {
  id: string;
  chat: string;
  cron: string;
  prompt: string;
  /** ISO time of the next run */
  nextRun: string;
}

export interface CronSpec {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** The day-of-month field starts with `*`: it does not restrict the day */
  daysAny: boolean;
  /** The day-of-week field starts with `*`: it does not restrict the day */
  weekdaysAny: boolean;
}

/** Parses a five-field cron expression. Throws with the field that is wrong. */
export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("a cron expression has five fields: minute hour day-of-month month day-of-week");
  const minutes = parseField(parts[0], FIELD_BOUNDS[0]);
  const hours = parseField(parts[1], FIELD_BOUNDS[1]);
  const days = parseField(parts[2], FIELD_BOUNDS[2]);
  const months = parseField(parts[3], FIELD_BOUNDS[3]);
  const weekdays = new Set([...parseField(parts[4], FIELD_BOUNDS[4])].map((value) => value % 7));
  return {
    minutes,
    hours,
    days,
    months,
    weekdays,
    daysAny: parts[2].startsWith("*"),
    weekdaysAny: parts[4].startsWith("*"),
  };
}

function parseField(part: string, [min, max]: readonly [number, number]): Set<number> {
  const values = new Set<number>();
  for (const item of part.split(",")) {
    const slash = item.indexOf("/");
    const range = slash === -1 ? item : item.slice(0, slash);
    const step = slash === -1 ? 1 : parseStep(item.slice(slash + 1), part);
    let from: number;
    let to: number;
    if (range === "*") {
      from = min;
      to = max;
    } else if (/^\d+-\d+$/.test(range)) {
      const bounds = range.split("-").map(Number);
      from = bounds[0];
      to = bounds[1];
    } else if (/^\d+$/.test(range)) {
      from = Number(range);
      to = slash === -1 ? from : max;
    } else {
      throw new Error(`cron field ${JSON.stringify(part)} is not valid`);
    }
    if (from < min || to > max || from > to) {
      throw new Error(`cron field ${JSON.stringify(part)} is out of the range ${min}-${max}`);
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

function parseStep(text: string, part: string): number {
  if (!/^\d+$/.test(text) || Number(text) < 1) throw new Error(`cron field ${JSON.stringify(part)} has a step that is not a whole number`);
  return Number(text);
}

function matches(spec: CronSpec, at: Date): boolean {
  if (!spec.minutes.has(at.getMinutes()) || !spec.hours.has(at.getHours()) || !spec.months.has(at.getMonth() + 1)) {
    return false;
  }
  const day = spec.days.has(at.getDate());
  const weekday = spec.weekdays.has(at.getDay());
  // As in cron: when both day fields restrict the day, either of them matches.
  if (!spec.daysAny && !spec.weekdaysAny) return day || weekday;
  return (spec.daysAny || day) && (spec.weekdaysAny || weekday);
}

/** The first whole minute after `after` that the spec matches, in local time. */
export function nextFire(spec: CronSpec, after: Date): Date {
  const at = new Date(after.getTime());
  at.setSeconds(0, 0);
  for (let i = 0; i < MAX_SEARCH_MINUTES; i++) {
    at.setMinutes(at.getMinutes() + 1);
    if (matches(spec, at)) return at;
  }
  throw new Error("a cron expression with no run in the next five years");
}

function readJobs(dir: string): ChatJob[] {
  const path = join(dir, JOBS_FILE);
  if (!existsSync(path)) return [];
  return (JSON.parse(readFileSync(path, "utf8")) as { jobs: ChatJob[] }).jobs;
}

function writeJobs(dir: string, jobs: ChatJob[]): void {
  atomicWriteJsonSync(join(dir, JOBS_FILE), { jobs });
}

/**
 * Stores a job in the chat directory, due at the first time its cron expression matches after `now`. Throws for a bad
 * cron expression, before anything is written.
 */
export function addChatJob(dir: string, chat: string, cron: string, prompt: string, now: Date): ChatJob {
  const next = nextFire(parseCron(cron), now);
  const id = createHash("sha256").update(`${chat}\0${cron}\0${prompt}\0${now.toISOString()}`).digest("hex").slice(0, 12);
  const job: ChatJob = { id, chat, cron, prompt, nextRun: next.toISOString() };
  writeJobs(dir, [...readJobs(dir), job]);
  return job;
}

/** The jobs of the chat directory, in the order they were added. */
export function listChatJobs(dir: string): ChatJob[] {
  return readJobs(dir);
}

/** Removes the job with this id. Returns false when the chat has no such job. */
export function removeChatJob(dir: string, id: string): boolean {
  const jobs = readJobs(dir);
  const kept = jobs.filter((job) => job.id !== id);
  if (kept.length === jobs.length) return false;
  writeJobs(dir, kept);
  return true;
}

/** The claim key of one run of a job: the job and the time it is due. */
export function jobClaimKey(job: ChatJob): string {
  return `schedule:${job.id}:${job.nextRun}`;
}

/** The chats whose due jobs are running or waiting in their queue. A later call does not start them again until they finish. */
const chatsInRun = new Set<string>();

/**
 * Runs each due job of the adapter's chats once, and moves it to its next time. A job whose chat has used its budget
 * for the day is moved on without a run. Does nothing for an adapter without canColdSend. Failures are logged without
 * their text, except for the redacted error of a run or of a send that was not confirmed. A chat with jobs still in
 * flight is skipped, so the call returns without waiting for it.
 */
export async function runDueChannelJobs(options: PersonaOptions, log: (message: string) => void = () => {}): Promise<void> {
  const adapter = options.adapter;
  if (adapter.canColdSend !== true) return;
  const adapterDir = join(options.stateRoot, "channels", adapter.id);
  if (!existsSync(adapterDir)) return;
  const store = openClaimStore(options.stateRoot, adapter.id, CLAIM_ACCOUNT);

  // Chats run side by side: a chat that holds its queue with a turn does not hold the due jobs of another chat.
  const now = options.now().getTime();
  const chats = readdirSync(adapterDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== CLAIM_ACCOUNT)
    .map((entry) => join(adapterDir, entry.name))
    .filter((dir) => !chatsInRun.has(dir) && readJobs(dir).some((job) => Date.parse(job.nextRun) <= now));
  // Marked before the first await, so a call that starts meanwhile sees these chats as in flight.
  for (const dir of chats) chatsInRun.add(dir);
  await Promise.all(chats.map((dir) => runChatJobs(dir, store, options, log).finally(() => chatsInRun.delete(dir))));
}

/**
 * The due jobs of one chat, one after the other, in the chat's queue. Each job reads the time when its turn in the queue
 * comes: a job that waited behind a turn is run once, and its next time is counted from the run, not from the tick.
 */
function runChatJobs(dir: string, store: ClaimStore, options: PersonaOptions, log: (message: string) => void): Promise<void> {
  return queueChatTurn(dir, async () => {
    for (const { id } of readJobs(dir)) {
      // Read again for each job: a job removed meanwhile is not run, and a job added meanwhile waits for the next tick.
      const job = readJobs(dir).find((current) => current.id === id);
      if (job === undefined) continue;
      const at = options.now();
      if (Date.parse(job.nextRun) > at.getTime()) continue;
      await runJob(job, dir, store, options, at, log);
      // Only the time of this job moves. The list is read again, so jobs added or removed during the run survive.
      setNextRun(dir, job.id, nextFire(parseCron(job.cron), at).toISOString());
    }
  });
}

function setNextRun(dir: string, id: string, nextRun: string): void {
  const jobs = readJobs(dir);
  if (!jobs.some((job) => job.id === id)) return;
  writeJobs(
    dir,
    jobs.map((job) => (job.id === id ? { ...job, nextRun } : job)),
  );
}

async function runJob(
  job: ChatJob,
  dir: string,
  store: ClaimStore,
  options: PersonaOptions,
  now: Date,
  log: (message: string) => void,
): Promise<void> {
  if (!consumeRun(dir, now, options.maxRunsPerDay)) {
    appendAudit(dir, { sender: "schedule", kind: "schedule", outcome: "budget-exceeded", detail: job.id }, now);
    return;
  }
  // The claim is written before the run. A restart during the run leaves it claimed, so the job runs and sends once.
  const key = jobClaimKey(job);
  claimDelivery(store, key);
  if (claimStatus(store, key) !== "claimed") {
    // Sent before, or a send started and was not confirmed: nothing runs and nothing is sent. The effect below is
    // never reached, because only a claimed key sends.
    recordSend(dir, job, now, log, await deliverAsync(store, key, async () => {}));
    return;
  }

  const state = readChatState(dir);
  let answer: string;
  try {
    answer = await options.runTurn({
      sessionKey: sessionKeyFor(options.adapter.id, job.chat, state.generation),
      chatDir: dir,
      // The tag keeps a scheduled text that starts with `/` from being read as a command or a skill.
      prompt: `[schedule] ${job.prompt}`,
      context: readChannelMemory(dir),
    });
  } catch (error) {
    // A run that failed has nothing to send. The job moves on to its next time, and the failure is audited.
    const detail = redactTokens(error instanceof Error ? error.message : String(error));
    appendAudit(dir, { sender: "schedule", kind: "schedule", outcome: "run-failed", detail: `${job.id}: ${detail}` }, now);
    log(`WARN: scheduled job ${job.id} run failed: ${detail}`);
    return;
  }
  const text = answer;
  if (text.trim() === "") return;
  const result = await deliverAsync(store, key, async () => {
    const sent = await options.adapter.sendToChat(job.chat, text);
    if (!sent.success) throw new Error(sent.error ?? "send failed");
  });
  recordSend(dir, job, now, log, result);
}

function recordSend(dir: string, job: ChatJob, now: Date, log: (message: string) => void, result: DeliveryResult): void {
  if (result.outcome === "unknown") {
    const detail = result.error === undefined ? "" : `: ${redactTokens(result.error)}`;
    log(`WARN: scheduled job ${job.id} was not confirmed and is not sent again${detail}`);
  }
  appendAudit(dir, { sender: "schedule", kind: "schedule", outcome: result.outcome, detail: job.id }, now);
}
