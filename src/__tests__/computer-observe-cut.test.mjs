import { Buffer } from 'node:buffer';
import { expect, it } from 'vitest';
import { trimTree } from '../../scripts/computer-observe.mjs';

it('does not cut a surrogate pair in half when the tree is cut to the budget', () => {
  // The marker (100 bytes) and the newline fit, and the row is cut at 124 bytes: a lone high surrogate there would encode as 3 bytes of U+FFFD.
  const cut = trimTree(`${'😀'.repeat(100)}\n[1] focused ${'😀'.repeat(100)}`, 124);
  expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(124);
  expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut);
});

it('returns an empty text for budgets that cannot hold the marker, never a longer or cut text', () => {
  const text = `${'x'.repeat(50)}\nfocused [1] y`;
  for (const budget of [0, 1, 20, 31, 32]) {
    expect(trimTree(text, budget)).toBe('');
  }
});

it('keeps the marker and the focused row whole when the budget holds them', () => {
  const text = `${'x'.repeat(150)}\nfocused [1] y`;
  const cut = trimTree(text, 120);
  expect(cut).toMatch(/^\[tree trimmed: 1 lines omitted;/);
  expect(cut.endsWith('\nfocused [1] y')).toBe(true);
  expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(120);
});

it('keeps multi-byte text within every budget and never cuts the marker', () => {
  const text = `${'é'.repeat(60)}\n${'😀'.repeat(20)}\n[1] focused "ż"\n[2] "ó"`;
  for (const budget of [0, 1, 20, 31, 32]) {
    expect(trimTree(text, budget)).toBe('');
  }
  for (let budget = 0; budget <= 200; budget += 1) {
    const cut = trimTree(text, budget);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(budget);
    expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut);
    expect(cut === '' || cut.startsWith('[tree trimmed: 3 lines omitted;')).toBe(true);
  }
});
