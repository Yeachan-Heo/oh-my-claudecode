import { Buffer } from 'node:buffer';
import { expect, it } from 'vitest';
import { trimTree } from '../../scripts/computer-observe.mjs';

const MARKER = '[tree trimmed: ';

it('does not cut a surrogate pair in half when a focused row is cut to the budget', () => {
  const text = `${'x'.repeat(10)}\n[1] focused ${'😀'.repeat(100)}`;
  for (let budget = 0; budget <= 400; budget += 1) {
    const cut = trimTree(text, budget);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(budget);
    expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut);
  }
});

it('returns an empty text for budgets that cannot hold the marker, never a longer or a cut text', () => {
  const text = `${'x'.repeat(50)}\nfocused [1] y`;
  for (const budget of [0, 1, 20, 30]) {
    expect(trimTree(text, budget)).toBe('');
  }
});

it('keeps the marker and the focused row whole when the budget holds them', () => {
  const text = `${'x'.repeat(150)}\nfocused [1] y`;
  expect(trimTree(text, 120)).toBe('[tree trimmed: 1 lines omitted]\nfocused [1] y');
});

it('never exceeds the budget, and a text cut to it is valid UTF-8 with a marker or nothing', () => {
  const text = `${'é'.repeat(60)}\n${'😀'.repeat(20)}\n[1] focused "ż"\n[2] "ó"\n${'y'.repeat(80)}`;
  for (let budget = 0; budget <= 300; budget += 1) {
    const cut = trimTree(text, budget);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(budget);
    expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut);
    expect(cut === '' || cut.includes(MARKER)).toBe(true);
  }
});

it('keeps the bare focused word of a row cut to the budget, shortening its quoted value', () => {
  const text = `${'x'.repeat(10)}\n[1] "${'a'.repeat(300)}" focused`;
  const cut = trimTree(text, 150);
  expect(cut).toBe(`${MARKER}1 lines omitted]\n[1] "${'a'.repeat(100)}…" focused`);
  expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(150);
});
