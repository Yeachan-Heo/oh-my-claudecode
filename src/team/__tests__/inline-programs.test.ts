import { describe, expect, it } from 'vitest';
import { awkProgramNames, sedScriptNames } from '../inline-programs.js';

describe('names in inline programs', () => {
  it.each([
    ['BEGIN { if ((getline line < ".git/extra") < 1) exit 1; print line }', ['.git/extra']],
    ['BEGIN { f = ".git/extra"; while ((getline line < f) > 0) print line }', ['.git/extra']],
    ['BEGIN { system("cat .git/extra") }', ['cat .git/extra']],
    ['BEGIN { "cat .git\\/extra" | getline line }', ['cat .git/extra']],
    ['{ print $0 > ".git/log" }', ['.git/log']],
    ['$0 == ".git/extra" || /".git\\/extra"/ { print ".git/extra" }', []],
    ['{ print $1 / 2 } # getline < ".git/extra"', []],
    ['{ x = $1 / 2; getline y < ".git/extra"; print x / y }', ['.git/extra']],
  ])('reads the awk program %s', (program, names) => {
    expect(awkProgramNames(program)).toEqual(names);
  });

  it.each([
    ['r .git/extra', ['.git/extra']],
    ['$!{/a;r b/Ir .git/extra\n}', ['.git/extra']],
    ['1,/x/w .git/log\np', ['.git/log']],
    ['\\,a/r b,r .git/extra', ['.git/extra']],
    ['s/a\\/w b/c/gw .git/log', ['.git/log']],
    ['s/.*/cat .git\\/extra/e', ['cat .git/extra']],
    ['s#.git/extra#r x#;y/r /w /;p', []],
    ['a\\\nr .git/extra\\\nw .git/log\np', []],
    ['b read;:read;n # r .git/extra', []],
  ])('reads the sed script %s', (script, names) => {
    expect(sedScriptNames(script)).toEqual(names);
  });
});
