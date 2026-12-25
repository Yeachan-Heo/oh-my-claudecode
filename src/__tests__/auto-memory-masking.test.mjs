// The autonomous memory masks a secret before every cut of the text it sends or writes: the entry cut (clip), the cut of the whole
// transcript (condense) and the 200-character cut of a skill description (skillDraft). A token of 40 characters is placed so that
// each cut would split it, and the output must hold no part of it that the patterns would not match.
import { describe, expect, it } from 'vitest';
import { condense, skillDraft } from '../../scripts/auto-memory.mjs';

const TOKEN = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij';
const FILLER = 'ab '.repeat(496);

describe('auto memory masks before every cut', () => {
  it('masks a token that the per-entry cut would split', () => {
    // 1990 characters, then the token: the entry is 2030 characters. The mask replaces the token whole first (2004 characters),
    // then clip cuts at 2000, so the output keeps the start of the mask, "ghp_[REDAC", and no part of the token. Cutting first
    // would keep "ghp_ABCDEF", which the patterns do not match, and the token would leak.
    const out = condense([{ kind: 'user', text: 'word '.repeat(398) + TOKEN }]);
    expect(out).toContain('ghp_[REDAC');
    expect(out).not.toContain('ABCDEF');
  });

  it('masks a token that the whole-transcript cut would split', () => {
    // The transcript is 61031 characters and keeps its newest 60000: the window starts 21 characters into the token.
    const entries = [
      { kind: 'text', text: 'ab '.repeat(333) + TOKEN },
      ...Array.from({ length: 39 }, () => ({ kind: 'text', text: FILLER })),
      { kind: 'text', text: 'ab '.repeat(489) + 'ab' },
    ];
    const out = condense(entries);
    expect(out).toContain('ghp_[REDACTED]');
    expect(out).not.toContain(TOKEN.slice(21));
  });

  it('masks a token that the 200-character description cut would split', () => {
    // 190 characters of words, then the token: the cut keeps its first 10 characters, which the patterns do not match alone.
    const draft = skillDraft({ name: 'release-checklist', body: 'word '.repeat(38) + TOKEN });
    const description = draft.split('\n').find((line) => line.startsWith('description:'));
    expect(description).toBeDefined();
    expect(description).not.toContain('ABCDEF');
  });
});
