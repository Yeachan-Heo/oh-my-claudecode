import { describe, it, expect } from 'vitest';
import { checkForComments } from '../comment-checker/index.js';

describe('comment-checker comment detection', () => {
  it('does not read comment delimiters inside string literals as comments', () => {
    expect(
      checkForComments('src/api.ts', 'const endpoint = "https://api.example.com/v1";\n').hasComments
    ).toBe(false);
    expect(checkForComments('src/theme.py', 'color = "#ff00aa"\n').hasComments).toBe(false);
    expect(checkForComments('src/query.sql', "SELECT '--not a comment';\n").hasComments).toBe(false);
  });

  it('still flags a real line comment that follows a string literal', () => {
    const result = checkForComments(
      'src/api.ts',
      'const endpoint = "https://api.example.com/v1"; // unnecessary explanation\n'
    );
    expect(result.hasComments).toBe(true);
    expect(result.count).toBe(1);
  });

  it('flags Go block comments', () => {
    const result = checkForComments('main.go', '/* unnecessary block comment */\npackage main\n');
    expect(result.hasComments).toBe(true);
    expect(result.count).toBe(1);
  });

  it('does not let a Go raw string ending in a backslash hide the next comment', () => {
    // Go raw strings have no escapes, so the backslash before the closing backtick is data.
    const result = checkForComments(
      'main.go',
      'package main\n\nvar path = `C:\\`\n// unnecessary comment\nvar x = `abc`\n'
    );
    expect(result.hasComments).toBe(true);
    expect(result.count).toBe(1);
    expect(result.comments[0]?.text).toBe('// unnecessary comment');
  });

  it('does not report comments inside a JS template interpolation (documented limitation)', () => {
    // A template literal is one string span; its ${...} expressions are not lexed as code.
    expect(checkForComments('a.ts', 'const s = `${/* unnecessary */ 1}`;\n').hasComments).toBe(false);
  });

  it('reads a Lua multiline block comment as one comment', () => {
    const result = checkForComments(
      'init.lua',
      '--[[\nunnecessary multiline\ncomment\n]]\nlocal x = 1\n'
    );
    expect(result.hasComments).toBe(true);
    expect(result.comments[0]?.text).toBe('--[[\nunnecessary multiline\ncomment\n]]');
  });

  it('does not let a stray backtick hide a comment in HTML', () => {
    const result = checkForComments(
      'src/page.html',
      '<p>Press ` to open</p>\n<!-- unnecessary comment -->\n<code>`x`</code>\n'
    );
    expect(result.hasComments).toBe(true);
    expect(result.count).toBe(1);
  });

  it('flags a Rust comment after a lifetime when the comment has an apostrophe', () => {
    const result = checkForComments(
      'src/lib.rs',
      "fn name<'a>(&self, k: &'a str) -> &'a str { // returns the key's name\n}\n"
    );
    expect(result.hasComments).toBe(true);
    expect(result.count).toBe(1);
  });

  it('does not read a SQL optimizer hint as a comment', () => {
    expect(
      checkForComments('src/query.sql', 'SELECT /*+ INDEX(t idx) */ * FROM t;\n').hasComments
    ).toBe(false);
  });
});
