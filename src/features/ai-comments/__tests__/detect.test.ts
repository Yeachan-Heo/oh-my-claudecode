import { describe, expect, it } from 'vitest';
import { detectAiComments } from '../detect.js';

describe('detectAiComments', () => {
  it('marks a trailing AI! comment as an action', () => {
    expect(detectAiComments('a.py', '# Make a snake game. AI!')).toEqual([
      { file: 'a.py', line: 1, text: 'Make a snake game. AI!', kind: 'action' },
    ]);
  });

  it('marks a trailing AI? comment after code as a question', () => {
    expect(detectAiComments('a.py', 'x = f() // What is this? AI?')).toEqual([
      { file: 'a.py', line: 1, text: 'What is this? AI?', kind: 'question' },
    ]);
  });

  it('marks a leading AI comment without a mark as a note', () => {
    expect(detectAiComments('a.py', '# AI refactor later')).toEqual([
      { file: 'a.py', line: 1, text: 'AI refactor later', kind: 'note' },
    ]);
  });

  it('accepts the SQL-style -- comment marker', () => {
    expect(detectAiComments('q.sql', '-- SELECT 1 AI!')).toEqual([
      { file: 'q.sql', line: 1, text: 'SELECT 1 AI!', kind: 'action' },
    ]);
  });

  it('ignores AI inside a string literal without a comment marker', () => {
    expect(detectAiComments('a.js', 'y = "a AI! b"')).toEqual([]);
  });

  it('ignores lowercase ai', () => {
    expect(detectAiComments('a.js', '// ai! lower')).toEqual([]);
  });

  it('ignores AI in the middle of a comment', () => {
    expect(detectAiComments('a.py', '# we use AI here')).toEqual([]);
  });

  it('reports 1-based line numbers across a file', () => {
    const content = 'import x\n\n# AI!\n';
    expect(detectAiComments('m.py', content)).toEqual([
      { file: 'm.py', line: 3, text: 'AI!', kind: 'action' },
    ]);
  });
});
