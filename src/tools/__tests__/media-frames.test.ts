import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { extractFrame } from '../media-frames.js';

const FRAMES_SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'media-frames.ts');
const NODE_BUILTINS = new Set(['child_process', 'crypto', 'fs', 'path', 'os', 'url']);

describe('media frame helpers', () => {
  it('import only Node built-ins, so the hook can load them from an install without node_modules', () => {
    const source = readFileSync(FRAMES_SOURCE, 'utf8');
    const specifiers = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
    const bare = specifiers.filter((name) => !name.startsWith('.') && !NODE_BUILTINS.has(name.replace(/^node:/, '')));
    expect(bare).toEqual([]);
  });

  describe('extractFrame', () => {
    let dir: string;
    let savedPath: string | undefined;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'omc-frame-'));
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      // An ffmpeg that exits 0 and writes nothing: what it does for a position past the end of the video.
      writeFileSync(join(bin, 'ffmpeg'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, 'ffmpeg'), 0o755);
      savedPath = process.env.PATH;
      process.env.PATH = bin;
    });

    afterEach(() => {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    });

    it('refuses a position that produced no frame instead of returning a path to a missing file', async () => {
      await expect(extractFrame({ file: join(dir, 'a.mp4'), at: '999999', outDir: join(dir, 'out') })).rejects.toThrow(
        /no frame at that position/,
      );
    });
  });
});
