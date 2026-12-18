#!/usr/bin/env node

/**
 * UserPromptSubmit hook: media understanding before the turn (switch: OMC_MEDIA_UNDERSTANDING=1, off by default).
 *
 * Audio files named in the prompt are transcribed by the recognizer queue of src/voice/stt.ts (the configured
 * recognizer first, then the local ones on the PATH). Each transcript is added as untrusted data, cut to
 * OMC_MEDIA_MAX_CHARS characters, and cached under .omc/state/media-cache by the file's SHA-256. Video files get a
 * 4x4 contact sheet of frames under .omc/artifacts/media (src/tools/media-tools.ts).
 *
 * Behaviour follows openclaw's docs/nodes/media-understanding.md and docs/nodes/audio.md (MIT), and the contact sheet
 * with a frame by position follows oh-my-pi's prompts/system/video-attachment.md (MIT).
 *
 * The host ends a hook at its timeout and then drops its whole output, so the hook has its own deadline
 * (OMC_MEDIA_DEADLINE_MS): it stops at the deadline, keeps the blocks it has, and says so in one line.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, relative, sep } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { untrustedEnvelope } from './lib/context-text-sanitize.mjs';
import { findMediaPaths } from './lib/media-paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_DEADLINE_MS = 110_000;
const MIN_AUDIO_BYTES = 1024;
const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
const DEADLINE_LINE = '[Media] deadline reached';

// Modules of dist are loaded through the plugin root, as the rules injector does. Each one is loaded on first use, so a
// prompt without media does not pay for it. A missing build makes the file report its failure instead.
const loaded = new Map();
async function loadDist(relativePath) {
  if (!loaded.has(relativePath)) {
    let module = null;
    try {
      const runtimeBase = process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..');
      module = await import(pathToFileURL(join(runtimeBase, 'dist', relativePath)).href);
    } catch {
      module = null;
    }
    loaded.set(relativePath, module);
  }
  return loaded.get(relativePath);
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function readConfig(env) {
  return {
    maxBytes: positiveInteger(env.OMC_MEDIA_MAX_BYTES, DEFAULT_MAX_BYTES),
    maxChars: positiveInteger(env.OMC_MEDIA_MAX_CHARS, DEFAULT_MAX_CHARS),
    deadlineMs: positiveInteger(env.OMC_MEDIA_DEADLINE_MS, DEFAULT_DEADLINE_MS),
  };
}

function oneLine(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The transcript cut to `maxChars`, with a line that says how many characters were left out. */
function cutText(text, maxChars) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[transcript cut: ${text.length - maxChars} characters left out]`;
}

function cachePath(project, sha) {
  return join(project, '.omc', 'state', 'media-cache', `${sha}.txt`);
}

function readCache(project, sha) {
  const file = cachePath(project, sha);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function writeCache(project, sha, text) {
  const file = cachePath(project, sha);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
}

/** One audio file: its block for the prompt context, or the deadline line when the deadline passed. */
async function describeAudio(item, { config, deadlineAt, project }) {
  if (item.size < MIN_AUDIO_BYTES) return '[Audio] (empty or corrupt file)';
  const sha = sha256(item.path);
  let text = readCache(project, sha);
  if (text === null) {
    try {
      const stt = await loadDist('voice/stt.js');
      if (!stt) throw new Error('the plugin build is missing');
      text = (await stt.transcribeQueued(item.path, { maxBytes: config.maxBytes, deadlineAt })).text;
    } catch (error) {
      if (Date.now() >= deadlineAt) return DEADLINE_LINE;
      return `[Audio] transcription failed: ${oneLine(error)}`;
    }
    writeCache(project, sha, text);
  }
  return `[Audio] ${item.path}\n${untrustedEnvelope(cutText(text, config.maxChars), 'file-content')}`;
}

/** One video file: its contact sheet and duration, or the reason no sheet was made. */
async function describeVideo(item, { deadlineAt, project }) {
  if (item.size > VIDEO_MAX_BYTES) return `[Video] ${item.path}: file is larger than 50 MB`;
  const sheetFile = join(project, '.omc', 'artifacts', 'media', `${sha256(item.path).slice(0, 16)}.png`);
  let duration;
  try {
    const media = await loadDist('tools/media-tools.js');
    if (!media) throw new Error('the plugin build is missing');
    mkdirSync(dirname(sheetFile), { recursive: true });
    ({ duration } = await media.writeContactSheet(item.path, sheetFile, deadlineAt));
  } catch (error) {
    if (Date.now() >= deadlineAt) return DEADLINE_LINE;
    return `[Video] ${item.path}: ${oneLine(error)}`;
  }
  const sheet = relative(project, sheetFile).split(sep).join('/');
  return [
    `[Video] ${item.path}`,
    `duration: ${duration === null ? 'unknown' : `${duration.toFixed(1)} s`}`,
    `contact sheet (16 frames, 4x4): ${sheet}, read it with the Read tool`,
    'for one frame at full size, use the media_frame tool with the path and a position',
  ].join('\n');
}

function describe(item, context) {
  return item.kind === 'video' ? describeVideo(item, context) : describeAudio(item, context);
}

function createHookOutput(additionalContext) {
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext,
    },
  };
}

async function main() {
  const print = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(0));
  if (process.env.OMC_MEDIA_UNDERSTANDING !== '1') {
    print({ continue: true });
    return;
  }
  try {
    const input = await readStdin();
    let data = {};
    try {
      data = JSON.parse(input);
    } catch {
      // No JSON on stdin: nothing to read.
    }
    const project = data.cwd || process.cwd();
    const items = findMediaPaths(data.prompt, project);
    if (items.length === 0) {
      print({ continue: true });
      return;
    }
    const config = readConfig(process.env);
    const deadlineAt = Date.now() + config.deadlineMs;
    const blocks = [];
    for (const item of items) {
      if (Date.now() >= deadlineAt) {
        blocks.push(DEADLINE_LINE);
        break;
      }
      blocks.push(await describe(item, { config, deadlineAt, project }));
      if (blocks.at(-1) === DEADLINE_LINE) break;
    }
    print(blocks.length > 0 ? createHookOutput(blocks.join('\n\n')) : { continue: true });
  } catch {
    print({ continue: true });
  }
}

main();
