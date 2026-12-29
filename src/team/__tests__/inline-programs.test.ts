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
    ['BEGIN { getline line < "/dev/null"; print ".git/local" }', ['/dev/null']],
    ['BEGIN { while ((getline line < "/dev/null") > 0) x = ".git/local"; print x }', ['/dev/null']],
    ['BEGIN { print ".git/local" | "cat"; print(".git/a") > "/dev/stderr" }', ['.git/local', 'cat', '/dev/stderr']],
    ['BEGIN { x = ".git/local"; "date" | getline; system("true"); print x, (1 > 2) }', ['date', 'true']],
    ['BEGIN { d = ".git"; f = d "/extra"; getline < f }', ['.git', '/extra']],
    ['BEGIN { f = 1 ? ".git/a" : ".git/b"; getline x[1] < f }', ['.git/a', '.git/b']],
    ['BEGIN { a[".git/extra"]; for (f in a) while ((getline line < f) > 0) print line }', ['.git/extra']],
    ['BEGIN { n = split(".git/a .git/b", a, " "); getline line < a[1] }', ['.git/a .git/b', ' ']],
    ['function show(f) { getline line < f; print line } BEGIN { show(".git/extra"); print ".git/local" }', ['.git/extra']],
    ['function name() { return ".git/extra" } BEGIN { getline line < name() }', ['.git/extra']],
    ['BEGIN { ARGV[1] = ".git/extra"; ARGC = 2 } { print }', ['.git/extra']],
    ['BEGIN { getline line < \\\n".git/extra" }', ['.git/extra']],
    ['@include ".git/lib.awk"\nBEGIN { print ".git/local" }', ['.git/lib.awk']],
  ])('reads the awk program %s', (program, names) => {
    expect(awkProgramNames(program)).toEqual(names);
  });

  it('counts printed strings that go into a pipe after the awk program', () => {
    expect(awkProgramNames('BEGIN { x = ".git/a"; print ".git/extra" }')).toEqual([]);
    expect(awkProgramNames('BEGIN { x = ".git/a"; print ".git/extra" }', true)).toEqual(['.git/extra']);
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
