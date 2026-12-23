import { describe, expect, it } from 'vitest';
import { buildAiCommentPrompt, detectAiComments } from '../detect.js';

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

  it('ignores a marker inside a quoted string on a line that also has a later comment', () => {
    expect(detectAiComments('a.py', 'msg = "see #1 AI!"\n')).toEqual([]);
    expect(detectAiComments('a.py', 'msg = "see #1" # AI!\n')).toEqual([expect.objectContaining({ line: 1, kind: 'action' })]);
  });

  it('finds the comment after a marker that is not its start: a flag, a decrement, a division or a colour before it', () => {
    expect(detectAiComments('a.sh', 'docker run --rm img  # AI! pin the version')).toEqual([
      { file: 'a.sh', line: 1, text: 'AI! pin the version', kind: 'action' },
    ]);
    expect(detectAiComments('a.js', 'n--; // AI! check underflow')).toEqual([
      { file: 'a.js', line: 1, text: 'AI! check underflow', kind: 'action' },
    ]);
    expect(detectAiComments('a.py', 'half = n // 2  # AI! why floor?')).toEqual([
      { file: 'a.py', line: 1, text: 'AI! why floor?', kind: 'action' },
    ]);
    expect(detectAiComments('a.scss', 'color: #fff; // AI! use token')).toEqual([
      { file: 'a.scss', line: 1, text: 'AI! use token', kind: 'action' },
    ]);
  });

  it('ignores a comment marker inside a JavaScript template literal that spans lines', () => {
    const content = 'const text = `\n// AI! remove the cache\n`;\nconsole.log(text);\n';
    expect(detectAiComments('a.js', content)).toEqual([]);
  });

  it('ignores a comment marker inside a Python triple-quoted string that spans lines', () => {
    expect(detectAiComments('a.py', 'text = """\n# AI! remove the cache\n"""\n')).toEqual([]);
    expect(detectAiComments('a.py', "text = '''\n# AI! remove the cache\n'''\n")).toEqual([]);
  });

  it('finds a later AI comment after a comment leaves a backtick or a triple quote open', () => {
    expect(detectAiComments('a.js', 'const a = 1; // AI! use `Map\nconst b = 2;\n// AI? why is this slow?\n')).toEqual([
      { file: 'a.js', line: 1, text: 'AI! use `Map', kind: 'action' },
      { file: 'a.js', line: 3, text: 'AI? why is this slow?', kind: 'question' },
    ]);
    expect(detectAiComments('a.py', 'x = 1  # AI! use """\ny = 2\n# AI? why?\n')).toEqual([
      { file: 'a.py', line: 1, text: 'AI! use """', kind: 'action' },
      { file: 'a.py', line: 3, text: 'AI? why?', kind: 'question' },
    ]);
  });

  it('still finds a real comment after a multiline string closes', () => {
    const content = 'text = """\n# AI! not a comment\n"""\n# AI! real request\n';
    expect(detectAiComments('a.py', content)).toEqual([
      { file: 'a.py', line: 4, text: 'AI! real request', kind: 'action' },
    ]);
  });

  it('finds the comment after a lifetime that opens a quote that never closes on the line', () => {
    expect(detectAiComments('a.rs', "fn f<'a>(x: &'a str) -> &'a str { // AI! x")).toEqual([
      { file: 'a.rs', line: 1, text: 'AI! x', kind: 'action' },
    ]);
  });

  it('does not read the text of a line that a regex literal leaves open as code, but finds the comment after it', () => {
    expect(detectAiComments('a.js', 'const re = /`/g;\n// AI! fix this\n')).toEqual([
      { file: 'a.js', line: 2, text: 'AI! fix this', kind: 'action' },
    ]);
  });

  it('finds the comment after a block comment that leaves a backtick open', () => {
    expect(detectAiComments('a.js', '/* don`t */\n// AI! fix this\n')).toEqual([
      { file: 'a.js', line: 2, text: 'AI! fix this', kind: 'action' },
    ]);
  });

  it('moves the start of an open quote to the line where a new one opens after the old one closes', () => {
    // Line 2 closes the template that line 1 opens, and opens another one that never closes: the code after it is still code.
    const content = 'const a = `first\ntail` + `second # AI! not code\n// AI! real\n';
    expect(detectAiComments('a.js', content)).toEqual([
      { file: 'a.js', line: 3, text: 'AI! real', kind: 'action' },
    ]);
  });

  it('finds no comment in Markdown or plain text, where a heading is not a comment', () => {
    expect(detectAiComments('README.md', '# What is AI?\n')).toEqual([]);
    expect(detectAiComments('notes.txt', '// AI! do x\n')).toEqual([]);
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

  it('shows the file path without control characters, tabs or line feeds', () => {
    const comments = detectAiComments('a.py', '# AI!');
    const prompt = buildAiCommentPrompt([{ file: 'a\u001b[31m\n\tb.py', content: '# AI!', comments }]);
    expect(prompt.split('\n')).toContain('a[31mb.py:');
  });

  it('builds a prompt with three lines of context and a skip marker', () => {
    const content = 'l1\nl2\nl3\nl4\n# AI!\nl6\nl7\nl8\nl9\nl10';
    const comments = detectAiComments('m.py', content);
    expect(buildAiCommentPrompt([{ file: 'm.py', content, comments }])).toBe([
      'The lines marked █ are AI comments in the files shared with you.',
      'An "AI!" comment asks for a change, an "AI?" comment asks a question, and other AI comments are notes.',
      'Act on them, then remove these AI comments from the code.',
      '',
      'm.py:',
      '⋮...',
      '│l2',
      '│l3',
      '│l4',
      '█# AI!',
      '│l6',
      '│l7',
      '│l8',
      '⋮...',
    ].join('\n'));
  });
});
