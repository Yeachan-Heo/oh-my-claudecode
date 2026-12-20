import { existsSync, readFileSync } from 'node:fs';
import { appendCoordinatorEvent, coordinatorEventsPath } from '../../scripts/lib/coordinator-events.mjs';

/**
 * Reader of the event log. A row's sequence number is its line number (1-based) in the file: the rows are only ever
 * appended, so a number never moves. A line that is not JSON (a write cut short) keeps its number and is skipped.
 */

export interface CoordinatorEvent {
  seq: number;
  event_id: string;
  created_at: string;
  type: string;
  session_id?: string;
  [field: string]: unknown;
}

export { appendCoordinatorEvent };

const MAX_LIMIT = 500;
const POLL_MS = 100;

export function readEvents(key: string, afterSeq = 0, limit = 100): CoordinatorEvent[] {
  return scanEvents(key, afterSeq, Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT));
}

/** Every row of the log, oldest first. For readers that must see all of it (open gates, expiries), not a page. */
export function readAllEvents(key: string): CoordinatorEvent[] {
  return scanEvents(key, 0, Number.POSITIVE_INFINITY);
}

function scanEvents(key: string, afterSeq: number, cap: number): CoordinatorEvent[] {
  const path = coordinatorEventsPath(key);
  if (!existsSync(path)) return [];
  const rows: CoordinatorEvent[] = [];
  const lines = readFileSync(path, 'utf8').split('\n');
  for (let index = 0; index < lines.length && rows.length < cap; index++) {
    const seq = index + 1;
    if (seq <= afterSeq || lines[index] === '') continue;
    try {
      const row = JSON.parse(lines[index]) as Record<string, unknown>;
      rows.push({ ...row, seq } as CoordinatorEvent);
    } catch {
      // a cut-short line: the number stays with it, the row is not returned
    }
  }
  return rows;
}

/** The highest sequence number of the log (0 when there are no rows). */
export function lastSeq(key: string): number {
  const path = coordinatorEventsPath(key);
  if (!existsSync(path)) return 0;
  const text = readFileSync(path, 'utf8');
  if (text === '') return 0;
  return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
}

/** Waits up to timeoutMs for the first row after afterSeq. Returns the rows found, and timed_out when none came in time. */
export async function watchEvents(key: string, afterSeq: number, timeoutMs: number): Promise<{ events: CoordinatorEvent[]; timed_out: boolean }> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const events = readEvents(key, afterSeq, MAX_LIMIT);
    if (events.length > 0) return { events, timed_out: false };
    if (Date.now() >= deadline) return { events: [], timed_out: true };
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

