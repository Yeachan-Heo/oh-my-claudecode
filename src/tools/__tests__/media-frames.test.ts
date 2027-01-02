import { execFileSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { extractAudio, extractFrame, speechEnv, writeContactSheet } from '../media-frames.js';
import { setGitShowToplevelProbeForTests } from '../../lib/worktree-paths.js';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { mediaReadTool } from '../media-tools.js';
import { buildOptInTools } from '../opt-in-tools.js';
import { CLI_END } from '../tool-output.js';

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

    it('spaces the 16 frames over a range, reading from its start', async () => {
      useFfmpeg('  Duration: 00:01:00.00, start: 0.000000, bitrate: 1 kb/s');
      await writeContactSheet(join(dir, 'a.mp4'), join(dir, 'sheet.png'), Date.now() + 60_000, { from: 10, to: 20 });
      const argv = readFileSync(log, 'utf8').trim().split(' ');
      expect(argv[argv.indexOf('-ss') + 1]).toBe('10');
      expect(argv[argv.indexOf('-t') + 1]).toBe('10');
      expect(sheetFilter()).toBe('fps=1.600000,scale=320:-2,tile=4x4');
    });

    it('refuses a range that ends past the end of the video', async () => {
      useFfmpeg('  Duration: 00:01:00.00, start: 0.000000, bitrate: 1 kb/s');
      await expect(
        writeContactSheet(join(dir, 'a.mp4'), join(dir, 'sheet.png'), Date.now() + 60_000, { from: 10, to: 90 }),
      ).rejects.toThrow(/^range ends at 90 s, past the end of the video \(60 s\)$/);
    });
  });
});

/** A stand-in ffmpeg in `dir`/bin: the probe (-hide_banner -i file) prints `banner` and exits 1; every other run logs its argv to the returned file and writes its last argument. */
function fakeFfmpeg(dir: string, banner: string): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(dir, 'argv.log');
  // printf is a shell builtin: the PATH of a test holds only the fake bin, so no external program such as cat can be run.
  writeFileSync(
    join(bin, 'ffmpeg'),
    '#!/bin/sh\n' +
      `if [ "$1" = "-hide_banner" ] && [ "$2" = "-i" ]; then printf '%s\\n' '${banner}' 1>&2; exit 1; fi\n` +
      `echo "$*" >> "${log}"\n` +
      'last=""\nfor a in "$@"; do last="$a"; done\necho data > "$last"\nexit 0\n',
  );
  chmodSync(join(bin, 'ffmpeg'), 0o755);
  return log;
}

/** The argv of each logged ffmpeg run, in order. */
function ffmpegRuns(log: string): string[][] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split(' '));
}

/** A stand-in speech recognizer: an OMC_VOICE_STT_CMD template that logs its audio path to `dir`/stt-args.log and prints `text`. */
function fakeRecognizer(dir: string, text: string): string {
  const script = join(dir, 'stt.sh');
  writeFileSync(script, `#!/bin/sh\necho "$1" >> "${join(dir, 'stt-args.log')}"\necho '${text}'\n`);
  chmodSync(script, 0o755);
  return `${script} {audio_path}`;
}

const SPEECH_ENV = [
  'OMC_MEDIA_ASK_REMOTE',
  'OMC_MEDIA_REMOTE',
  'OMC_MEDIA_VIDEO_SPEECH',
  'OMC_VOICE_STT_CMD',
  'OMC_VOICE_STT_URL',
  'OMC_VOICE_STT_KEY',
  'OMC_VOICE_LANG',
] as const;
const WITH_AUDIO = '  Duration: 00:00:10.00, start: 0.000000, bitrate: 1 kb/s\n  Stream #0:0: Video: h264\n  Stream #0:1: Audio: aac';
const REMOTE_URL = 'https://stt.example.com/v1/audio/transcriptions';

