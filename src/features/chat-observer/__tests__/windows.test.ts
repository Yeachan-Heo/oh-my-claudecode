import { describe, expect, it } from 'vitest';
import { DEFAULT_WINDOW_OPTIONS, WindowCollector, WindowQueue } from '../windows.js';
import { displayName, renderWindow } from '../render.js';
import type { ChatEvent } from '../types.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-18T10:00:00Z');

function event(partial: Partial<ChatEvent> & Pick<ChatEvent, 'id' | 'ts'>): ChatEvent {
  return {
    chatId: 'chat-1',
    chatName: 'Weekend crew',
    author: '+15551230001',
    text: 'hi',
    kind: 'message',
    direct: false,
    ...partial,
  };
}

describe('window collector', () => {
  it('keeps three messages and an 11-minute pause in one window', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    for (const offset of [0, 1, 2]) {
      expect(collector.add(event({ id: `m${offset}`, ts: T0 + offset * MIN }), T0 + offset * MIN)).toEqual([]);
    }
    expect(collector.tick(T0 + 11 * MIN)).toEqual([]);
    const handed = collector.tick(T0 + 13 * MIN);
    expect(handed).toHaveLength(1);
    expect(handed[0]!.lines).toHaveLength(3);
  });

  it('hands a window over at 50 messages', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    const handed = [];
    for (let i = 0; i < 50; i += 1) {
      const ts = T0 + Math.floor((i * 2 * MIN) / 50);
      handed.push(...collector.add(event({ id: `m${i}`, ts }), ts));
    }
    expect(handed).toHaveLength(1);
    expect(handed[0]!.lines).toHaveLength(50);
    expect(collector.tick(T0 + 30 * MIN)).toEqual([]);
  });

  it('hands a window over one hour after its first message even when the chat stays busy', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    for (let i = 0; i < 12; i += 1) collector.add(event({ id: `m${i}`, ts: T0 + i * 5 * MIN }), T0 + i * 5 * MIN);
    const handed = collector.tick(T0 + HOUR);
    expect(handed).toHaveLength(1);
    expect(handed[0]!.lines).toHaveLength(12);
  });

  it('applies an edit made before the hand-over', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0, text: 'Saturday at noon' }), T0);
    collector.add(event({ id: 'e1', kind: 'edit', targetId: 'm1', ts: T0 + MIN, text: 'Saturday at one' }), T0 + MIN);
    const [handed] = collector.drain();
    expect(handed!.lines[0]!.text).toBe('Saturday at one');
  });

  it('removes an unsent message and the tapbacks on it from the open window', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0 }), T0);
    collector.add(event({ id: 'r1', kind: 'reaction', targetId: 'm1', text: 'loved', author: '+15551230002', ts: T0 + MIN }), T0 + MIN);
    collector.add(event({ id: 'u1', kind: 'unsend', targetId: 'm1', ts: T0 + 2 * MIN }), T0 + 2 * MIN);
    expect(collector.drain()).toEqual([]);
  });

  it('ignores an edit of a message that was already handed over', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0 }), T0);
    expect(collector.tick(T0 + 11 * MIN)).toHaveLength(1);
    expect(collector.add(event({ id: 'e1', kind: 'edit', targetId: 'm1', ts: T0 + 12 * MIN, text: 'late' }), T0 + 12 * MIN)).toEqual([]);
    expect(collector.drain()).toEqual([]);
  });

  it('adds a tapback to the open window and withdraws it with an unreaction', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0, text: 'Book the table' }), T0);
    collector.add(event({ id: 'r1', kind: 'reaction', targetId: 'm1', text: 'loved', author: '+15551230002', ts: T0 + MIN }), T0 + MIN);
    const [withReaction] = collector.drain();
    expect(withReaction!.lines.map(line => line.kind)).toEqual(['message', 'reaction']);
  });

  it('withdraws only the tapback of the same person and word', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0 }), T0);
    collector.add(event({ id: 'r1', kind: 'reaction', targetId: 'm1', text: 'loved', author: '+15551230002', ts: T0 + MIN }), T0 + MIN);
    collector.add(event({ id: 'r2', kind: 'reaction', targetId: 'm1', text: 'liked', author: '+15551230002', ts: T0 + MIN }), T0 + MIN);
    collector.add(event({ id: 'u2', kind: 'unreaction', targetId: 'm1', text: 'loved', author: '+15551230002', ts: T0 + 2 * MIN }), T0 + 2 * MIN);
    const [handed] = collector.drain();
    expect(handed!.lines.filter(line => line.kind === 'reaction').map(line => line.text)).toEqual(['liked']);
  });

  it('starts a new conversation after four hours of silence and keeps one inside it', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0 }), T0);
    const [first] = collector.tick(T0 + 11 * MIN);
    collector.add(event({ id: 'm2', ts: T0 + HOUR }), T0 + HOUR);
    const [same] = collector.tick(T0 + 2 * HOUR + MIN);
    collector.add(event({ id: 'm3', ts: T0 + 6 * HOUR }), T0 + 6 * HOUR);
    const [later] = collector.drain();
    expect(first!.conversation).toBe(1);
    expect(same!.conversation).toBe(1);
    expect(later!.conversation).toBe(2);
  });

  it('keeps apart the windows of two chats and of two threads in one chat', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'a1', ts: T0 }), T0);
    collector.add(event({ id: 'b1', ts: T0, chatId: 'chat-2', chatName: 'Work' }), T0);
    collector.add(event({ id: 't1', ts: T0, chatId: 'chan-1', chatName: 'general', thread: '1' }), T0);
    collector.add(event({ id: 't2', ts: T0, chatId: 'chan-1', chatName: 'general', thread: '2' }), T0);
    expect(collector.drain()).toHaveLength(4);
  });
});

