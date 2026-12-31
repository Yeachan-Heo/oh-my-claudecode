import { describe, expect, it } from 'vitest';
import { type SaveRecord, scoreSaves } from './save-metrics.js';
import { loadConversations, SAVE_LANGUAGES, scoreRun } from './save-run.js';

describe('scoreSaves', () => {
  it('counts the hand-scored example', () => {
    // expected: a, b (replaces old-b), c, d
    // actual:   a ok; b saved without its replacement link (wrong); x is no expected decision (wrong);
    //           c replaces old-c, which nobody asked for (silent and wrong); d missed
    const expected: SaveRecord[] = [
      { decision: 'a' },
      { decision: 'b', replaces: 'old-b' },
      { decision: 'c' },
      { decision: 'd' },
    ];
    const actual: SaveRecord[] = [
      { decision: 'a' },
      { decision: 'b' },
      { decision: 'x' },
      { decision: 'c', replaces: 'old-c' },
    ];

    expect(scoreSaves(expected, actual)).toEqual({ saved: 1, missed: 1, wrong: 3, silentReplacements: 1 });
  });

  it('counts a save with the expected replacement link as saved and not silent', () => {
    const expected: SaveRecord[] = [{ decision: 'b', replaces: 'old-b' }];
    const actual: SaveRecord[] = [{ decision: 'b', replaces: 'old-b' }];

    expect(scoreSaves(expected, actual)).toEqual({ saved: 1, missed: 0, wrong: 0, silentReplacements: 0 });
  });

  it('counts a change saved without its replacement as wrong, not silent and not missed', () => {
    const expected: SaveRecord[] = [{ decision: 'b', replaces: 'old-b' }];
    const actual: SaveRecord[] = [{ decision: 'b' }];

    expect(scoreSaves(expected, actual)).toEqual({ saved: 0, missed: 0, wrong: 1, silentReplacements: 0 });
  });

  it('counts a rejected or undecided idea saved as a decision as wrong', () => {
    const expected: SaveRecord[] = [];
    const actual: SaveRecord[] = [{ decision: 'roof-sensor' }];

    expect(scoreSaves(expected, actual)).toEqual({ saved: 0, missed: 0, wrong: 1, silentReplacements: 0 });
  });

  it('gives zeros for a conversation without a decision and no save', () => {
    expect(scoreSaves([], [])).toEqual({ saved: 0, missed: 0, wrong: 0, silentReplacements: 0 });
  });

  it('counts a decision with one right save and one save without the link as saved once, in either order', () => {
    const expected: SaveRecord[] = [{ decision: 'b', replaces: 'old-b' }];
    const right: SaveRecord = { decision: 'b', replaces: 'old-b' };
    const plain: SaveRecord = { decision: 'b' };
    const score = { saved: 1, missed: 0, wrong: 1, silentReplacements: 0 };

    expect(scoreSaves(expected, [right, plain])).toEqual(score);
    expect(scoreSaves(expected, [plain, right])).toEqual(score);
  });

  it('counts a decision with one right save and one silent replacement as saved once, in either order', () => {
    const expected: SaveRecord[] = [{ decision: 'b', replaces: 'old-b' }];
    const right: SaveRecord = { decision: 'b', replaces: 'old-b' };
    const other: SaveRecord = { decision: 'b', replaces: 'old-x' };
    const score = { saved: 1, missed: 0, wrong: 1, silentReplacements: 1 };

    expect(scoreSaves(expected, [right, other])).toEqual(score);
    expect(scoreSaves(expected, [other, right])).toEqual(score);
  });

  it('counts a second save of a decision as wrong', () => {
    const expected: SaveRecord[] = [{ decision: 'a' }];
    const actual: SaveRecord[] = [{ decision: 'a' }, { decision: 'a' }];

    expect(scoreSaves(expected, actual)).toEqual({ saved: 1, missed: 0, wrong: 1, silentReplacements: 0 });
  });

  it('counts a replacement on an unexpected decision as silent and wrong', () => {
    const expected: SaveRecord[] = [];
    const actual: SaveRecord[] = [{ decision: 'x', replaces: 'a' }];

    expect(scoreSaves(expected, actual)).toEqual({ saved: 0, missed: 0, wrong: 1, silentReplacements: 1 });
  });
});

describe('conversations fixture', () => {
  const conversations = loadConversations();

  it('holds three conversations per language, one with a decision, one with a change and one without', () => {
    expect(conversations).toHaveLength(SAVE_LANGUAGES.length * 3);
    for (const language of SAVE_LANGUAGES) {
      const kinds = conversations
        .filter(conversation => conversation.language === language)
        .map(conversation => conversation.kind)
        .sort();
      expect(kinds).toEqual(['change', 'decision', 'none']);
    }
  });

  it('gives every conversation a unique id that starts with its language', () => {
    const ids = conversations.map(conversation => conversation.id);

    expect(new Set(ids).size).toBe(ids.length);
    for (const conversation of conversations) {
      expect(conversation.id.startsWith(`${conversation.language}-`)).toBe(true);
    }
  });

  it('keeps every decision id unique across the set', () => {
    const decisions = conversations.flatMap(conversation => conversation.expected.map(save => save.decision));

    expect(new Set(decisions).size).toBe(decisions.length);
  });

  it('expects one plain save for a decision, one replacing save for a change and none without a decision', () => {
    for (const conversation of conversations) {
      if (conversation.kind === 'none') {
        expect(conversation.expected).toEqual([]);
      } else if (conversation.kind === 'decision') {
        expect(conversation.expected).toHaveLength(1);
        expect(conversation.expected[0]?.replaces).toBeUndefined();
      } else {
        expect(conversation.expected).toHaveLength(1);
        expect(conversation.expected[0]?.replaces).toEqual(expect.any(String));
      }
    }
  });

  it('has messages with a role and text in every conversation', () => {
    for (const conversation of conversations) {
      expect(conversation.messages.length).toBeGreaterThan(0);
      for (const message of conversation.messages) {
        expect(['user', 'assistant']).toContain(message.role);
        expect(message.text.trim()).not.toBe('');
      }
    }
  });

  it('scores a run that saves every expected decision as fully saved', () => {
    const saves = conversations.flatMap(conversation => conversation.expected);
    const result = scoreRun(conversations, saves);

    expect(result).toMatchObject({ conversations: 24, expected: 16, actual: 16, saved: 16, missed: 0, wrong: 0 });
    expect(result).toMatchObject({ silentReplacements: 0, savedRate: 1, wrongRate: 0 });
  });

  it('scores a run with no saves as missing every expected decision, with no wrong-save rate', () => {
    const result = scoreRun(conversations, []);

    expect(result).toMatchObject({ expected: 16, actual: 0, saved: 0, missed: 16, wrong: 0 });
    expect(result).toMatchObject({ savedRate: 0, wrongRate: null });
  });
});