describe('media_read', () => {
  let dir: string;
  let saved: Record<string, string | undefined>;
  let log: string;
  // Sheets written under the project's .omc/artifacts/media by a test; removed after it.
  const sheets: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-read-'));
    saved = Object.fromEntries(['PATH', ...SPEECH_ENV].map((name) => [name, process.env[name]]));
    for (const name of SPEECH_ENV) delete process.env[name];
    // The tool finds the project root with git. startFfmpeg puts only the fake ffmpeg on the PATH, so git is answered here with the
    // real top level of the repository, read before the PATH changes.
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    setGitShowToplevelProbeForTests(() => `${top}\n`);
  });

  afterEach(() => {
    setGitShowToplevelProbeForTests(undefined);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const sheet of sheets.splice(0)) rmSync(sheet, { force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  /** Puts the fake ffmpeg with `banner` first on the PATH: no other program is on it. */
  function startFfmpeg(banner: string): void {
    log = fakeFfmpeg(dir, banner);
    process.env.PATH = join(dir, 'bin');
  }

  /** The sheet path of a result, which the test removes afterwards. */
  function sheetOf(text: string): string {
    const path = /^Contact sheet written to (.+?)\. Read it/.exec(text)?.[1];
    if (!path) throw new Error(`no sheet in: ${text}`);
    sheets.push(path);
    return path;
  }

  it('writes the contact sheet and the transcript, and deletes the WAV it made', async () => {
    startFfmpeg(WITH_AUDIO);
    process.env.OMC_VOICE_STT_CMD = fakeRecognizer(dir, 'hello from the video');
    const result = await mediaReadTool.handler({ path: join(dir, 'a.mp4') });
    const text = result.content[0].text;
    expect(result.isError).toBeUndefined();
    expect(existsSync(sheetOf(text))).toBe(true);
    const spoken = text.indexOf('hello from the video');
    expect(spoken).toBeGreaterThan(text.indexOf('Contact sheet written'));
    expect(spoken).toBeLessThan(text.indexOf(CLI_END));
    const wav = readFileSync(join(dir, 'stt-args.log'), 'utf8').trim();
    expect(wav).toMatch(/speech\.wav$/);
    expect(existsSync(wav)).toBe(false);
  });

  it('keeps the contact sheet alone when the video has no audio stream', async () => {
    startFfmpeg('  Duration: 00:00:10.00, start: 0.000000, bitrate: 1 kb/s\n  Stream #0:0: Video: h264');
    process.env.OMC_VOICE_STT_CMD = fakeRecognizer(dir, 'must not run');
    const result = await mediaReadTool.handler({ path: join(dir, 'silent.mp4') });
    const text = result.content[0].text;
    expect(result.isError).toBeUndefined();
    expect(existsSync(sheetOf(text))).toBe(true);
    expect(text.split('\n')).toHaveLength(1);
    expect(existsSync(join(dir, 'stt-args.log'))).toBe(false);
    expect(ffmpegRuns(log).some((argv) => argv.includes('-ac'))).toBe(false);
  });

  it('says one sentence when ffmpeg is missing', async () => {
    mkdirSync(join(dir, 'empty'));
    process.env.PATH = join(dir, 'empty');
    const result = await mediaReadTool.handler({ path: join(dir, 'a.mp4') });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('ffmpeg not found');
  });

  it('refuses a range that starts or ends past the end of the video, and a value that is not a time', async () => {
    startFfmpeg('  Duration: 00:01:00.00, start: 0.000000\n  Stream #0:0: Video: h264');
    const path = join(dir, 'a.mp4');
    const late = await mediaReadTool.handler({ path, from: '75' });
    expect(late.isError).toBe(true);
    expect(late.content[0].text).toBe('range starts at 75 s, past the end of the video (60 s)');
    const long = await mediaReadTool.handler({ path, to: '90' });
    expect(long.content[0].text).toBe('range ends at 90 s, past the end of the video (60 s)');
    const bad = await mediaReadTool.handler({ path, from: 'soon' });
    expect(bad.content[0].text).toMatch(/^Invalid from "soon"/);
    // No sheet run starts for a range that is refused: only the probe ran, and the probe is not logged.
    expect(ffmpegRuns(log)).toEqual([]);
  });

  it('sends no request to a remote recognizer without OMC_MEDIA_REMOTE=1, and names that switch', async () => {
    startFfmpeg(WITH_AUDIO);
    process.env.OMC_MEDIA_ASK_REMOTE = '1';
    process.env.OMC_VOICE_STT_URL = REMOTE_URL;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: 'never sent' })));
    vi.stubGlobal('fetch', fetchMock);
    const result = await mediaReadTool.handler({ path: join(dir, 'a.mp4') });
    const text = result.content[0].text;
    expect(result.isError).toBeUndefined();
    expect(existsSync(sheetOf(text))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(text).toContain('OMC_MEDIA_REMOTE');
    expect(text).not.toContain('never sent');
  });

  it.each([{}, { OMC_MEDIA_ASK_REMOTE: '1' }])('sends no request in an off-record session and names no switch that would send one (%j)', async (switches) => {
    startFfmpeg(WITH_AUDIO);
    Object.assign(process.env, { OMC_VOICE_STT_URL: REMOTE_URL, ...switches });
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('OMC_JEV_LOG_DIR', join(dir, 'jev'));
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'media-read-off-record');
    setOffRecord({ sessionId: 'media-read-off-record', offRecord: true });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: 'never sent' })));
    vi.stubGlobal('fetch', fetchMock);
    const result = await mediaReadTool.handler({ path: join(dir, 'a.mp4') });
    const text = result.content[0].text;
    expect(result.isError).toBeUndefined();
    expect(existsSync(sheetOf(text))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(text).toContain('Speech was not transcribed');
    expect(text).not.toContain('OMC_MEDIA_REMOTE');
  });

  it('sends the audio to the remote recognizer once with OMC_MEDIA_REMOTE=1', async () => {
    startFfmpeg(WITH_AUDIO);
    process.env.OMC_MEDIA_ASK_REMOTE = '1';
    process.env.OMC_MEDIA_REMOTE = '1';
    process.env.OMC_VOICE_STT_URL = REMOTE_URL;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: 'remote words' })));
    vi.stubGlobal('fetch', fetchMock);
    const result = await mediaReadTool.handler({ path: join(dir, 'a.mp4') });
    const text = result.content[0].text;
    sheetOf(text);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(text).toContain('remote words');
  });
});

