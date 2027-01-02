/**
 * Media understanding before a turn: the UserPromptSubmit hook transcribes audio named in the prompt and adds a contact
 * sheet for video, and the media_frame tool extracts one frame. Recognizers and ffmpeg are fakes on PATH; no real
 * binary or account is used. The hook imports the built dist, so the dist must exist (the CI run builds it).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { buildOptInTools } from '../../src/tools/opt-in-tools.js';
import { extractFrame } from '../../src/tools/media-frames.js';
import { mediaFrameTool } from '../../src/tools/media-tools.js';
import { loadMediaUnderstanding } from '../../src/hooks/rules-injector/index.js';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = join(REPO, 'scripts', 'skill-injector.mjs');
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
  // The hook runs under a PATH that holds the fakes and node only, wherever node is installed.
  symlinkSync(process.execPath, join(bin, 'node'));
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

/** The argument parsing of a recognizer stand-in: the directory of --output_dir or --output-dir becomes $out. */
// The name of the transcript is the audio file's name without its extension, as the real recognizers write it. The first
// argument is the audio file, so it is read before the loop shifts the arguments. Only shell expansions are used: the
// sandbox PATH has no basename.
const PARSE_OUT = 'base="${1##*/}"; stem="${base%.*}"; out=""; while [ $# -gt 0 ]; do case "$1" in --output_dir|--output-dir) out="$2"; shift;; esac; shift; done';

/** A fake recognizer that logs each call and writes `text` as the transcript of the file it was given. */
function fakeRecognizer(name: string, text: string, exit = 0): void {
  fake(name, `echo call >> "${callsFile(name)}"\n${PARSE_OUT}\nprintf '%s' '${text}' > "$out/$stem.txt"\nexit ${exit}`);
}

