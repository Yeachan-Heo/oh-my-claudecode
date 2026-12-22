import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vitest';

const credits = readFileSync(fileURLToPath(new URL('../../docs/CREDITS.md', import.meta.url)), 'utf8');

describe('CREDITS: adapted skill sources', () => {
  it('credits the moonshot speed lens to loopx', () => {
    expect(credits).toMatch(/\| `moonshot` skill \|.*loopx \(Apache-2\.0\)/);
  });

  it('credits the perf-diagnosis heap-leak reference to qwen-code', () => {
    expect(credits).toMatch(/\| `skills\/perf-diagnosis\/references\/heap-leak\.md` \|.*qwen-code/);
  });
});