describe('extractAudio', () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-audio-'));
    savedPath = process.env.PATH;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('cuts the audio at 600 seconds and reports the cut', async () => {
    const log = fakeFfmpeg(dir, '  Duration: 00:20:00.00, start: 0.000000\n  Stream #0:0: Audio: aac');
    process.env.PATH = join(dir, 'bin');
    const out = join(dir, 'speech.wav');
    await expect(extractAudio(join(dir, 'a.mp4'), out, Date.now() + 60_000)).resolves.toBe(true);
    const run = ffmpegRuns(log)[0];
    expect(run[run.indexOf('-t') + 1]).toBe('600');
    expect(run[run.length - 1]).toBe(out);
  });

  it('reports no cut for audio that fits, and null when the banner has no audio stream', async () => {
    const log = fakeFfmpeg(dir, '  Duration: 00:00:05.00, start: 0.000000\n  Stream #0:0: Audio: aac');
    process.env.PATH = join(dir, 'bin');
    const out = join(dir, 'short.wav');
    await expect(extractAudio(join(dir, 'a.mp4'), out, Date.now() + 60_000)).resolves.toBe(false);
    const run = ffmpegRuns(log)[0];
    expect(run[run.indexOf('-t') + 1]).toBe('5');

    fakeFfmpeg(dir, '  Duration: 00:00:05.00, start: 0.000000\n  Stream #0:0: Video: h264');
    const silent = join(dir, 'silent.wav');
    await expect(extractAudio(join(dir, 'a.mp4'), silent, Date.now() + 60_000)).resolves.toBeNull();
    expect(existsSync(silent)).toBe(false);
  });
});

describe('speechEnv', () => {
  it('removes a remote URL and reports it blocked until OMC_MEDIA_REMOTE=1', () => {
    const env = { OMC_MEDIA_ASK_REMOTE: '1', OMC_VOICE_STT_URL: REMOTE_URL };
    expect(speechEnv(env)).toEqual({ env: { OMC_MEDIA_ASK_REMOTE: '1' }, blocked: true });
    expect(env.OMC_VOICE_STT_URL).toBe(REMOTE_URL);
    const allowed = { ...env, OMC_MEDIA_REMOTE: '1' };
    expect(speechEnv(allowed)).toEqual({ env: allowed, blocked: false });
    expect(speechEnv(allowed).env).toBe(allowed);
  });

  it('returns the environment unchanged without the ask switch, for a loopback URL, or with a recognizer command', () => {
    const cases = [
      { OMC_VOICE_STT_URL: REMOTE_URL },
      { OMC_MEDIA_ASK_REMOTE: '1', OMC_VOICE_STT_URL: 'http://127.0.0.1:8000/v1/audio/transcriptions' },
      { OMC_MEDIA_ASK_REMOTE: '1', OMC_VOICE_STT_URL: REMOTE_URL, OMC_VOICE_STT_CMD: 'whisper {audio_path}' },
    ];
    for (const env of cases) {
      expect(speechEnv(env)).toEqual({ env, blocked: false });
      expect(speechEnv(env).env).toBe(env);
    }
  });
});

describe('media tool registration', () => {
  it('registers media_frame with OMC_MEDIA_UNDERSTANDING=1, and media_read only with OMC_MEDIA_VIDEO_SPEECH=1 as well', () => {
    const names = (env: Record<string, string>) => buildOptInTools(env).map((tool) => tool.name);
    expect(names({})).not.toContain('media_frame');
    expect(names({ OMC_MEDIA_UNDERSTANDING: '1' })).toContain('media_frame');
    expect(names({ OMC_MEDIA_UNDERSTANDING: '1' })).not.toContain('media_read');
    expect(names({ OMC_MEDIA_VIDEO_SPEECH: '1' })).not.toContain('media_read');
    expect(names({ OMC_MEDIA_UNDERSTANDING: '1', OMC_MEDIA_VIDEO_SPEECH: '1' })).toContain('media_read');
  });
});
