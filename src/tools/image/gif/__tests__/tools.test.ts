/**
 * make_gif and gif_frames: the frame and sheet inputs, the 2-16 frame and 1024 px limits, the frame delay, the project
 * paths, and a round trip from frames to a GIF and back to PNG frames. The project root is a temporary directory.
 */
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeGif } from '../decode.js';
import { encodeGif } from '../encode.js';
import { decodePng, encodePng } from '../png.js';
import { gifFramesTool, makeGifTool } from '../tools.js';
import type { RgbaImage } from '../rgba.js';

let projectRoot = '';
let outsideRoot = '';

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
  outsideRoot = mkdtempSync(join(tmpdir(), 'omc-gif-outside-'));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(outsideRoot, { recursive: true, force: true });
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

  it('passes frame_duration_ms, loop and the cell order of a 3 by 1 sheet to the GIF', async () => {
    const sheet = new Uint8Array(3 * 1 * 4);
    [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
    ].forEach((colour, index) => sheet.set([...colour, 255], index * 4));
    writePng('row.png', { width: 3, height: 1, data: sheet });
    const result = await makeGifTool.handler({ spritesheet: 'row.png', cols: 3, rows: 1, frame_duration_ms: 100, loop: 3, out: 'row.gif' });
    expect(result.isError).toBeUndefined();
    const bytes = readFileSync(join(projectRoot, 'row.gif'));
    const decoded = decodeGif(bytes);
    expect(decoded.frames.map((frame) => frame.delayMs)).toEqual([100, 100, 100]);
    expect(decoded.frames.map((frame) => Array.from(frame.image.data.subarray(0, 3)))).toEqual([
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
    ]);
    const netscape = bytes.indexOf(Buffer.from('NETSCAPE2.0', 'ascii'));
    expect(bytes.readUInt16LE(netscape + 13)).toBe(3);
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

  it('cuts a spritesheet 2048 pixels wide into two cells of 1024, the widest cell the side limit allows', async () => {
    const sheet = new Uint8Array(2048 * 2 * 4);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 2048; x++) sheet.set(x < 1024 ? [255, 0, 0, 255] : [0, 0, 255, 255], (y * 2048 + x) * 4);
    }
    writePng('wide.png', { width: 2048, height: 2, data: sheet });
    const result = await makeGifTool.handler({ spritesheet: 'wide.png', cols: 2, out: 'wide.gif' });
    expect(result.isError).toBeUndefined();
    const decoded = decodeGif(readFileSync(join(projectRoot, 'wide.gif')));
    expect(decoded.width).toBe(1024);
    expect(decoded.frames.map((frame) => Array.from(frame.image.data.subarray(0, 3)))).toEqual([
      [255, 0, 0],
      [0, 0, 255],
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

  it('refuses a frame that is a symbolic link to a file outside the project', async () => {
    const outside = join(outsideRoot, 'outside.png');
    writeFileSync(outside, encodePng(solid(2, 2, [1, 2, 3])));
    symlinkSync(outside, join(projectRoot, 'link.png'));
    const result = await makeGifTool.handler({ frames: ['link.png', 'link.png'], out: 'x.gif' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project');
  });

  it('refuses a spritesheet that is a symbolic link to a file outside the project', async () => {
    const outside = join(outsideRoot, 'sheet.png');
    writeFileSync(outside, encodePng(solid(4, 2, [1, 2, 3])));
    symlinkSync(outside, join(projectRoot, 'sheet.png'));
    const result = await makeGifTool.handler({ spritesheet: 'sheet.png', cols: 2, out: 'x.gif' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project');
  });

  it('refuses an output file that is a symbolic link, and leaves the file it points to unchanged', async () => {
    const png = writePng('a.png', solid(2, 2, [1, 2, 3]));
    const victim = join(outsideRoot, 'victim.gif');
    writeFileSync(victim, 'keep');
    symlinkSync(victim, join(projectRoot, 'out.gif'));
    const result = await makeGifTool.handler({ frames: [png, png], out: 'out.gif' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('symbolic link');
    expect(readFileSync(victim, 'utf8')).toBe('keep');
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

  it('lays four frames out on a 2 by 2 sheet, the third frame below the first', async () => {
    writeFileSync(
      join(projectRoot, 'four.gif'),
      encodeGif(
        [solid(2, 2, [255, 0, 0]), solid(2, 2, [0, 255, 0]), solid(2, 2, [0, 0, 255]), solid(2, 2, [255, 255, 255])].map(
          (image) => ({ image, delayMs: 200 }),
        ),
        0,
      ),
    );
    const result = await gifFramesTool.handler({ path: 'four.gif', out_dir: 'four' });
    expect(result.isError).toBeUndefined();
    const sheet = decodePng(readFileSync(join(projectRoot, 'four/sheet.png')));
    expect(sheet.width).toBe(4);
    expect(sheet.height).toBe(4);
    const pixelAt = (x: number, y: number): number[] =>
      Array.from(sheet.data.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 3));
    expect([pixelAt(0, 0), pixelAt(2, 0), pixelAt(0, 2), pixelAt(2, 2)]).toEqual([
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [255, 255, 255],
    ]);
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

  it('refuses a GIF that is outside the project, by a relative path or an absolute one', async () => {
    writeFileSync(
      join(outsideRoot, 'anim.gif'),
      encodeGif(
        [solid(2, 2, [255, 0, 0]), solid(2, 2, [0, 255, 0])].map((image) => ({ image, delayMs: 100 })),
        0,
      ),
    );
    const relative = await gifFramesTool.handler({ path: `../${basename(outsideRoot)}/anim.gif`, out_dir: 'frames' });
    expect(relative.isError).toBe(true);
    expect(textOf(relative)).toContain('outside the project');
    const absolute = await gifFramesTool.handler({ path: join(outsideRoot, 'anim.gif'), out_dir: 'frames' });
    expect(absolute.isError).toBe(true);
    expect(textOf(absolute)).toContain('outside the project');
    expect(readdirSync(projectRoot)).not.toContain('frames');
  });

  it('refuses a GIF that is a symbolic link to a file outside the project', async () => {
    writeFileSync(
      join(outsideRoot, 'anim.gif'),
      encodeGif(
        [solid(2, 2, [255, 0, 0]), solid(2, 2, [0, 255, 0])].map((image) => ({ image, delayMs: 100 })),
        0,
      ),
    );
    symlinkSync(join(outsideRoot, 'anim.gif'), join(projectRoot, 'link.gif'));
    const result = await gifFramesTool.handler({ path: 'link.gif', out_dir: 'frames' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the project');
  });

  it('refuses an out_dir above the project, and an out_dir that is a symbolic link outside it', async () => {
    writeFileSync(
      join(projectRoot, 'anim.gif'),
      encodeGif(
        [solid(2, 2, [255, 0, 0]), solid(2, 2, [0, 255, 0])].map((image) => ({ image, delayMs: 100 })),
        0,
      ),
    );
    const above = await gifFramesTool.handler({ path: 'anim.gif', out_dir: '../out' });
    expect(above.isError).toBe(true);
    expect(textOf(above)).toContain('outside the project');
    symlinkSync(outsideRoot, join(projectRoot, 'linked'));
    const linked = await gifFramesTool.handler({ path: 'anim.gif', out_dir: 'linked' });
    expect(linked.isError).toBe(true);
    expect(textOf(linked)).toContain('outside the project');
    expect(readdirSync(outsideRoot)).toEqual([]);
  });

  it('refuses a frame file that links outside the project, and leaves the linked file unchanged', async () => {
    writeFileSync(
      join(projectRoot, 'anim.gif'),
      encodeGif(
        [solid(2, 2, [255, 0, 0]), solid(2, 2, [0, 255, 0])].map((image) => ({ image, delayMs: 100 })),
        0,
      ),
    );
    mkdirSync(join(projectRoot, 'frames'));
    const victim = join(outsideRoot, 'victim.png');
    writeFileSync(victim, 'keep');
    symlinkSync(victim, join(projectRoot, 'frames', 'sheet.png'));
    const result = await gifFramesTool.handler({ path: 'anim.gif', out_dir: 'frames' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('symbolic link');
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(readdirSync(join(projectRoot, 'frames'))).toEqual(['sheet.png']);
  });

  it('refuses a GIF whose logical screen is over 1024 pixels on a side, before it decodes the frames', async () => {
    writeFileSync(
      join(projectRoot, 'huge.gif'),
      Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x3b]),
    );
    const result = await gifFramesTool.handler({ path: 'huge.gif', out_dir: 'frames' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('1024 pixels on a side');
  });

  it('refuses a folder below a symbolic link to outside the project before it creates any folder', async () => {
    writeFileSync(
      join(projectRoot, 'anim.gif'),
      encodeGif(
        [solid(2, 2, [255, 0, 0]), solid(2, 2, [0, 255, 0])].map((image) => ({ image, delayMs: 100 })),
        0,
      ),
    );
    symlinkSync(outsideRoot, join(projectRoot, 'linked'));
    const frames = await gifFramesTool.handler({ path: 'anim.gif', out_dir: 'linked/newdir' });
    expect(frames.isError).toBe(true);
    expect(textOf(frames)).toContain('outside the project');
    writePng('a.png', solid(2, 2, [1, 2, 3]));
    writePng('b.png', solid(2, 2, [1, 2, 3]));
    const gif = await makeGifTool.handler({ frames: ['a.png', 'b.png'], out: 'linked/newdir/x.gif' });
    expect(gif.isError).toBe(true);
    expect(textOf(gif)).toContain('outside the project');
    expect(readdirSync(outsideRoot)).toEqual([]);
  });

  it('refuses an output file that is a hard link to a file outside the project, and leaves that file unchanged', async () => {
    const victim = join(outsideRoot, 'victim.gif');
    writeFileSync(victim, 'keep');
    linkSync(victim, join(projectRoot, 'out.gif'));
    const result = await makeGifTool.handler({
      frames: [writePng('a.png', solid(2, 2, [1, 2, 3])), writePng('b.png', solid(2, 2, [1, 2, 3]))],
      out: 'out.gif',
    });
    expect(result.isError).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });

  it('refuses a PNG frame over 1024 pixels on a side from its header, before it decodes the pixels', async () => {
    // A PNG signature and an IHDR chunk of 1025 by 1 pixels, with no image data after it.
    const header = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0, 0, 0, 13]),
      Buffer.from('IHDR'),
      Buffer.from([0, 0, 4, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
    ]);
    writeFileSync(join(projectRoot, 'wide.png'), header);
    const result = await makeGifTool.handler({ frames: ['wide.png', 'wide.png'], out: 'x.gif' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('1024');
  });
});
