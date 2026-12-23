import { CONVERSATION_GAP_MS, DEFAULT_MAX_AGE_MS, DEFAULT_MAX_LINES, DEFAULT_QUIET_MS } from './constants.js';
import type { ChatEvent } from './types.js';

/**
 * Groups chat events into windows, the unit the model reads. Rules follow the windowing of the claude-mem iMessage
 * observer (docs/imessage-group-observer.md, Apache-2.0): a window is handed over after the chat is quiet for a
 * while, when it holds enough lines, or when it is old enough; a long silence starts a new conversation.
 * Edits, unsends and tapbacks change only the window that is still open. The collector is pure and takes the clock as
 * an argument, so tests drive it without timers.
 */

export interface WindowOptions {
  /** Hand a window over once its chat has been quiet this long. */
  quietMs: number;
  /** Hand a window over once it holds this many lines. */
  maxLines: number;
  /** Hand a window over once its first line is this old. */
  maxAgeMs: number;
  /** A silence this long ends a conversation. */
  conversationGapMs: number;
}

export const DEFAULT_WINDOW_OPTIONS: WindowOptions = {
  quietMs: DEFAULT_QUIET_MS,
  maxLines: DEFAULT_MAX_LINES,
  maxAgeMs: DEFAULT_MAX_AGE_MS,
  conversationGapMs: CONVERSATION_GAP_MS,
};

export interface WindowLine {
  id: string;
  ts: number;
  author: string;
  kind: 'message' | 'reaction';
  text: string;
  /** For a reaction: the message it is on. */
  targetId?: string;
}

export interface ChatWindow {
  /** Identifies the chat and, for Slack, the thread. */
  key: string;
  chatId: string;
  chatName: string;
  thread?: string;
  direct: boolean;
  /** 1-based number of the conversation this window belongs to inside its chat. */
  conversation: number;
  /** Clock time when the window was opened. */
  openedAt: number;
  lines: WindowLine[];
}

export function windowKey(event: Pick<ChatEvent, 'chatId' | 'thread'>): string {
  return JSON.stringify([event.chatId, event.thread ?? null]);
}

/** A window key is [chatId, thread]; a thread window has a thread. */
function isThreadKey(key: string): boolean {
  return (JSON.parse(key) as [string, string | null])[1] !== null;
}

interface ChatState {
  open: ChatWindow | null;
  conversation: number;
  /** Clock time of the last change in this chat, open window or not. */
  lastAt: number | null;
}

export class WindowCollector {
  private readonly states = new Map<string, ChatState>();

  constructor(private readonly options: WindowOptions) {}

  /** Apply one event. Returns the windows that must be handed over now. */
  add(event: ChatEvent, now: number): ChatWindow[] {
    const key = windowKey(event);
    const state = this.stateOf(key);
    switch (event.kind) {
      case 'message':
        return this.addMessage(event, now, key, state);
      case 'edit':
        this.edit(event, now, state);
        return [];
      case 'unsend':
        this.unsend(event, state);
        return [];
      case 'reaction':
        this.react(event, now, state);
        return [];
      case 'unreaction':
        this.unreact(event, state);
        return [];
      default:
        return [];
    }
  }

  /** Hand over the windows whose chat has gone quiet or that are too old. */
  tick(now: number): ChatWindow[] {
    const handed: ChatWindow[] = [];
    for (const [key, state] of this.states) {
      if (state.open && state.lastAt !== null && (now - state.lastAt >= this.options.quietMs || now - state.open.openedAt >= this.options.maxAgeMs)) {
        handed.push(this.handOver(state));
      }
      // A closed thread that has been quiet for a conversation gap is forgotten; a chat keeps its conversation number.
      if (!state.open && isThreadKey(key) && (state.lastAt === null || now - state.lastAt >= this.options.conversationGapMs)) {
        this.states.delete(key);
      }
    }
    return handed;
  }

  /** Hand over the open window of one chat or thread if it has gone quiet or is too old at `now`; other chats are left alone. */
  tickKey(key: string, now: number): ChatWindow[] {
    const state = this.states.get(key);
    if (!state?.open || state.lastAt === null) return [];
    if (now - state.lastAt >= this.options.quietMs || now - state.open.openedAt >= this.options.maxAgeMs) return [this.handOver(state)];
    return [];
  }

  /** Hand over every open window, for a clean shutdown. */
  drain(): ChatWindow[] {
    const handed: ChatWindow[] = [];
    for (const state of this.states.values()) {
      if (state.open && state.open.lines.length > 0) handed.push(this.handOver(state));
      else state.open = null;
    }
    return handed;
  }

  /** The keys of the chats and threads that have an open window. */
  openKeys(): string[] {
    return [...this.states].filter(([, state]) => state.open !== null).map(([key]) => key);
  }

  /** Whether the chat or thread has an open window. */
  isOpen(key: string): boolean {
    return Boolean(this.states.get(key)?.open);
  }

