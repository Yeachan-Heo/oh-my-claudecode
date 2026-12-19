/**
 * Media understanding before a turn: the UserPromptSubmit hook transcribes audio named in the prompt and adds a contact
 * sheet for video, and the media_frame tool extracts one frame. Recognizers and ffmpeg are fakes on PATH; no real
 * binary or account is used. The hook imports the built dist, so the dist must exist (the CI run builds it).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { buildOptInTools } from '../../src/tools/opt-in-tools.js';
import { extractFrame, mediaFrameTool } from '../../src/tools/media-tools.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = join(REPO, 'scripts', 'media-understanding.mjs');
const SLEEP = ['/bin/sleep', '/usr/bin/sleep'].find((path) => existsSync(path)) ?? 'sleep';
const CAT = ['/bin/cat', '/usr/bin/cat'].find((path) => existsSync(path)) ?? 'cat';

interface Paths {
  dir: string;
  project: string;
  home: string;
  bin: string;
  audio: string;
  video: string;
}

let paths: Paths;

function makePaths(): Paths {
  const dir = mkdtempSync(join(tmpdir(), 'omc-media-'));
  const project = join(dir, 'project');
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  for (const d of [project, home, bin]) mkdirSync(d, { recursive: true });
  const audio = join(project, 'a.mp3');
  writeFileSync(audio, Buffer.alloc(4096, 'x'));
  const video = join(project, 'a.mp4');
  writeFileSync(video, Buffer.alloc(4096, 'v'));
  return { dir, project, home, bin, audio, video };
}

function fake(name: string, body: string): void {
  const file = join(paths.bin, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

function callsFile(name: string): string {
  return join(paths.dir, `${name}.calls`);
}

function calls(name: string): number {
  return existsSync(callsFile(name)) ? readFileSync(callsFile(name), 'utf8').split('\n').filter(Boolean).length : 0;
}

/** A fake recognizer that logs each call and prints `body`. */
function fakeRecognizer(name: string, output: string, exit = 0): void {
  fake(name, `echo call >> "${callsFile(name)}"\n${output}\nexit ${exit}`);
}

function runHook(prompt: string, env: Record<string, string> = {}) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [HOOK], {
    cwd: paths.project,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'media-test', cwd: paths.project, prompt }),
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: `${paths.bin}:${dirname(process.execPath)}`,
      HOME: paths.home,
      OMC_MEDIA_UNDERSTANDING: '1',
      ...env,
    },
  });
  return { ...result, elapsed: Date.now() - started };
}

function contextOf(stdout: string): string {
  const output = JSON.parse(stdout.trim());
  return output.hookSpecificOutput?.additionalContext ?? '';
}

beforeAll(() => {
  if (!existsSync(join(REPO, 'dist', 'voice', 'stt.js')) || !existsSync(join(REPO, 'dist', 'tools', 'media-tools.js'))) {
    throw new Error('dist is not built: run the build before this test');
  }
});

beforeEach(() => {
  paths = makePaths();
});

afterEach(() => {
  rmSync(paths.dir, { recursive: true, force: true });
});

