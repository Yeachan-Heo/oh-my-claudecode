import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { extractFrame, writeContactSheet } from '../media-frames.js';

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

  describe('writeContactSheet', () => {
    let dir: string;
    let savedPath: string | undefined;
    let log: string;

    // A stand-in ffmpeg: the probe (-hide_banner -i file) prints the banner and exits 1, the sheet run logs its argv
    // and writes its output file.
    function useFfmpeg(banner: string): void {
      writeFileSync(
        join(dir, 'bin', 'ffmpeg'),
        '#!/bin/sh\n' +
          `if [ "$1" = "-hide_banner" ] && [ "$2" = "-i" ]; then echo "${banner}" 1>&2; exit 1; fi\n` +
          `echo "$*" >> "${log}"\n` +
          'last=""\nfor a in "$@"; do last="$a"; done\necho png > "$last"\nexit 0\n',
      );
      chmodSync(join(dir, 'bin', 'ffmpeg'), 0o755);
    }

    // The -vf argument of the sheet run.
    function sheetFilter(): string {
      const argv = readFileSync(log, 'utf8').trim().split(' ');
      return argv[argv.indexOf('-vf') + 1];
    }

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'omc-sheet-'));
      mkdirSync(join(dir, 'bin'));
      log = join(dir, 'argv.log');
      savedPath = process.env.PATH;
      process.env.PATH = join(dir, 'bin');
    });

    afterEach(() => {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    });

    it('takes 16 frames of a 10 s video, one every 0.625 s', async () => {
      useFfmpeg('  Duration: 00:00:10.00, start: 0.000000, bitrate: 1 kb/s');
      const result = await writeContactSheet(join(dir, 'a.mp4'), join(dir, 'sheet.png'), Date.now() + 60_000);
      expect(result).toEqual({ duration: 10 });
      const filter = sheetFilter();
      expect(filter).toBe('fps=1.600000,scale=320:-2,tile=4x4');
      const rate = Number(/^fps=([\d.]+)/.exec(filter)?.[1]);
      expect(rate * result.duration).toBeCloseTo(16, 3);
    });

    it('takes 16 frames of a 17 s video, one every 1.0625 s', async () => {
      useFfmpeg('  Duration: 00:00:17.00, start: 0.000000, bitrate: 1 kb/s');
      const result = await writeContactSheet(join(dir, 'a.mp4'), join(dir, 'sheet.png'), Date.now() + 60_000);
      expect(result).toEqual({ duration: 17 });
      const filter = sheetFilter();
      expect(filter).toBe('fps=0.941176,scale=320:-2,tile=4x4');
      const rate = Number(/^fps=([\d.]+)/.exec(filter)?.[1]);
      expect(rate * result.duration).toBeCloseTo(16, 3);
    });

    it('builds no sheet when ffmpeg reports no duration, since the frames cannot be spaced', async () => {
      useFfmpeg('  Stream #0:0: Video: h264');
      await expect(writeContactSheet(join(dir, 'a.mp4'), join(dir, 'sheet.png'), Date.now() + 60_000)).rejects.toThrow(
        /reported no duration/,
      );
    });
  });
});
