import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelToolDefinition } from './channel-sources.js';

/** A durable event is sent again at most this many times, then it moves to dead.jsonl. */
export const MAX_REDELIVERIES = 3;

export interface PendingChannelEvent {
  eventId: string;
  content: string;
  meta: Record<string, string | number>;
  redeliveries: number;
  /** The reply data of the source. It is not sent to the session. */
  reply?: unknown;
}

/**
 * The events of one durable source. An event waits in `pending.jsonl` from the moment it is sent until
 * the model acknowledges it with channel_ack.
 */
export class PendingChannelStore {
  private readonly pendingPath: string;
  private readonly deadPath: string;
  /** Ids whose send went out in this process. Cleared when the event is acknowledged, so it is bounded by the pending rows. */
  private readonly sent = new Set<string>();
  /** Sends in flight by id: a repeat that arrives meanwhile waits for the first send instead of sending again. */
  private readonly sending = new Map<string, Promise<void>>();

  constructor(private readonly dir: string) {
    this.pendingPath = join(dir, 'pending.jsonl');
    this.deadPath = join(dir, 'dead.jsonl');
  }

  /** Stores the event as pending. Returns false, and stores nothing, when an event with this id is already pending. */
  append(event: Omit<PendingChannelEvent, 'redeliveries'>): boolean {
    if (this.read().some((row) => row.eventId === event.eventId)) return false;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const row: PendingChannelEvent = { ...event, redeliveries: 0 };
    appendFileSync(this.pendingPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    return true;
  }

  /**
   * Stores the event as pending and sends it through `send`. An id whose send already went out in this process is not sent
   * again. An id whose send failed, or that a previous start left pending, is sent now. A failed send rejects and leaves
   * the event pending.
   */
  deliver(
    event: Omit<PendingChannelEvent, 'redeliveries'>,
    send: () => Promise<void>,
  ): Promise<void> {
    const running = this.sending.get(event.eventId);
    if (running) return running;
    if (!this.append(event) && this.sent.has(event.eventId)) return Promise.resolve();
    const attempt = send()
      .then(() => {
        this.sent.add(event.eventId);
      })
      .finally(() => {
        this.sending.delete(event.eventId);
      });
    this.sending.set(event.eventId, attempt);
    return attempt;
  }

  /** Removes the event. Returns false when no pending event has this id. */
  ack(eventId: string): boolean {
    const rows = this.read();
    const kept = rows.filter((row) => row.eventId !== eventId);
    if (kept.length === rows.length) return false;
    this.sent.delete(eventId);
    this.write(kept);
    return true;
  }

  /**
   * Run once per server start, before new events. Each pending event counts one redelivery and is returned
   * for sending. An event that already has MAX_REDELIVERIES moves to dead.jsonl.
   */
  takeForRedelivery(): PendingChannelEvent[] {
    const rows = this.read();
    const kept: PendingChannelEvent[] = [];
    for (const row of rows) {
      if (row.redeliveries >= MAX_REDELIVERIES) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        appendFileSync(this.deadPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      } else {
        kept.push({ ...row, redeliveries: row.redeliveries + 1 });
      }
    }
    if (rows.length > 0) this.write(kept);
    return kept;
  }

  private read(): PendingChannelEvent[] {
    let text: string;
    try {
      text = readFileSync(this.pendingPath, 'utf8');
    } catch {
      return [];
    }
    const rows: PendingChannelEvent[] = [];
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue;
      const row = parsePendingRow(line);
      if (row) rows.push(row);
    }
    return rows;
  }

  private write(rows: readonly PendingChannelEvent[]): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const staged = `${this.pendingPath}.tmp`;
    writeFileSync(staged, rows.map((row) => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
    renameSync(staged, this.pendingPath);
  }
}

/** The channel_ack tool: acknowledges an event in whichever durable source sent it. */
export function channelAckTool(stores: readonly PendingChannelStore[]): ChannelToolDefinition {
  return {
    name: 'channel_ack',
    description: 'Acknowledge a channel event after you have handled it. Pass the event_id from the event meta.',
    inputSchema: {
      type: 'object',
      properties: { event_id: { type: 'string', description: 'event_id from the channel event meta' } },
      required: ['event_id'],
    },
    handler: async (args) => {
      const eventId = args.event_id;
      if (typeof eventId !== 'string' || eventId.length === 0) throw new Error('event_id must be a non-empty string');
      return stores.some((store) => store.ack(eventId))
        ? 'acknowledged'
        : `no pending event with event_id ${eventId}`;
    },
  };
}

function parsePendingRow(line: string): PendingChannelEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Partial<PendingChannelEvent>;
  if (typeof row.eventId !== 'string' || typeof row.content !== 'string' || typeof row.meta !== 'object' || row.meta === null) {
    return null;
  }
  if (typeof row.redeliveries !== 'number') return null;
  return { eventId: row.eventId, content: row.content, meta: row.meta, redeliveries: row.redeliveries, reply: row.reply };
}
