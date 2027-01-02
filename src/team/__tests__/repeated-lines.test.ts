import { describe, expect, it } from 'vitest';
import { changedPartsOf } from '../repeated-lines.js';

describe('parts of a changed line that show repeated work', () => {
  const linesOf = (text: string): string[] => text.split('\n').map((line) => line.trim());
  const shared = (left: string, right: string): boolean => {
    const work = new Set(changedPartsOf(linesOf(left), 'earlier'));
    return Array.from(changedPartsOf(linesOf(right), 'new')).some((part) => work.has(part));
  };
  const words = (name: string, count: number): string => Array.from({ length: count }, (_, i) => `${name}${i}`).join(' ');

  it.each([
    ['one property of a JSON line', '{"a":"one","b":{"limit":30}}', '{"z":0,"b":{"c":1,"limit":30}}', true],
    ['a JSON line in a list, with a comma', '{"mode":"slow"},', '{"mode":"slow","more":1}', true],
    ['an entry of JSON over several lines', '{"mode":"slow","limit":5}', '"mode" : "slow",', true],
    ['a list in JSON over several lines', '{"modes":{"a":[1]}}', '"modes": {', true],
    ['a line with other spaces', 'retry (limit, 5)', 'retry( limit,5 ),', true],
    ['words without a space between them', 'retry limit', 'retrylimit', false],
    ['another JSON line', '{"mode":"slow","limit":5}', '{"name":"other","size":5}', false],
    ['only brackets', '{"a":{}}', '{"b":{}}', false],
    ['a line that is not quite JSON', '{mode: "slow"}', '{mode: "slow", more: 1}', true],
    ['a statement joined with others', 'export const alpha = 1;', 'export const gamma = 3; export const alpha = 1; export const beta = 2;', true],
    ['a statement taken out of a line', 'const a1 = 1; stop(a1);', 'stop(a1);', true],
    ['a statement without a semicolon at its end', 'alpha = 1', 'beta = 2; alpha = 1', true],
    ['the body of a function on one line', 'return first + second;', 'function sum() { return first + second; }', true],
    ['an entry of an object on one line', 'limit: 30,', 'const options = { mode: fast, limit: 30 };', true],
    ['the head of another loop', 'for (let i = 0; i < n; i += 1) {', 'for (let j = 0; i < n; j += 1) { run(j); }', false],
    ['the same options of another call', "read(first, { encoding: 'utf8', flag });", "write(second, { encoding: 'utf8', mode });", false],
    ['one name of another import', "import { join, resolve } from 'node:path';", "import { join } from 'node:path';", false],
    ['the name of another destructuring', 'const { first, second } = options;', 'const { third } = options;', false],
    ['an import over several lines', 'import {', 'import {', false],
    ['options of a call over several lines, with one more', 'const client = configure({\n  mode: "slow",\n  limit: 5,\n});', 'const client = configure({ mode: "slow", retry: true, limit: 5 });', true],
    ['options of a call on one line, with one more', 'const client = configure({ mode: "slow", limit: 5 });', 'const client = configure({\n  mode: "slow",\n  retry: true,\n  limit: 5,\n});', true],
    ['options below another object', 'configure({\n  retry: { first: 1, last: 9 },\n});', 'start({ name, retry: { first: 1, last: 9 }, more });', true],
    ['arguments over several lines', 'configure(\n  first,\n  second,\n);', 'configure(first, second);', true],
    ['a call over several lines in another call', 'run(() => {\n  configure(\n    first,\n    second,\n  );\n  stop();\n});', 'configure(first, second);', true],
    ['the names in another call over several lines', 'configure(\n  first,\n  second,\n);', 'start(second, first);', false],
    ['the same option of two calls on one line', 'remove(first, { force: true });', 'move(second, { force: true, more });', false],
    ['one option more in a call', 'const client = configure({ mode: "slow", limit: 5 });', 'const client = configure({ mode: "slow", retry: true, limit: 5 });', true],
    ['one option more at the start of a call with another variable', 'const client = configure({ mode: "slow", limit: 5 });', 'let other = await configure({ retry: true, mode: "slow", limit: 6 });', true],
    ['one option more behind another argument', 'configure(client, { force: true });', 'configure(client, { retry: 1, force: true });', true],
    ['one option more in an object of a call', 'configure({ retry: { first: 1 } });', 'configure({ retry: { last: 9, first: 1 } });', true],
    ['one option of a call with another argument', 'remove(first, { force: true });', 'remove(second, { force: true, more });', false],
    ['options in other quotes, with one more', 'const client = configure({ mode: "slow", source: "old" });', "const client = configure({ mode: 'slow', retry: true, source: 'old' });", true],
    ['a text in other quotes with an escaped one', "show('it\\'s old');", 'show("it\'s old");', true],
    ['a text in backticks', 'show("old text");', 'show(`old text`);', true],
    ['a name in quotes', 'start({ "mode": slow });', 'start({ retry: true, mode: slow });', true],
    ['another comment behind a statement', 'limit = 30; // seconds', 'limit = 30; // one minute is too long', true],
    ['a comment behind an option', 'start({\n  limit: 30,\n});', 'start({\n  limit: 30, /* seconds */\n  retry: true,\n});', true],
    ['a comment behind a setting', 'limit: 30', 'limit: 30 # seconds', true],
    ['the same comment behind another statement', 'limit = 30; // in seconds', 'pause = 50; // in seconds', false],
    ['an address', 'see https://one.example/a', 'see https://two.example/b', false],
    ['another text in other quotes', 'show("old text");', "show('new text');", false],
    ['signs in a text', 'log("first; stop now; last");', 'stop now;', false],
    ['common statements joined', 'try { return null; } catch { return; }', 'if (!true) { return null; } else { return; }', false],
    ['eleven words in a row', `x ${words('w', 11)} y`, `${words('v', 3)} ${words('w', 11)} z`, true],
    ['seven words in a row', `x ${words('w', 7)} y`, `${words('v', 3)} ${words('w', 7)} z`, false],
    ['common words only', `if ${'return null '.repeat(10)}`, `else ${'return null '.repeat(10)}`, false],
  ])('%s', (_name, left, right, expected) => {
    expect(shared(left, right)).toBe(expected);
  });

  const list = JSON.stringify(Array.from({ length: 60_000 }, (_, i) => ({ id: i, name: `n${i}` })));
  it.each([
    ['JSON', list, `{"more":${list}}`, true],
    ['words', words('a', 150_000), words('b', 150_000), false],
    ['open calls', 'call({ a: 1, '.repeat(50_000), 'other({ a: 1, '.repeat(50_000), false],
    ['open comments', 'a /* '.repeat(200_000), 'b /* '.repeat(200_000), false],
    ['lines that open a call', 'call(\n'.repeat(50_000), 'other(\n'.repeat(50_000), false],
    ['open brackets and quotes', 'a = (1; '.repeat(100_000), 'b = [2; "'.repeat(100_000), false],
  ])('reads about a megabyte of %s quickly', (_name, left, right, expected) => {
    const start = performance.now();
    expect(shared(left, right)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(10_000);
  }, 30_000);
});
