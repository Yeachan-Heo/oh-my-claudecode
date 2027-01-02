// A call looks the same to the rule for dropped leader lines wherever it is in a line of code, also with a space before its bracket.
import { describe, expect, it } from 'vitest';
import { hasCall, isEntry, withoutComments } from '../line-history.js';

const PLACES = [
  'const handles = [X];', 'const handles = [first, X];', 'const all = [...X];', '[X],', 'const o = { a: X };', 'const o = { a: 1, b: X };', 'total = 1 + X;', 'total += X;',
  'const n = a - X;', 'const n = a / X;', 'const b = a < X;', 'const b = a === X;', 'const b = a ?? X;', 'const b = -X;', 'if (a < X) stop = 1;', 'export default X;', 'case X:',
  'for (const x of X) n = x;', 'while (i < X) i += 1;', 'const b = x instanceof X;', 'const b = "a" in X;', 'delete X.a;', 'do X; while (a);', 'const t = `a ${X} b`;',
  'const t = `a ${b + X} c`;', '<Fast a={X} />', 'const f = (a = X) => a;', 'first, X;', 'a = b = X;', 'return [X];', 'return { a: X };', 'return a + X;', 'throw X;', 'a ? b : X;',
  'function noop() {} X;', 'export async function noop(a = {}): Promise<{ b: 1 }> { return { b: 1 }; } X;', 'class A {} X;', 'function a() {} function b() {} X;', 'stop(code) { code = 1; } X;',
  'import a from "a"; X;', 'import { a } from "a"; X;', 'function noop(): { a: 1 } { return { a: 1 }; } X;', 'function noop() { return "}"; } X;', 'function noop() { return /[}]/; } X;',
  ', X', ': X', '...X,', '[key]: X,', '{ X; }', '} X;', 'a => X', 'if (a) X;', 'else X;', 'this.a = X;',
];
const CALLS = [
  'slow(1)', 'slow (1)', 'enableSlow (1)', 'modes.slow (1)', 'modes["slow"] (1)', 'slow<Mode> (1)', 'slow?. (1)', '(slow ?? fast)(1)', '(slow ?? fast) (1)', 'slow`a`', 'enableSlow `a`',
  'new Slow', 'new Slow (1)',
];

describe('a call in a line', () => {
  it.each(CALLS)('is found in every place of a value: %s', (call) => {
    expect(PLACES.filter((place) => !hasCall(place.replace('X', () => call)))).toEqual([]);
  });

  it.each(CALLS)('is found after a closed comment: %s', (call) => {
    const places = ['await /* now */ X;', 'await/* now */X;', 'n = 1; /* now */ X;', 'return /* a */ /* b */ X; // now', 'else /* "now" */ X;', 'first(/* a */ b); /* now */ X; /* last', '/* now */ X;'];
    expect(places.filter((place) => !hasCall(place.replace('X', () => call)))).toEqual([]);
  });

  it.each([
    ['await /* now */ slow();', 'await slow();'], ['await/* now */slow();', 'await slow();'], ['new/* a *//* b */Slow', 'new Slow'], ['slow(/* now */ 1);', 'slow(1);'],
    ['slow(1, /* now */ 2);', 'slow(1, 2);'], ['slow(); /* now */', 'slow();'], ['slow(); /* a */ /* b */', 'slow();'], ['slow(); /* a */ // b', 'slow();'],
    ['slow(); /* a */ # b', 'slow();'], ['slow(); /* a', 'slow();'], ['slow(); /* a */ /* b', 'slow();'], ['slow(); // a /* b */ c', 'slow();'], ['slow(); # a /* b */ c', 'slow();'],
    ['/* now */ slow();', 'slow();'], ['/* now */', ''], ['"/* a */ b" /* c */', '"/* a */ b"'], ['get("https://example.com/*"); /* a */ b', 'get("https://example.com/*"); b'],
  ])('is read without the comments of its line: %s', (line, code) => {
    expect(withoutComments(line)).toBe(code);
  });

  it.each([
    ['fast /* now */', true], ['fast /* a */ /* b */, // c', true], ['fast, /* a */ /* b', true], ['"fast" /* a */, /* b */', true], ['fast # now', true],
    ['await /* now */ enableSlow();', false], ['fast, /* now */ enableSlow();', false], ['1 /* a */ + b /* c */', false],
  ])('is no value alone in its line: %s', (line, expected) => {
    expect(isEntry(line)).toBe(expected);
  });

  it.each([
    ['in a long line', `const handles = ["${'long '.repeat(120)}", slow (1)];`],
    ['after a long declaration', `function noop() { return "${'long } '.repeat(120)}"; } enableSlow();`],
    ['after a long text', `const all = { text: "${'long '.repeat(120)}", ...enableSlow (1) };`],
  ])('is found %s', (_name, line) => {
    expect(hasCall(line)).toBe(true);
  });

  it.each([
    '- slow (the old one)', '* Slow, fast (old) and new', 'Use fast, slow (old) or none.', 'Modes: slow (old), fast (new)', '[slow (old)](https://example.com/slow)', '| slow | fast (old) |',
    'The tools: WebSearch, TodoWrite (old)', 'See a.ts, b.test.ts (new)', 'const text = "fast, slow (old)";', 'const pattern = /(?:fast|slow)(?:er|est)/;', 'const text = `fast, slow (old)',
    'const ok = (slow: string): Record<string, number> => ({', 'const n = a * (b + 1);', 'for (const a of (b)) n += 1;', 'if (a && (b || c)) n = 1;', 'const a = b as (string);',
    'function slow() { return run(1); }', 'function slow(): { a: number } { return run(1); }', 'function slow() { return "}; run(1)"; }', 'class Slow { start() { run(1); } }', 'stop(code) { run(code); }', 'function slow() { run(1); };', 'function slow() { run(1); }; function fast() { run(2); }',
    'function slow() { if (a) { b = 1; } run(1); }', 'function slow() {', 'import { slow } from "slow";', 'declare function slow(): void;', `function slow() { return "${'long } '.repeat(120)}"; }`,
    'a = 1; /* run(1) */', '/* a */ b = 1; // run(1)', 'a = 1; /* now */ b = 2; /* run(1)', '- under `slow`: `fast now`;', "case 'off': return 'it is off (run `slow on`)';",
  ])('is not seen in %s', (line) => {
    expect(hasCall(line)).toBe(false);
  });
});
