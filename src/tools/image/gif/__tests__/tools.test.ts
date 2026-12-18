/**
 * make_gif and gif_frames: the frame and sheet inputs, the 2-16 frame and 1024 px limits, the frame delay, the project
 * paths, and a round trip from frames to a GIF and back to PNG frames. The project root is a temporary directory.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeGif } from '../decode.js';
import { encodeGif } from '../encode.js';
import { decodePng, encodePng } from '../png.js';
import { gifFramesTool, makeGifTool } from '../tools.js';
import type { RgbaImage } from '../rgba.js';

let projectRoot = '';

vi.mock('../../../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/worktree-paths.js')>();
  return { ...actual, validateWorkingDirectory: () => projectRoot };
});

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function solid(width: number, height: number, rgb: [number, number, number]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([rgb[0], rgb[1], rgb[2], 255], i * 4);
  return { width, height, data };
}

function writePng(name: string, image: RgbaImage): string {
  writeFileSync(join(projectRoot, name), encodePng(image));
  return name;
}

function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text).join('\n');
}

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'omc-gif-tools-'));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe('make_gif', () => {
  it('writes the frames as an animation with a 200 ms delay by default', async () => {
    const frames = [
      writePng('a.png', solid(4, 4, [255, 0, 0])),
      writePng('b.png', solid(4, 4, [0, 255, 0])),
      writePng('c.png', solid(4, 4, [0, 0, 255])),
    ];
    const result = await makeGifTool.handler({ frames, out: 'out/anim.gif' });
    expect(result.isError).toBeUndefined();
    const decoded = decodeGif(readFileSync(join(projectRoot, 'out/anim.gif')));
    expect(decoded.frames.map((frame) => frame.delayMs)).toEqual([200, 200, 200]);
    expect(Array.from(decoded.frames[1].image.data.subarray(0, 4))).toEqual([0, 255, 0, 255]);
  });

  it('cuts a spritesheet into cols by rows cells, read left to right and top to bottom', async () => {
    const sheet = new Uint8Array(4 * 4 * 4);
    const quadrants: Array<[number, number, number]> = [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [255, 255, 255],
    ];
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const quadrant = quadrants[(y >= 2 ? 2 : 0) + (x >= 2 ? 1 : 0)];
        sheet.set([quadrant[0], quadrant[1], quadrant[2], 255], (y * 4 + x) * 4);
      }
    }
    writePng('sheet.png', { width: 4, height: 4, data: sheet });
    const result = await makeGifTool.handler({ spritesheet: 'sheet.png', cols: 2, rows: 2, out: 'sheet.gif' });
    expect(result.isError).toBeUndefined();
    const decoded = decodeGif(readFileSync(join(projectRoot, 'sheet.gif')));
    expect(decoded.frames).toHaveLength(4);
    expect(decoded.width).toBe(2);
    expect(decoded.frames.map((frame) => Array.from(frame.image.data.subarray(0, 3)))).toEqual([
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [255, 255, 255],
    ]);
  });

  it('refuses fewer than 2 or more than 16 frames', async () => {
    const one = await makeGifTool.handler({ frames: [writePng('a.png', solid(2, 2, [1, 2, 3]))], out: 'x.gif' });
    expect(one.isError).toBe(true);
    expect(textOf(one)).toContain('2-16 frames');

    const many = Array.from({ length: 17 }, () => 'a.png');
    const result = await makeGifTool.handler({ frames: many, out: 'x.gif' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('2-16 frames');
  });

  it('refuses frames of different sizes', async () => {
    const result = await makeGifTool.handler({
      frames: [writePng('a.png', solid(4, 4, [1, 2, 3])), writePng('b.png', solid(2, 2, [1, 2, 3]))],
      out: 'x.gif',
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('same size');
  });

  it('refuses a frame larger than 1024 pixels on a side', async () => {
    const wide = writePng('wide.png', solid(1025, 1, [1, 2, 3]));
    const result = await makeGifTool.handler({ frames: [wide, wide], out: 'x.gif' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('1024');
  });

  it('takes exactly one of frames and spritesheet', async () => {
    const png = writePng('a.png', solid(2, 2, [1, 2, 3]));
    const both = await makeGifTool.handler({ frames: [png, png], spritesheet: png, out: 'x.gif' });
    expect(both.isError).toBe(true);
    expect(textOf(both)).toContain('exactly one of frames or spritesheet');
    const neither = await makeGifTool.handler({ out: 'x.gif' });
    expect(neither.isError).toBe(true);
    expect(textOf(neither)).toContain('exactly one of frames or spritesheet');
  });

  it('refuses a frame delay below 20 ms', async () => {
    const png = writePng('a.png', solid(2, 2, [1, 2, 3]));
    const result = await makeGifTool.handler({ frames: [png, png], frame_duration_ms: 19, out: 'x.gif' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('frame_duration_ms');
  });

  it('refuses an output path outside the project', async () => {
    const png = writePng('a.png', solid(2, 2, [1, 2, 3]));
    const result = await makeGifTool.handler({ frames: [png, png], out: '../escape.gif' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project root');
  });
});

describe('gif_frames', () => {
  it('writes each frame as a PNG and the frames as one sheet', async () => {
    writeFileSync(
      join(projectRoot, 'anim.gif'),
      encodeGif(
        [solid(2, 2, [255, 0, 0]), solid(2, 2, [0, 255, 0]), solid(2, 2, [0, 0, 255])].map((image) => ({
          image,
          delayMs: 200,
        })),
        0,
      ),
    );
    const result = await gifFramesTool.handler({ path: 'anim.gif', out_dir: 'frames' });
    expect(result.isError).toBeUndefined();
    expect(readdirSync(join(projectRoot, 'frames')).sort()).toEqual([
      'frame-1.png',
      'frame-2.png',
      'frame-3.png',
      'sheet.png',
    ]);
    const second = decodePng(readFileSync(join(projectRoot, 'frames/frame-2.png')));
    expect(Array.from(second.data.subarray(0, 4))).toEqual([0, 255, 0, 255]);
    const sheet = decodePng(readFileSync(join(projectRoot, 'frames/sheet.png')));
    expect(sheet.width).toBe(6);
    expect(sheet.height).toBe(2);
  });

  it('refuses a GIF with more than 16 frames', async () => {
    writeFileSync(
      join(projectRoot, 'long.gif'),
      encodeGif(
        Array.from({ length: 17 }, () => ({ image: solid(1, 1, [9, 9, 9]), delayMs: 100 })),
        0,
      ),
    );
    const result = await gifFramesTool.handler({ path: 'long.gif', out_dir: 'frames' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('2-16 frames');
  });

  it('refuses a GIF that is not in the project', async () => {
    const result = await gifFramesTool.handler({ path: '../missing.gif', out_dir: 'frames' });
    expect(result.isError).toBe(true);
  });
});
