import { describe, it, expect } from 'vitest';
import { guardTokens, judgeWrite, selectCandidates, CANDIDATE_LIMIT, type WriteCandidate, type WriteInput } from '../verdict.js';

function candidate(overrides: Partial<WriteCandidate> & Pick<WriteCandidate, 'id' | 'title' | 'text'>): WriteCandidate {
  return { kind: 'wiki', tags: ['deploy'], category: 'reference', ...overrides };
}

function input(overrides: Partial<WriteInput> & Pick<WriteInput, 'title' | 'text'>): WriteInput {
  return { kind: 'wiki', tags: ['deploy'], category: 'reference', ...overrides };
}

describe('guardTokens', () => {
  it('lowercases words and keeps versions, paths and key=value parts apart', () => {
    const tokens = guardTokens('Use Node v20.1.0 from src/app.ts, api_key=abc');
    expect(tokens.has('node')).toBe(true);
    expect(tokens.has('v20.1.0')).toBe(true);
    expect(tokens.has('src/app.ts')).toBe(true);
    expect(tokens.has('api_key')).toBe(true);
    expect(tokens.has('abc')).toBe(true);
    expect(tokens.has('Use')).toBe(false);
  });
});

describe('judgeWrite', () => {
  it('reports a duplicate for the same words in another case', () => {
    const judgement = judgeWrite(
      input({ title: 'Build', text: 'Build uses npm' }),
      [candidate({ id: 'wiki:build', title: 'build', text: 'build USES npm' })],
    );
    expect(judgement).toEqual({ verdict: 'duplicate', with: ['wiki:build'] });
  });

  it('reports a duplicate when the new text is contained in the old one', () => {
    const judgement = judgeWrite(
      input({ title: 'Use Vitest', text: '' }),
      [candidate({ id: 'wiki:vitest', title: 'Testing', text: 'Use Vitest for unit tests' })],
    );
    expect(judgement.verdict).toBe('duplicate');
  });

  it('reports refines when the new text keeps every word of the old one and adds more', () => {
    const judgement = judgeWrite(
      input({ title: 'Testing', text: 'Use Vitest for unit tests' }),
      [candidate({ id: 'wiki:testing', title: 'Testing', text: 'Use Vitest' })],
    );
    expect(judgement).toEqual({ verdict: 'refines', with: ['wiki:testing'] });
  });

  it('reports a conflict when the same subject has another weekday', () => {
    const judgement = judgeWrite(
      input({ kind: 'wiki', title: 'Deploy', text: 'Deploy odbywa się w piątek' }),
      [candidate({ id: 'wiki:deploy', title: 'Deploy', text: 'Deploy odbywa się w czwartek' })],
    );
    expect(judgement).toEqual({ verdict: 'conflict', with: ['wiki:deploy'] });
  });

  it('reports a conflict when a negation is added to the same sentence', () => {
    const judgement = judgeWrite(
      input({ title: 'Deploy', text: 'Deploy odbywa się w czwartek' }),
      [candidate({ id: 'note:1', kind: 'note', title: 'Deploy', text: 'Deploy nie odbywa się w czwartek' })],
    );
    expect(judgement.verdict).toBe('conflict');
  });

  it('reports a conflict when only the number differs', () => {
    const judgement = judgeWrite(
      input({ title: 'Port', text: 'Set the port to 4000' }),
      [candidate({ id: 'wiki:port', title: 'Port', text: 'Set the port to 3000' })],
    );
    expect(judgement).toEqual({ verdict: 'conflict', with: ['wiki:port'] });
  });

  it('reports merge for the same wiki title when the texts do not relate', () => {
    const judgement = judgeWrite(
      input({ title: 'Auth', text: 'Session cookies rotate hourly' }),
      [candidate({ id: 'wiki:auth', title: 'Auth', text: 'JWT tokens expire' })],
    );
    expect(judgement).toEqual({ verdict: 'merge', with: ['wiki:auth'] });
  });

  it('reports clear when no candidate shares a tag or the category', () => {
    const judgement = judgeWrite(
      input({ title: 'Deploy', text: 'Deploy odbywa się w czwartek', tags: ['deploy'], category: 'decision' }),
      [candidate({ id: 'wiki:db', title: 'Deploy', text: 'Deploy odbywa się w piątek', tags: ['db'], category: 'reference' })],
    );
    expect(judgement).toEqual({ verdict: 'clear', with: [] });
  });

  it('reports clear for blank text', () => {
    const judgement = judgeWrite(
      input({ title: '', text: '   ' }),
      [candidate({ id: 'wiki:x', title: 'x', text: 'x' })],
    );
    expect(judgement).toEqual({ verdict: 'clear', with: [] });
  });
});

