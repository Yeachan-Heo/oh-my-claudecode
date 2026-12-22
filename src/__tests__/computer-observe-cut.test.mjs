import { Buffer } from 'node:buffer';
import { expect, it } from 'vitest';
import { trimTree } from '../../scripts/computer-observe.mjs';

it('does not cut a surrogate pair in half when the tree is cut to the budget', () => {
  const cut = trimTree(`[1] focused ${'😀'.repeat(100)}`, 15);
  expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(15);
  expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut);
});