function runHook(prompt: string, env: Record<string, string> = {}, cwd = paths.project, processCwd = cwd) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [HOOK], {
    cwd: processCwd,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'media-test', cwd, prompt }),
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: paths.bin,
      HOME: paths.home,
      OMC_MEDIA_UNDERSTANDING: '1',
      // The plugin root as in a real install: the hook takes its state root from the built dist.
      CLAUDE_PLUGIN_ROOT: REPO,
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
  if (!existsSync(join(REPO, 'dist', 'voice', 'stt.js')) || !existsSync(join(REPO, 'dist', 'tools', 'media-frames.js'))) {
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
    fakeRecognizer('whisper', 'ala ma kota');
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
    expect(calls('whisper')).toBe(1);
  });

  it('does not cache an empty transcript, so a later prompt runs the recognizers again', () => {
    fakeRecognizer('whisper', '');
    runHook(`przeczytaj ${paths.audio}`);
    runHook(`przeczytaj ${paths.audio}`);
    const cacheDir = join(paths.project, '.omc', 'state', 'media-cache');
    expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);
    expect(calls('whisper')).toBe(2);
  });

  it('marks a transcript cut at the recognizer output limit in the context, and caches none of it', () => {
    // The recognizer's file is over the 64 KiB output limit, so the transcript is cut to it.
    writeFileSync(join(paths.dir, 'long.txt'), 'a'.repeat(70 * 1024));
    fake('whisper', `echo call >> "${callsFile('whisper')}"\n${PARSE_OUT}\n${CAT} "${join(paths.dir, 'long.txt')}" > "$out/$stem.txt"`);
    const env = { OMC_MEDIA_MAX_CHARS: '2000' };
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, env).stdout);
    expect(context).toContain('[transcript cut: the recognizer output was over its limit; the rest of the recording was not read]');
    expect(context).toContain('a'.repeat(1000));
    const cacheDir = join(paths.project, '.omc', 'state', 'media-cache');
    expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);
    runHook(`przeczytaj ${paths.audio}`, env);
    expect(calls('whisper')).toBe(2);
  });

  it('skips a file under 1024 bytes without calling a recognizer', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    const small = join(paths.project, 'small.mp3');
    writeFileSync(small, Buffer.alloc(512, 'x'));
    const result = runHook(`przeczytaj ${small}`);
    expect(contextOf(result.stdout)).toContain('empty or corrupt');
    expect(calls('whisper')).toBe(0);
  });

  it('moves to the next recognizer when the first one fails', () => {
    fakeRecognizer('parakeet-mlx', 'nie', 1);
    fakeRecognizer('whisper', 'z drugiej');
    const result = runHook(`przeczytaj ${paths.audio}`);
    expect(contextOf(result.stdout)).toContain('z drugiej');
    expect(calls('parakeet-mlx')).toBe(1);
  });

  it('moves to the next recognizer when the first one prints no text', () => {
    fakeRecognizer('parakeet-mlx', '');
    fakeRecognizer('whisper', 'z drugiej');
    const result = runHook(`przeczytaj ${paths.audio}`);
    expect(contextOf(result.stdout)).toContain('z drugiej');
  });

  it('reports one transcription failure line and still continues when every recognizer fails', () => {
    fakeRecognizer('parakeet-mlx', 'nie', 1);
    fakeRecognizer('whisper', 'nie', 1);
    const result = runHook(`przeczytaj ${paths.audio}`);
    expect(result.status).toBe(0);
    const context = contextOf(result.stdout);
    expect(context.split('transcription failed').length - 1).toBe(1);
    expect(JSON.parse(result.stdout.trim()).continue).toBe(true);
  });

  it('cuts the transcript to OMC_MEDIA_MAX_CHARS and says so', () => {
    writeFileSync(join(paths.dir, 'long.txt'), 'a'.repeat(10000));
    fake('whisper', `echo call >> "${callsFile('whisper')}"\n${PARSE_OUT}\n${CAT} "${join(paths.dir, 'long.txt')}" > "$out/$stem.txt"`);
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_MAX_CHARS: '6000' }).stdout);
    expect(context).toContain('a'.repeat(6000));
    expect(context).not.toContain('a'.repeat(6001));
    expect(context).toContain('cut');
  });

  it('gives each file after a cut transcript a short line that names it, and recognizes only the first', () => {
    writeFileSync(join(paths.dir, 'long.txt'), 'a'.repeat(20000));
    writeFileSync(join(paths.project, 'b.mp3'), Buffer.alloc(4096, 'y'));
    writeFileSync(join(paths.project, 'c.mp3'), Buffer.alloc(4096, 'z'));
    fake('whisper', `echo call >> "${callsFile('whisper')}"\n${PARSE_OUT}\n${CAT} "${join(paths.dir, 'long.txt')}" > "$out/$stem.txt"`);
    const prompt = `przeczytaj ${paths.audio} ${join(paths.project, 'b.mp3')} ${join(paths.project, 'c.mp3')}`;
    const context = contextOf(runHook(prompt, { OMC_MEDIA_MAX_CHARS: '20000' }).stdout);
    // The media text of one prompt has CONTEXT_CHARS (9500) characters at most, as scripts/skill-injector.mjs sets it.
    expect(context.length).toBeLessThanOrEqual(9500);
    expect(context).toContain('cut');
    expect(context).toContain('b.mp3 is left out');
    expect(context).toContain('c.mp3 is left out');
    // Only the first file has room for a transcript, so only it is recognized.
    expect(calls('whisper')).toBe(1);
  });

  it('refuses an audio file over OMC_MEDIA_MAX_BYTES in one line, before any recognizer runs', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_MAX_BYTES: '2000' }).stdout);
    expect(context).toContain('larger than OMC_MEDIA_MAX_BYTES');
    expect(context).not.toContain('transcription failed');
    expect(calls('whisper')).toBe(0);
  });

  it('stops at the deadline: prints the deadline line and exits 0 before the recognizer finishes', () => {
    // The recognizer starts a child in the background that writes a marker one second later, then sleeps far past the
    // deadline. The hook must kill the whole process tree at the deadline, so the marker must not appear afterwards.
    const marker = join(paths.dir, 'late-marker');
    fake('whisper', `(${SLEEP} 1; touch "${marker}") &\n${SLEEP} 10\n${PARSE_OUT}\nprintf 'late' > "$out/$stem.txt"`);
    const result = runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_DEADLINE_MS: '200' });
    expect(result.status).toBe(0);
    expect(contextOf(result.stdout)).toContain('deadline reached');
    expect(result.elapsed).toBeLessThan(5000);
    // Two seconds later: the child would have written the marker after one.
    spawnSync(SLEEP, ['2']);
    expect(existsSync(marker)).toBe(false);
  });

  it('reads an audio file named with a leading @, as Claude Code writes a file mention', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    const context = contextOf(runHook('przeczytaj @a.mp3').stdout);
    expect(context).toContain('ala ma kota');
    expect(calls('whisper')).toBe(1);
  });

  it('refuses a UNC-style name, even one that resolves to an existing file on this host, before any recognizer runs', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    // On a POSIX host //tmp/... names the same file as the absolute path, so only the UNC check keeps it out.
    const unc = `//${paths.audio.replace(/^\/+/, '')}`;
    expect(runHook(`przeczytaj ${unc}`).stdout.trim()).toBe('{"continue":true,"suppressOutput":true}');
    expect(runHook(`przeczytaj \\\\server\\share\\a.mp3`).stdout.trim()).toBe('{"continue":true,"suppressOutput":true}');
    expect(calls('whisper')).toBe(0);
  });

  it('skips a link that points outside the project and the home directory', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    const outsideDir = mkdtempSync(join(tmpdir(), 'omc-media-outside-'));
    try {
      const target = join(outsideDir, 'b.mp3');
      writeFileSync(target, Buffer.alloc(4096, 'x'));
      const link = join(paths.project, 'link.mp3');
      symlinkSync(target, link);
      const result = runHook(`przeczytaj ${link}`);
      expect(result.stdout.trim()).toBe('{"continue":true,"suppressOutput":true}');
      expect(calls('whisper')).toBe(0);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('skips a named pipe with a media extension', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    const fifo = join(paths.project, 'fifo.mp3');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    const result = runHook(`przeczytaj ${fifo}`);
    expect(result.stdout.trim()).toBe('{"continue":true,"suppressOutput":true}');
    expect(calls('whisper')).toBe(0);
  });

  it('returns continue without reading files when the prompt names no media or the switch is off', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    expect(runHook('brak plikow tutaj').stdout.trim()).toBe('{"continue":true,"suppressOutput":true}');
    expect(runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_UNDERSTANDING: '' }).stdout.trim()).toBe('{"continue":true,"suppressOutput":true}');
    expect(calls('whisper')).toBe(0);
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

