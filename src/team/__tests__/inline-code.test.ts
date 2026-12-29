import { describe, expect, it } from 'vitest';
import { usesText } from '../inline-code.js';

const usesPath = (code: string, templates = /console|process|require\(|const /.test(code)): boolean => usesText(code, code.indexOf('.git/x'), templates);

describe('texts in inline code', () => {
  it.each([
    '".git/x"',
    '("a" + ".git/x")',
    'print(".git/x")',
    'print ".git/x"',
    'print STDERR $a . ".git/x"',
    'puts ".git/x" if true',
    'echo $a, ".git/x";',
    'console.log("a", [".git/x"].join(" "))',
    'process.stdout.write(`${a} .git/x`)',
    'print(f"{a} .git/x")',
    'print("it\'s", str(".git/x"))',
    'f = ".git/x"; print(f)',
    'my $f = ".git/x"; print "$f\\n"; open(F, "<", "other")',
    'const f = ".git/x", g = 1; console.log(`${f}`)',
    'f = ".git/x"\ng = f + "a"\nprint(g)',
    'open("a"); print(".git/x")',
    'if x == ".git/x": print(1)',
    'print if $_ ne ".git/x"',
    'BEGIN { print ".git/x" }',
    'a() && console.log(".git/x")',
    'const f = ".git/x"; console.log(1, "$" + f, `${a}${f}`)',
  ])('takes the path in %s as data', (code) => {
    expect(usesPath(code)).toBe(false);
  });

  it.each([
    'open(".git/x")',
    'print(open(".git/x").read())',
    'console.log(require("fs").readFileSync(".git/x", "utf8"))',
    'require("fs")\n  .readFileSync(\n    ".git/x")',
    'open F, "<", ".git/x" or exit 1; print <F>',
    'open(F, "<", ".git/x") or exit 1; print <F>',
    'f = ".git/x"; print(open(f).read())',
    'my $f = ".git/x"; open(F, "<$f"); print <F>',
    'const f = a || ".git/x"; g = f; read(g)',
    'console.log(`${read(".git/x")}`)',
    'print(f"{open(\'.git/x\').read()}")',
    'puts "#{File.read(".git/x")}"',
    'puts `cat .git/x`',
    'f = ".git/x"; puts `cat #{f}`',
    'my $f = ".git/x"; print `cat $f`',
    'open(F, "<", $a . ".git/x")',
    'read(a, b + ".git/x")',
    'require ".git/x"',
    'for f in [".git/x"]: print(open(f).read())',
    '@ARGV = (".git/x"); print <>',
    'spawn("cat", { cwd: ".git/x" })',
    'x.path = ".git/x"; x.read()',
    'open(q(.git/x))',
    'print("it is .git/x',
  ])('takes the path in %s as used', (code) => {
    expect(usesPath(code)).toBe(true);
  });
});
