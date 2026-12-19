/**
 * Platform fragments of the computer-use skill (skills/computer-use/references/linux.md and windows.md). The skill loads a
 * fragment only for its platform, so each one must exist, stay under the reference size limit and name the delivery_mode field.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REFERENCES = join(import.meta.dirname, '../../skills/computer-use/references');
const MAX_BYTES = 16000;
const FRAGMENTS = ['linux.md', 'windows.md'];

describe('computer-use platform fragments', () => {
  for (const name of FRAGMENTS) {
    it(`${name} exists, stays within ${MAX_BYTES} bytes and names delivery_mode`, () => {
      const path = join(REFERENCES, name);
      expect(existsSync(path)).toBe(true);
      const text = readFileSync(path, 'utf8');
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_BYTES);
      expect(text).toContain('delivery_mode');
    });
  }

  it('the Linux fragment states that only X11 is supported and that XWayland works through DISPLAY', () => {
    const text = readFileSync(join(REFERENCES, 'linux.md'), 'utf8');
    expect(text).toContain('Only X11 is supported');
    expect(text).toContain('XWayland');
    expect(text).toContain('DISPLAY');
  });
});
