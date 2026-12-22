import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// No hook or tool calls the output compression module in this release, so it is not shipped.
// It comes back together with the hook that calls it and its off-by-default switch.
describe('tool-output compression is not shipped without a caller', () => {
  it.each([
    'scripts/lib/tool-output-compress.mjs',
    'scripts/lib/tool-output-compress.d.mts',
  ])('has no %s', (file) => {
    expect(existsSync(join(REPO_ROOT, file))).toBe(false);
  });
});
