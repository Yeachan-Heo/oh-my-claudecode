/** Types of the check queue (scripts/lib/check-queue.mjs). */

/** A process named by a ticket. `start` is its start identity, or null when it cannot be read. */
export interface CheckTicketIdentity {
  pid: number;
  start: string | null;
}

/** The process that holds a slot: `process` for a command run, `tool` for a tool call. */
export interface CheckTicketHolder extends CheckTicketIdentity {
  kind: 'process' | 'tool';
}

/** One waiting or holding run. Times are epoch milliseconds. */
export interface CheckTicket {
  version: 1;
  id: string;
  state: 'waiting' | 'holding';
  /** The kind of check, such as `vitest`; never the whole command. */
  label: string;
  cwd: string;
  pid_namespace: string | null;
  session_id: string | null;
  agent_id: string | null;
  tool_use_id: string | null;
  owner: CheckTicketIdentity;
  holder: CheckTicketHolder | null;
  created_at: number;
  granted_at: number | null;
}

export interface CheckQueueList {
  slots: number;
  /** Ordered by grant time. */
  holding: CheckTicket[];
  /** Ordered by creation. */
  waiting: CheckTicket[];
}

export interface CheckSlotWait {
  /** 1-based place of this run among the waiting runs. */
  position: number;
  waiting: number;
  slots: number;
}

export interface CheckSlot {
  status: 'acquired' | 'bypassed';
  /** Why the run goes without a slot; set when bypassed. */
  reason?: string;
  /** Environment for the command: OMC_CHECK_QUEUE_HELD=1 when a slot is held, so the command's own checks do not wait. */
  env: Record<string, string>;
  /** Frees the slot. Safe to call more than once and on a bypassed result. */
  release(): void;
}

/** The number of slots: OMC_CHECK_QUEUE_SLOTS from 1 to 64, else one per 4 cores and per 4 GiB, whichever is less, at least 1. */
export function checkQueueSlots(env: NodeJS.ProcessEnv, cores: number, totalBytes: number): number;

/** Adds a waiting ticket for this process to the queue. */
export function enqueueCheckTicket(options: { label: string; cwd: string }): CheckTicket;

/**
 * Waits until the ticket is granted a slot. Resolves 'acquired', or 'timeout' after maxWaitMs (the ticket is then removed).
 * Rejects with an AbortError when the signal aborts (the ticket is removed).
 */
export function waitForCheckSlot(options: {
  ticket: CheckTicket;
  maxWaitMs: number;
  onWait?: (wait: CheckSlotWait) => void;
  signal?: AbortSignal;
}): Promise<'acquired' | 'timeout'>;

/**
 * Asks for a check slot for the command (argv; its basename labels the ticket). Bypassed with a reason when the queue is off or cannot
 * be used. Rejects with a TypeError for an invalid command, and with an AbortError when the signal aborts the wait.
 */
export function acquireCheckSlot(options: {
  command: string[];
  cwd?: string;
  onWait?: (wait: CheckSlotWait) => void;
  signal?: AbortSignal;
  maxWaitMs?: number;
}): Promise<CheckSlot>;

/** The slots and the live holding and waiting tickets. Dead tickets are removed first. Throws when the queue is busy. */
export function listCheckTickets(): CheckQueueList;