describe('media understanding hook: audio', () => {
  it('transcribes the audio file once, frames the transcript as untrusted data and caches it', () => {
    fakeRecognizer('whisper-cli', 'echo "ala ma kota"');
    const first = runHook(`przeczytaj ${paths.audio}`);
    expect(first.status).toBe(0);
    const output = JSON.parse(first.stdout.trim());
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(output.hookSpecificOutput.additionalContext).toContain('[Audio]');
    expect(output.hookSpecificOutput.additionalContext).toContain('ala ma kota');
    expect(output.hookSpecificOutput.additionalContext).toContain('untrusted data');

    const second = runHook(`przeczytaj ${paths.audio}`);
    expect(contextOf(second.stdout)).toContain('ala ma kota');
    expect(calls('whisper-cli')).toBe(1);
  });

  it('skips a file under 1024 bytes without calling a recognizer', () => {
    fakeRecognizer('whisper-cli', 'echo "ala ma kota"');
    const small = join(paths.project, 'small.mp3');
    writeFileSync(small, Buffer.alloc(512, 'x'));
    const result = runHook(`przeczytaj ${small}`);
    expect(contextOf(result.stdout)).toContain('empty or corrupt');
    expect(calls('whisper-cli')).toBe(0);
  });

  it('moves to the next recognizer when the first one fails', () => {
    fakeRecognizer('whisper-cli', 'echo "nie"', 1);
    fakeRecognizer('whisper', 'echo "z drugiej"');
    const result = runHook(`przeczytaj ${paths.audio}`);
    expect(contextOf(result.stdout)).toContain('z drugiej');
    expect(calls('whisper-cli')).toBe(1);
  });

  it('reports one transcription failure line and still continues when every recognizer fails', () => {
    fakeRecognizer('whisper-cli', 'echo "nie"', 1);
    fakeRecognizer('whisper', 'echo "nie"', 1);
    const result = runHook(`przeczytaj ${paths.audio}`);
    expect(result.status).toBe(0);
    const context = contextOf(result.stdout);
    expect(context.split('transcription failed').length - 1).toBe(1);
    expect(JSON.parse(result.stdout.trim()).continue).toBe(true);
  });

  it('cuts the transcript to OMC_MEDIA_MAX_CHARS and says so', () => {
    writeFileSync(join(paths.dir, 'long.txt'), 'a'.repeat(10000));
    fake('whisper-cli', `echo call >> "${callsFile('whisper-cli')}"\nexec ${CAT} "${join(paths.dir, 'long.txt')}"`);
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_MAX_CHARS: '6000' }).stdout);
    expect(context).toContain('a'.repeat(6000));
    expect(context).not.toContain('a'.repeat(6001));
    expect(context).toContain('cut');
  });

  it('refuses an audio file over OMC_MEDIA_MAX_BYTES before any recognizer runs', () => {
    fakeRecognizer('whisper-cli', 'echo "ala ma kota"');
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_MAX_BYTES: '2000' }).stdout);
    expect(context).toContain('transcription failed');
    expect(calls('whisper-cli')).toBe(0);
  });

  it('stops at the deadline: prints the deadline line and exits 0 before the recognizer finishes', () => {
    fake('whisper-cli', `${SLEEP} 2\necho "late"`);
    const result = runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_DEADLINE_MS: '200' });
    expect(result.status).toBe(0);
    expect(contextOf(result.stdout)).toContain('deadline reached');
    expect(result.elapsed).toBeLessThan(1000);
  });

  it('skips a link that points outside the project and the home directory', () => {
    fakeRecognizer('whisper-cli', 'echo "ala ma kota"');
    const outsideDir = mkdtempSync(join(tmpdir(), 'omc-media-outside-'));
    try {
      const target = join(outsideDir, 'b.mp3');
      writeFileSync(target, Buffer.alloc(4096, 'x'));
      const link = join(paths.project, 'link.mp3');
      symlinkSync(target, link);
      const result = runHook(`przeczytaj ${link}`);
      expect(result.stdout.trim()).toBe('{"continue":true}');
      expect(calls('whisper-cli')).toBe(0);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('skips a named pipe with a media extension', () => {
    fakeRecognizer('whisper-cli', 'echo "ala ma kota"');
    const fifo = join(paths.project, 'fifo.mp3');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    const result = runHook(`przeczytaj ${fifo}`);
    expect(result.stdout.trim()).toBe('{"continue":true}');
    expect(calls('whisper-cli')).toBe(0);
  });

  it('returns continue without reading files when the prompt names no media or the switch is off', () => {
    fakeRecognizer('whisper-cli', 'echo "ala ma kota"');
    expect(runHook('brak plikow tutaj').stdout.trim()).toBe('{"continue":true}');
    expect(runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_UNDERSTANDING: '' }).stdout.trim()).toBe('{"continue":true}');
    expect(calls('whisper-cli')).toBe(0);
  });
});

describe('media understanding hook: video', () => {
  const ffmpegLog = () => join(paths.dir, 'ffmpeg.log');

  it('adds a contact sheet PNG built with ffmpeg tile and names its path', () => {
    fake('ffmpeg', `for a in "$@"; do echo "$a" >> "${ffmpegLog()}"; done\n` +
      'echo "  Duration: 00:00:20.00, start: 0.000000" 1>&2\n' +
      'last=""\nfor a in "$@"; do last="$a"; done\ncase "$last" in *.png) echo png > "$last";; esac\nexit 0');
    const result = runHook(`mira ${paths.video}`);
    const context = contextOf(result.stdout);
    expect(context).toContain('[Video]');
    const match = context.match(/\.omc\/artifacts\/media\/[^\s]+\.png/);
    expect(match).not.toBeNull();
    expect(existsSync(join(paths.project, match![0]))).toBe(true);
    expect(readFileSync(ffmpegLog(), 'utf8')).toContain('tile=4x4');
  });

  it('reports one ffmpeg not found line and still continues when ffmpeg is missing', () => {
    const result = runHook(`mira ${paths.video}`);
    expect(result.status).toBe(0);
    expect(contextOf(result.stdout).split('ffmpeg not found').length - 1).toBe(1);
  });
});

describe('media_frame tool', () => {
  const originalPath = process.env.PATH;
  const argsLog = () => join(paths.dir, 'frame-args.log');

  beforeEach(() => {
    process.env.PATH = paths.bin;
    fake('ffmpeg', `for a in "$@"; do echo "$a" >> "${argsLog()}"; done\n` +
      'last=""\nfor a in "$@"; do last="$a"; done\necho png > "$last"\nexit 0');
  });

  afterEach(() => {
    process.env.PATH = originalPath;
  });

  const argv = (): string[] => readFileSync(argsLog(), 'utf8').split('\n').filter(Boolean);

  it('seeks to a time written as hours, minutes and seconds', async () => {
    await extractFrame({ file: paths.video, at: '1h5m42s', outDir: paths.dir });
    const args = argv();
    expect(args[args.indexOf('-ss') + 1]).toBe('3942');
  });

  it('selects a frame by number when the position is digits only', async () => {
    await extractFrame({ file: paths.video, at: '412', outDir: paths.dir });
    expect(argv()).toContain('select=eq(n\\,412)');
  });

  it('answers an invalid position with isError and runs nothing', async () => {
    const result = await mediaFrameTool.handler({ path: paths.video, at: '-1' });
    expect(result.isError).toBe(true);
    expect(existsSync(argsLog())).toBe(false);
  });
});

describe('media_frame registration', () => {
  it('is registered only with OMC_MEDIA_UNDERSTANDING=1', () => {
    expect(buildOptInTools({ OMC_MEDIA_UNDERSTANDING: '1' }).map((tool) => tool.name)).toContain('media_frame');
    expect(buildOptInTools({}).map((tool) => tool.name)).not.toContain('media_frame');
  });
});
