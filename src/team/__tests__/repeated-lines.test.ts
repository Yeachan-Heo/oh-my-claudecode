import { describe, expect, it } from 'vitest';
import { linePartsToCompare } from '../repeated-lines.js';

describe('parts of a changed line that show repeated work', () => {
  const shared = (left: string, right: string): boolean => {
    const work = new Set(linePartsToCompare(left, 4));
    return Array.from(linePartsToCompare(right, 1)).some((part) => work.has(part));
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
    ['signs in a text', 'log("first; stop now; last");', 'stop now;', false],
    ['common statements joined', 'try { return null; } catch { return; }', 'if (!true) { return null; } else { return; }', false],
    ['eleven words in a row', `x ${words('w', 11)} y`, `${words('v', 3)} ${words('w', 11)} z`, true],
    ['seven words in a row', `x ${words('w', 7)} y`, `${words('v', 3)} ${words('w', 7)} z`, false],
    ['common words only', `if ${'return null '.repeat(10)}`, `else ${'return null '.repeat(10)}`, false],
  ])('%s', (_name, left, right, expected) => {
    expect(shared(left, right)).toBe(expected);
  });

  it('reads a line of a megabyte quickly', () => {
    const list = JSON.stringify(Array.from({ length: 60_000 }, (_, i) => ({ id: i, name: `n${i}` })));
    const start = performance.now();
    expect(shared(list, `{"more":${list}}`)).toBe(true);
    expect(shared(words('a', 150_000), words('b', 150_000))).toBe(false);
    expect(shared('a = (1; '.repeat(100_000), 'b = [2; "'.repeat(100_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(10_000);
  });
});
