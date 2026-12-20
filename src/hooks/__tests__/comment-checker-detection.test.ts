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

  it('reads a Lua multiline block comment as one comment', () => {
    const result = checkForComments(
      'init.lua',
      '--[[\nunnecessary multiline\ncomment\n]]\nlocal x = 1\n'
    );
    expect(result.hasComments).toBe(true);
    expect(result.comments[0]?.text).toBe('--[[\nunnecessary multiline\ncomment\n]]');
  });
});