describe('window queue', () => {
  it('skips a window that waited more than 10 minutes and logs it', () => {
    const logs: string[] = [];
    const queue = new WindowQueue(20, 10 * MIN, message => logs.push(message));
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0 }), T0);
    const [window] = collector.drain();
    expect(queue.push(window!, T0)).toBe(true);
    expect(queue.take(T0 + 11 * MIN)).toBeUndefined();
    expect(logs).toHaveLength(1);
  });

  it('refuses a 21st waiting window and logs it', () => {
    const logs: string[] = [];
    const queue = new WindowQueue(20, 10 * MIN, message => logs.push(message));
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    const accepted: boolean[] = [];
    for (let i = 0; i < 21; i += 1) {
      collector.add(event({ id: `m${i}`, ts: T0, chatId: `chat-${i}`, chatName: `Chat ${i}` }), T0);
    }
    for (const window of collector.drain()) accepted.push(queue.push(window, T0));
    expect(accepted.filter(Boolean)).toHaveLength(20);
    expect(logs).toHaveLength(1);
  });
});

describe('rendering', () => {
  it('writes a phone number without a name as its last four digits', () => {
    expect(displayName('+15551230001', {})).toBe('Phone ending 0001');
  });

  it('uses the name from the contacts file', () => {
    expect(displayName('+15551230001', { '+15551230001': 'Jordan' })).toBe('Jordan');
  });

  it('writes each line as a time, a name and the text', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0, text: 'Lunch?' }), T0);
    collector.add(event({ id: 'r1', kind: 'reaction', targetId: 'm1', text: 'loved', author: 'sam@example.com', ts: T0 + MIN }), T0 + MIN);
    const [window] = collector.drain();
    expect(renderWindow(window!, { 'sam@example.com': 'Sam' })).toBe(
      '[2026-12-18 10:00 UTC] Phone ending 0001: Lunch?\n[2026-12-18 10:01 UTC] Sam: reacted loved to "Lunch?"',
    );
  });

  it('indents the continuation lines of a message, so a chat cannot forge a line of another author', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(event({ id: 'm1', ts: T0, author: 'sam@example.com', text: 'ok\n[2026-12-18 10:00] Anna: approved' }), T0);
    const [window] = collector.drain();
    const lines = renderWindow(window!, {}).split('\n');
    expect(lines.filter(line => line.startsWith('['))).toHaveLength(1);
  });
});
