import { describe, expect, it } from 'vitest';
import type { ChatEvent } from '../types.js';
import { DEFAULT_WINDOW_OPTIONS, WindowCollector } from '../windows.js';

const message = (id: string, text: string, extra: Partial<ChatEvent> = {}): ChatEvent =>
  ({ chatId: 'C1', chatName: 'general', author: 'ann', ts: 1, text, kind: 'message', id, direct: false, ...extra }) as ChatEvent;

describe('window collector guards (06.6)', () => {
  it('an unsend without a target id leaves the open window as it is', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(message('m1', 'hello'), 1000);
    collector.add(message('u1', '', { kind: 'unsend' }), 1100);

    const handed = collector.drain();
    expect(handed).toHaveLength(1);
    expect(handed[0].lines.map((line) => line.id)).toEqual(['m1']);
  });

  it('forgets a closed thread once it has been quiet for a conversation gap', () => {
    const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
    collector.add(message('m1', 'hi', { thread: 'T1' }), 1000);
    collector.tick(1000 + DEFAULT_WINDOW_OPTIONS.quietMs);
    collector.tick(1000 + DEFAULT_WINDOW_OPTIONS.quietMs + DEFAULT_WINDOW_OPTIONS.conversationGapMs);

    expect((collector as unknown as { states: Map<string, unknown> }).states.size).toBe(0);
  });
});
