/**
 * Scheduled turns of a chat. `/schedule <cron> <prompt>` stores a job of the chat, and the dispatcher runs each due job
 * once: the run and the send go through a delivery claim, so a restart after the claim sends the job once, and a send
 * that was started but not confirmed is never repeated. Only an adapter with canColdSend sends scheduled turns.
 *
 * Cron fields: minute hour day-of-month month day-of-week, in local time. Each field takes `*`, numbers, ranges
 * `a-b`, lists `a,b` and steps `*\/n` or `a-b/n`. Day-of-week 7 means Sunday, as 0 does.
 */

import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";
import { appendAudit, readChannelMemory, readChatState, recordRun, runsToday, sessionKeyFor } from "./chat-state.js";
import { deliverAsync, openClaimStore, type ClaimStore } from "./delivery-claims.js";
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

/** The claim key of one run of a job: the job and the time it is due. */
export function jobClaimKey(job: ChatJob): string {
  return `schedule:${job.id}:${job.nextRun}`;
}

/**
 * Runs each due job of the adapter's chats once, and moves it to its next time. A job whose chat has used its budget
 * for the day is moved on without a run. Does nothing for an adapter without canColdSend. Failures are logged without
 * their text, except for the redacted error of an unconfirmed send.
 */
export async function runDueChannelJobs(options: PersonaOptions, log: (message: string) => void = () => {}): Promise<void> {
  const adapter = options.adapter;
  if (adapter.canColdSend !== true) return;
  const adapterDir = join(options.stateRoot, "channels", adapter.id);
  if (!existsSync(adapterDir)) return;
  const store = openClaimStore(options.stateRoot, adapter.id, CLAIM_ACCOUNT);
  const now = options.now();

  for (const entry of readdirSync(adapterDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === CLAIM_ACCOUNT) continue;
    const dir = join(adapterDir, entry.name);
    const jobs = readJobs(dir);
    if (jobs.length === 0) continue;
    let changed = false;
    const kept: ChatJob[] = [];
    for (const job of jobs) {
      if (Date.parse(job.nextRun) > now.getTime()) {
        kept.push(job);
        continue;
      }
      await runJob(job, dir, store, options, now, log);
      kept.push({ ...job, nextRun: nextFire(parseCron(job.cron), now).toISOString() });
      changed = true;
    }
    if (changed) writeJobs(dir, kept);
  }
}

async function runJob(
  job: ChatJob,
  dir: string,
  store: ClaimStore,
  options: PersonaOptions,
  now: Date,
  log: (message: string) => void,
): Promise<void> {
  if (runsToday(dir, now) >= options.maxRunsPerDay) {
    appendAudit(dir, { sender: "schedule", kind: "schedule", outcome: "budget-exceeded", detail: job.id }, now);
    return;
  }
  const result = await deliverAsync(store, jobClaimKey(job), async () => {
    // The budget was checked just above, in the same step, so this run is within it.
    recordRun(dir, now);
    const state = readChatState(dir);
    const answer = await options.runTurn({
      sessionKey: sessionKeyFor(options.adapter.id, job.chat, state.generation),
      prompt: job.prompt,
      context: readChannelMemory(dir),
    });
    if (answer.trim() === "") return;
    const sent = await options.adapter.sendToChat(job.chat, answer);
    if (!sent.success) throw new Error(sent.error ?? "send failed");
  });
  if (result.outcome === "unknown") {
    const detail = result.error === undefined ? "" : `: ${redactTokens(result.error)}`;
    log(`WARN: scheduled job ${job.id} was not confirmed and is not sent again${detail}`);
  }
  appendAudit(dir, { sender: "schedule", kind: "schedule", outcome: result.outcome, detail: job.id }, now);
}
