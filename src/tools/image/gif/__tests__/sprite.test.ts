import { describe, expect, it } from 'vitest';
import { encodePng } from '../png.js';
import { gifFromSpriteSheet } from '../sprite.js';

describe('gifFromSpriteSheet', () => {
  it('refuses a cell over 1024 pixels on a side, as make_gif does', () => {
    // Two cells of 1025 by 1 pixels: the sheet is 2050 by 1 and gridFor(2) is 2 by 1.
    const sheet = encodePng({ width: 2050, height: 1, data: new Uint8Array(2050 * 4).fill(128) });
    expect(() => gifFromSpriteSheet(sheet, 2, 100)).toThrow('1024 pixels on a side');
  });
});