describe('media understanding hook: video speech', () => {
  const REMOTE = 'https://stt.example.test/v1/audio/transcriptions';
  const WITH_AUDIO = ['  Duration: 00:00:10.00, start: 0.000000', '  Stream #0:0: Video: h264', '  Stream #0:1: Audio: aac'];
  const SILENT = ['  Duration: 00:00:20.00, start: 0.000000', '  Stream #0:0: Video: h264'];
  const ffmpegLog = () => join(paths.dir, 'ffmpeg.log');
  const requestLog = () => join(paths.dir, 'requests.log');
  // One argument per line, as the fake writes them, so a whole argument is compared and not a part of a path.
  const ffmpegArgs = (): string[] => readFileSync(ffmpegLog(), 'utf8').split('\n').filter(Boolean);

  /** A fake ffmpeg: its banner is printed on stderr, a sheet or a WAV is written to the last argument. */
  function fakeFfmpeg(banner: string[], wavBody = 'echo wav > "$last"'): void {
    const lines = banner.map((line) => `echo '${line}' 1>&2`).join('\n');
    fake('ffmpeg', `for a in "$@"; do echo "$a" >> "${ffmpegLog()}"; done\n${lines}\n` +
      `last=""\nfor a in "$@"; do last="$a"; done\ncase "$last" in *.png) echo png > "$last";; *.wav) ${wavBody};; esac\nexit 0`);
  }

  /** The hook's fetch is a stub that logs each request URL and answers with `text`, so no network is used. */
  function remoteStub(text: string): Record<string, string> {
    const stub = join(paths.dir, 'fetch-stub.mjs');
    writeFileSync(
      stub,
      `import { appendFileSync } from 'fs';\n` +
        `globalThis.fetch = async (url) => {\n` +
        `  appendFileSync(${JSON.stringify(requestLog())}, String(url) + '\\n');\n` +
        `  return new Response(JSON.stringify({ text: ${JSON.stringify(text)} }), { status: 200 });\n` +
        `};\n`,
    );
    return { NODE_OPTIONS: `--import=${pathToFileURL(stub).href}` };
  }

  const requests = () => (existsSync(requestLog()) ? readFileSync(requestLog(), 'utf8').split('\n').filter(Boolean).length : 0);

  it('gives today\'s text and today\'s upload with the switches unset: no speech, and the audio goes to the endpoint once', () => {
    fakeFfmpeg(WITH_AUDIO);
    const env = { OMC_VOICE_STT_URL: REMOTE, ...remoteStub('remote words') };
    const video = contextOf(runHook(`mira ${paths.video}`, env).stdout);
    expect(video).toContain('contact sheet (16 frames, 4x4)');
    expect(video).not.toContain('[Video speech]');
    expect(ffmpegArgs()).not.toContain('-vn');
    expect(requests()).toBe(0);
    const audio = contextOf(runHook(`przeczytaj ${paths.audio}`, env).stdout);
    expect(audio).toContain('remote words');
    expect(readFileSync(requestLog(), 'utf8').trim()).toBe(REMOTE);
  });

  it('adds the transcript below the contact sheet with OMC_MEDIA_VIDEO_SPEECH=1', () => {
    fakeFfmpeg(WITH_AUDIO);
    fakeRecognizer('whisper', 'ala ma kota');
    const context = contextOf(runHook(`mira ${paths.video}`, { OMC_MEDIA_VIDEO_SPEECH: '1' }).stdout);
    expect(context).toContain('contact sheet (16 frames, 4x4)');
    expect(context).toContain('[Video speech]');
    expect(context.indexOf('[Video speech]')).toBeGreaterThan(context.indexOf('contact sheet (16 frames, 4x4)'));
    expect(context).toContain('ala ma kota');
    expect(calls('whisper')).toBe(1);
  });

  it('says a silent video has no audio track, keeps the sheet and runs no recognizer', () => {
    fakeFfmpeg(SILENT);
    fakeRecognizer('whisper', 'ala ma kota');
    const context = contextOf(runHook(`mira ${paths.video}`, { OMC_MEDIA_VIDEO_SPEECH: '1' }).stdout);
    expect(context).toContain('contact sheet (16 frames, 4x4)');
    expect(context).toContain('[Video speech] the video has no audio track');
    expect(calls('whisper')).toBe(0);
  });

  it('sends no request for audio or video without OMC_MEDIA_REMOTE=1, and names that switch', () => {
    fakeFfmpeg(WITH_AUDIO);
    const env = {
      OMC_MEDIA_VIDEO_SPEECH: '1',
      OMC_MEDIA_ASK_REMOTE: '1',
      OMC_VOICE_STT_URL: REMOTE,
      ...remoteStub('never sent'),
    };
    const video = contextOf(runHook(`mira ${paths.video}`, env).stdout);
    expect(video).toContain('OMC_MEDIA_REMOTE=1');
    const audio = contextOf(runHook(`przeczytaj ${paths.audio}`, env).stdout);
    expect(audio).toContain('OMC_MEDIA_REMOTE=1');
    expect(requests()).toBe(0);
    expect(video + audio).not.toContain('never sent');
  });

  it('sends the video audio to the remote recognizer once with OMC_MEDIA_REMOTE=1', () => {
    fakeFfmpeg(WITH_AUDIO);
    const env = {
      OMC_MEDIA_VIDEO_SPEECH: '1',
      OMC_MEDIA_ASK_REMOTE: '1',
      OMC_MEDIA_REMOTE: '1',
      OMC_VOICE_STT_URL: REMOTE,
      ...remoteStub('remote words'),
    };
    const context = contextOf(runHook(`mira ${paths.video}`, env).stdout);
    expect(context).toContain('remote words');
    expect(requests()).toBe(1);
  });

  it('sends no request when the project of the prompt or the directory of the hook disables external LLMs', () => {
    fakeFfmpeg(WITH_AUDIO);
    mkdirSync(join(paths.project, '.claude'));
    writeFileSync(join(paths.project, '.claude', 'omc.jsonc'), '{ "security": { "disableExternalLLM": true } }');
    const env = { OMC_MEDIA_VIDEO_SPEECH: '1', OMC_VOICE_STT_URL: REMOTE, ...remoteStub('never sent') };
    for (const file of [paths.audio, paths.video]) {
      for (const [cwd, processCwd] of [[paths.project, paths.home], [paths.home, paths.project]]) {
        const context = contextOf(runHook(`mira ${file}`, env, cwd, processCwd).stdout);
        expect(context).toContain('disableExternalLLM is set, so the recording is not sent');
      }
    }
    expect(requests()).toBe(0);
  });

  it('sends the audio file to the remote recognizer once with OMC_MEDIA_REMOTE=1', () => {
    fakeFfmpeg(WITH_AUDIO);
    const env = { OMC_MEDIA_ASK_REMOTE: '1', OMC_MEDIA_REMOTE: '1', OMC_VOICE_STT_URL: REMOTE, ...remoteStub('remote words') };
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, env).stdout);
    expect(context).toContain('remote words');
    expect(requests()).toBe(1);
  });

  it('sends no audio to the remote recognizer in an off-record session, even with OMC_MEDIA_REMOTE=1, and uses a local one', () => {
    fakeRecognizer('whisper', 'local words');
    const env = {
      OMC_OFF_RECORD: '1',
      OMC_JEV_LOG_DIR: join(paths.dir, 'jev-logs'),
      OMC_MEDIA_ASK_REMOTE: '1',
      OMC_MEDIA_REMOTE: '1',
      OMC_VOICE_STT_URL: REMOTE,
      ...remoteStub('never sent'),
    };
    expect(setOffRecord({ sessionId: 'media-test', offRecord: true }, env)).toBe(true);
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, env).stdout);
    expect(context).toContain('local words');
    expect(context).not.toContain('never sent');
    expect(requests()).toBe(0);
    expect(calls('whisper')).toBe(1);
  });

  it('sends no audio to the remote recognizer and caches nothing when the prompt itself starts the off-record command', () => {
    // No marker is written here: the keyword detector writes it for the same prompt, and this hook runs without it.
    fakeRecognizer('whisper', 'local words');
    const env = {
      OMC_OFF_RECORD: '1',
      OMC_JEV_LOG_DIR: join(paths.dir, 'jev-logs'),
      OMC_MEDIA_ASK_REMOTE: '1',
      OMC_MEDIA_REMOTE: '1',
      OMC_VOICE_STT_URL: REMOTE,
      ...remoteStub('never sent'),
    };
    const context = contextOf(runHook(`omc: off-record\nprzeczytaj ${paths.audio}`, env).stdout);
    expect(context).toContain('local words');
    expect(context).not.toContain('never sent');
    expect(requests()).toBe(0);
    expect(calls('whisper')).toBe(1);
    expect(existsSync(join(paths.project, '.omc', 'state', 'media-cache')), 'an off-record prompt must not write the media cache').toBe(false);
  });

  it('names the off-record hold, not OMC_MEDIA_REMOTE, when an off-record session has no local recognizer', () => {
    const env = {
      OMC_OFF_RECORD: '1',
      OMC_JEV_LOG_DIR: join(paths.dir, 'jev-logs'),
      OMC_MEDIA_ASK_REMOTE: '1',
      OMC_VOICE_STT_URL: REMOTE,
      ...remoteStub('never sent'),
    };
    expect(setOffRecord({ sessionId: 'media-test', offRecord: true }, env)).toBe(true);
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, env).stdout);
    expect(context).toContain('off-record session: the audio is not sent to OMC_VOICE_STT_URL');
    expect(context).not.toContain('OMC_MEDIA_REMOTE=1');
    expect(requests()).toBe(0);
  });

  it('keeps the contact sheet and says so when the deadline stops the speech', () => {
    // The WAV run sleeps past the deadline; the hook kills it there, and the sheet made before it stays in the context.
    fakeFfmpeg(WITH_AUDIO, `exec ${SLEEP} 10`);
    const result = runHook(`mira ${paths.video}`, { OMC_MEDIA_VIDEO_SPEECH: '1', OMC_MEDIA_DEADLINE_MS: '2000' });
    expect(result.status).toBe(0);
    const context = contextOf(result.stdout);
    expect(context).toContain('contact sheet (16 frames, 4x4)');
    expect(context).toContain('deadline reached');
    expect(result.elapsed).toBeLessThan(10_000);
  });

  it('says that the deadline stopped the speech when the time limit ends just before it', () => {
    fakeFfmpeg(WITH_AUDIO, `exec ${SLEEP} 10`);
    const early = join(paths.dir, 'early-timers.mjs');
    writeFileSync(early, 'const set = globalThis.setTimeout;\n' +
      'globalThis.setTimeout = (run, ms, ...args) => set(run, ms > 500 ? ms - 20 : ms, ...args);\n');
    const result = runHook(`mira ${paths.video}`, {
      OMC_MEDIA_VIDEO_SPEECH: '1', OMC_MEDIA_DEADLINE_MS: '2000', NODE_OPTIONS: `--import=${pathToFileURL(early).href}`,
    });
    const context = contextOf(result.stdout);
    expect(context).toContain('contact sheet (16 frames, 4x4)');
    expect(context).toContain('deadline reached');
  });

  it('keeps the contact sheet when the speech fails, with the failure in one line', () => {
    // No recognizer is on the PATH and no remote one is set.
    fakeFfmpeg(WITH_AUDIO);
    const context = contextOf(runHook(`mira ${paths.video}`, { OMC_MEDIA_VIDEO_SPEECH: '1' }).stdout);
    expect(context).toContain('contact sheet (16 frames, 4x4)');
    expect(context.split('[Video speech] transcription failed').length - 1).toBe(1);
    expect(context).not.toContain('OMC_MEDIA_REMOTE=1');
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

describe('media understanding hook: the switch', () => {
  it('adds the transcript to the context that skill-injector answers with, while the switch is on', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`).stdout);
    expect(context).toContain('[Audio]');
    expect(context).toContain('ala ma kota');
  });

  it('adds no media context and runs no recognizer while the switch is off', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    const result = runHook(`przeczytaj ${paths.audio}`, { OMC_MEDIA_UNDERSTANDING: '' });
    expect(result.stdout.trim()).toBe('{"continue":true,"suppressOutput":true}');
    expect(calls('whisper')).toBe(0);
  });
});

describe('media understanding hook: off-record session', () => {
  const cacheDir = (): string => join(paths.project, '.omc', 'state', 'media-cache');
  const offRecordEnv = (): Record<string, string> => ({ OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(paths.dir, 'jev-logs') });

  it('reads the transcript of an off-record session but writes no cache entry', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    const env = offRecordEnv();
    expect(setOffRecord({ sessionId: 'media-test', offRecord: true }, env)).toBe(true);
    const context = contextOf(runHook(`przeczytaj ${paths.audio}`, env).stdout);
    expect(context).toContain('ala ma kota');
    expect(existsSync(cacheDir()), 'an off-record session must not write the media cache').toBe(false);
  });

  it('control: a session on the record caches its transcript', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    runHook(`przeczytaj ${paths.audio}`, offRecordEnv());
    expect(readdirSync(cacheDir())).toHaveLength(1);
  });
});

describe('media understanding hook: the room of the shared context field', () => {
  // Transcripts of 10000 characters cut to 6000 each would fill the 9500 characters of the field. The room of the top-of-mind
  // block is kept while its switch is on, and the transcripts keep the whole field while it is off.
  function threeLongTranscripts(): string {
    writeFileSync(join(paths.dir, 'long.txt'), 'a'.repeat(10000));
    fake('whisper', `echo call >> "${callsFile('whisper')}"\n${PARSE_OUT}\n${CAT} "${join(paths.dir, 'long.txt')}" > "$out/$stem.txt"`);
    return ['one', 'two', 'three']
      .map((name) => {
        const file = join(paths.project, `${name}.mp3`);
        writeFileSync(file, Buffer.alloc(4096, name));
        return file;
      })
      .join(' ');
  }

  it('keeps the top-of-mind block in the field when the media step and the top-of-mind switch are both on', () => {
    const context = contextOf(runHook(`przeczytaj ${threeLongTranscripts()}`, { OMC_TOP_OF_MIND_TEXT: 'stala-dyrektywa-42' }).stdout);
    expect(context).toContain('stala-dyrektywa-42');
    expect(context).toContain('[Audio]');
    expect(context.length).toBeLessThanOrEqual(9500);
  });

  it('fills the field with transcripts while the top-of-mind switch is off, within the same field limit', () => {
    const context = contextOf(runHook(`przeczytaj ${threeLongTranscripts()}`).stdout);
    expect(context).toContain('a'.repeat(6000));
    expect(context).not.toContain('stala-dyrektywa-42');
    expect(context.length).toBeLessThanOrEqual(9500);
  });
});

describe('media understanding hook: the default path', () => {
  // The rules injector loads on every session (session start, rules injection, content rules). Its built module must not
  // import the voice or frame modules, or every session pays for them while OMC_MEDIA_UNDERSTANDING is off.
  it('keeps the voice and frame modules out of the built rules injector imports', () => {
    const built = readFileSync(join(REPO, 'dist', 'hooks', 'rules-injector', 'index.js'), 'utf8');
    expect(built).not.toMatch(/^\s*(?:export|import)\b[^;]*\bfrom\s*['"][^'"]*(?:voice\/|media-frames)/m);
  });

  it('gives the media functions only when the media step asks for them', async () => {
    const media = await loadMediaUnderstanding();
    expect(typeof media.transcribeQueued).toBe('function');
    expect(typeof media.mediaSettings).toBe('function');
    expect(typeof media.writeContactSheet).toBe('function');
  });
});

describe('media understanding hook: .omc root', () => {
  // A failure names where the cache went, so a wrong root shows its value and not a bare boolean.
  const cacheDirs = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isDirectory() && entry.name === 'media-cache')
      .map((entry) => join(entry.parentPath ?? entry.path, entry.name));

  function repositorySubdirectoryAudio(): { sub: string; audio: string } {
    spawnSync('git', ['init', '-q', paths.project]);
    fakeRecognizer('whisper', 'ala ma kota');
    const sub = join(paths.project, 'sub');
    mkdirSync(sub);
    const audio = join(sub, 'b.mp3');
    writeFileSync(audio, Buffer.alloc(4096, 'x'));
    return { sub, audio };
  }

  // The hook environment of this file has no git on PATH (the fakes directory and node only). The repository is then known
  // from its .git entry alone, and the canonical resolver, which asks git, would send the cache to the home directory.
  it('keeps the cache and the contact sheet in the repository .omc when the prompt runs in a subdirectory and git is not on PATH', () => {
    const { sub, audio } = repositorySubdirectoryAudio();
    expect(spawnSync('git', ['--version'], { env: { PATH: paths.bin }, encoding: 'utf8' }).error?.code).toBe('ENOENT');
    const result = runHook(`przeczytaj ${audio}`, {}, sub);
    expect(contextOf(result.stdout)).toContain('ala ma kota');
    expect(cacheDirs(paths.dir)).toEqual([join(paths.project, '.omc', 'state', 'media-cache')]);
  });

  it('keeps the cache in the repository .omc when the prompt runs in a subdirectory and git is on PATH', () => {
    const { sub, audio } = repositorySubdirectoryAudio();
    const result = runHook(
      `przeczytaj ${audio}`,
      { PATH: `${paths.bin}:${dirname(process.execPath)}:${process.env.PATH ?? ''}` },
      sub,
    );
    expect(contextOf(result.stdout)).toContain('ala ma kota');
    expect(cacheDirs(paths.dir)).toEqual([join(paths.project, '.omc', 'state', 'media-cache')]);
  });

  it('outside git, keeps the cache in the project .omc and never in the home directory', () => {
    fakeRecognizer('whisper', 'ala ma kota');
    runHook(`przeczytaj ${paths.audio}`);
    expect(existsSync(join(paths.project, '.omc', 'state', 'media-cache'))).toBe(true);
    expect(existsSync(join(paths.home, '.omc'))).toBe(false);
  });
});
