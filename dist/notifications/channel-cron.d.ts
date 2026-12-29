/**
 * Scheduled turns of a chat. `/schedule <cron> <prompt>` stores a job of the chat, and the dispatcher runs each due job
 * once. The run waits in the chat's queue, shared with the chat's own turns. The send goes through a delivery claim
 * that is written before the run: a restart during the run replays the job once, and a send that was started but not
 * confirmed is never repeated. Only an adapter with canColdSend sends scheduled turns.
 *
 * Cron fields: minute hour day-of-month month day-of-week, in local time. Each field takes `*`, numbers, ranges
 * `a-b`, lists `a,b` and steps `*\/n` or `a-b/n`. Day-of-week 7 means Sunday, as 0 does.
 */
import type { PersonaOptions } from "./group-persona.js";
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
export declare function parseCron(expression: string): CronSpec;
/** The first whole minute after `after` that the spec matches, in local time. */
export declare function nextFire(spec: CronSpec, after: Date): Date;
/**
 * Stores a job in the chat directory, due at the first time its cron expression matches after `now`. Throws for a bad
 * cron expression, before anything is written.
 */
export declare function addChatJob(dir: string, chat: string, cron: string, prompt: string, now: Date): ChatJob;
/** The jobs of the chat directory, in the order they were added. */
export declare function listChatJobs(dir: string): ChatJob[];
/** Removes the job with this id. Returns false when the chat has no such job. */
export declare function removeChatJob(dir: string, id: string): boolean;
/** The claim key of one run of a job: the job and the time it is due. */
export declare function jobClaimKey(job: ChatJob): string;
/**
 * Runs each due job of the adapter's chats once, and moves it to its next time. A job whose chat has used its budget
 * for the day is moved on without a run. Does nothing for an adapter without canColdSend. Failures are logged without
 * their text, except for the redacted error of a run or of a send that was not confirmed. A chat with jobs still in
 * flight is skipped, so the call returns without waiting for it.
 */
export declare function runDueChannelJobs(options: PersonaOptions, log?: (message: string) => void): Promise<void>;