describe('selectCandidates', () => {
  it('keeps at most CANDIDATE_LIMIT candidates, best word overlap first', () => {
    const candidates = Array.from({ length: 8 }, (_, index) => candidate({
      id: `wiki:p${index}`,
      title: `Page ${index}`,
      text: index < 2 ? 'deploy window thursday' : `deploy unrelated${index}`,
    }));
    const selected = selectCandidates(input({ title: 'Deploy', text: 'deploy window thursday' }), candidates);
    expect(selected).toHaveLength(CANDIDATE_LIMIT);
    expect(selected[0].id).toBe('wiki:p0');
    expect(selected[1].id).toBe('wiki:p1');
  });

  it('compares an untagged write with any candidate that shares a word', () => {
    const selected = selectCandidates(
      { kind: 'notepad', title: 'Priority Context', text: 'thursday', tags: [] },
      [candidate({ id: 'wiki:x', title: 'Database', text: 'postgres thursday', tags: ['db'], category: 'reference' })],
    );
    expect(selected.map(entry => entry.id)).toEqual(['wiki:x']);
  });

  it('drops a candidate with a shared tag but no shared word', () => {
    const selected = selectCandidates(
      input({ title: 'Deploy', text: 'thursday' }),
      [candidate({ id: 'wiki:other', title: 'Database', text: 'postgres only' })],
    );
    expect(selected).toEqual([]);
  });

  it('compares a directive with a wiki page that shares a word', () => {
    const judgement = judgeWrite(
      input({ kind: 'directive', title: 'Deploy', text: 'Deploy only on friday', tags: [], category: null }),
      [candidate({ id: 'wiki:deploy', title: 'Deploy', text: 'Deploy only on thursday' })],
    );
    expect(judgement.verdict).not.toBe('clear');
  });

  it('reports a conflict when a value word on, as a subset of the old text, is dropped', () => {
    const judgement = judgeWrite(
      input({ title: 'Deploy', text: 'Deploy runs friday at noon' }),
      [candidate({ id: 'wiki:deploy', title: 'Deploy', text: 'Deploy runs on friday at noon' })],
    );
    expect(judgement).toEqual({ verdict: 'conflict', with: ['wiki:deploy'] });
  });

  it('reports a conflict when the English negation no, as a subset of the old text, is dropped', () => {
    const judgement = judgeWrite(
      input({ title: 'Deploy', text: 'Deploy runs friday at noon' }),
      [candidate({ id: 'wiki:deploy', title: 'Deploy', text: 'Deploy runs no friday at noon' })],
    );
    expect(judgement).toEqual({ verdict: 'conflict', with: ['wiki:deploy'] });
  });

  it('reports a conflict when the Polish affirmation tak, as a subset of the old text, is dropped', () => {
    const judgement = judgeWrite(
      input({ title: 'Deploy', text: 'Deploy odbywa się w czwartek' }),
      [candidate({ id: 'wiki:deploy', title: 'Deploy', text: 'Deploy odbywa się w czwartek tak' })],
    );
    expect(judgement).toEqual({ verdict: 'conflict', with: ['wiki:deploy'] });
  });
});