  private stateOf(key: string): ChatState {
    let state = this.states.get(key);
    if (!state) {
      state = { open: null, conversation: 1, lastAt: null };
      this.states.set(key, state);
    }
    return state;
  }

  private addMessage(event: ChatEvent, now: number, key: string, state: ChatState): ChatWindow[] {
    if (!state.open) {
      if (state.lastAt !== null && now - state.lastAt >= this.options.conversationGapMs) state.conversation += 1;
      state.open = {
        key,
        chatId: event.chatId,
        chatName: event.chatName,
        thread: event.thread,
        direct: event.direct,
        conversation: state.conversation,
        openedAt: now,
        lines: [],
      };
    }
    state.open.lines.push({ id: event.id, ts: event.ts, author: event.author, kind: 'message', text: event.text });
    state.lastAt = now;
    if (state.open.lines.length >= this.options.maxLines) return [this.handOver(state)];
    return [];
  }

  private edit(event: ChatEvent, now: number, state: ChatState): void {
    const line = state.open?.lines.find(candidate => candidate.kind === 'message' && candidate.id === event.targetId);
    if (!line) return;
    line.text = event.text;
    state.lastAt = now;
  }

  private unsend(event: ChatEvent, state: ChatState): void {
    const open = state.open;
    // Without a target there is no message to remove; the open window stays as it is.
    if (!open || event.targetId === undefined) return;
    // The message goes, and so do the tapbacks on it.
    open.lines = open.lines.filter(line => line.id !== event.targetId && line.targetId !== event.targetId);
    if (open.lines.length === 0) state.open = null;
  }

  private react(event: ChatEvent, now: number, state: ChatState): void {
    const open = state.open;
    if (!open || !open.lines.some(line => line.kind === 'message' && line.id === event.targetId)) return;
    open.lines.push({ id: event.id, ts: event.ts, author: event.author, kind: 'reaction', text: event.text, targetId: event.targetId });
    state.lastAt = now;
  }

  private unreact(event: ChatEvent, state: ChatState): void {
    const open = state.open;
    if (!open) return;
    open.lines = open.lines.filter(line => !(line.kind === 'reaction'
      && line.targetId === event.targetId && line.author === event.author && line.text === event.text));
  }

  private handOver(state: ChatState): ChatWindow {
    const window = state.open!;
    state.open = null;
    return window;
  }
}

/** How a window is handed over: a live window keeps the queue's limits, a history read (replay) keeps none. */
export interface Delivery {
  replay: boolean;
  /** Called with the window once it is written. Not called when the write failed. */
  onStored?: (window: ChatWindow) => void;
}

export const LIVE_DELIVERY: Delivery = { replay: false };

export interface QueuedWindow {
  window: ChatWindow;
  queuedAt: number;
  delivery: Delivery;
  /** Writes tried before this one. */
  attempts: number;
}

/**
 * Handed-over windows waiting for the model. A full queue refuses the newest live window; an old live window is skipped.
 * A live window goes ahead of the history reads still waiting (see nextIndex).
 */
export class WindowQueue {
  private readonly items: QueuedWindow[] = [];

  constructor(
    private readonly limit: number,
    private readonly maxWaitMs: number,
    private readonly log: (message: string) => void,
  ) {}

  get size(): number {
    return this.items.length;
  }

  push(window: ChatWindow, now: number, delivery: Delivery = LIVE_DELIVERY): boolean {
    // Only live windows count against the limit; a history read is never refused.
    if (!delivery.replay && this.items.filter(item => !item.delivery.replay).length >= this.limit) {
      this.log('skipped a window: the queue is full');
      return false;
    }
    this.items.push({ window, queuedAt: now, delivery, attempts: 0 });
    return true;
  }

  /** Puts back a window whose write failed. It goes to the end and is never refused for the limit. */
  retry(entry: QueuedWindow, now: number): void {
    this.items.push({ ...entry, queuedAt: now, attempts: entry.attempts + 1 });
  }

  take(now: number): QueuedWindow | undefined {
    for (;;) {
      const index = this.nextIndex();
      if (index < 0) return undefined;
      const [item] = this.items.splice(index, 1);
      if (!item.delivery.replay && now - item.queuedAt > this.maxWaitMs) {
        this.log('skipped a window that waited too long for the model');
        continue;
      }
      return item;
    }
  }

  /**
   * The index of the window to write next. A live window goes before the history reads queued ahead of it, unless an
   * earlier queued window of its chat is still waiting: the windows of one chat are written in the order they were
   * queued. Otherwise the oldest window goes.
   */
  private nextIndex(): number {
    if (this.items.length === 0) return -1;
    const chats = new Set<string>();
    for (let index = 0; index < this.items.length; index += 1) {
      const item = this.items[index];
      const chat = item.window.chatId;
      if (chats.has(chat)) continue;
      chats.add(chat);
      if (!item.delivery.replay) return index;
    }
    return 0;
  }
}
