/* global process */

/**
 * The media understanding step of the UserPromptSubmit hook skill-injector.mjs (switch: OMC_MEDIA_UNDERSTANDING=1, off by
 * default; the hook loads this module only while the switch is on).
 *
 * Audio files named in the prompt are transcribed by the recognizer queue of src/voice/stt.ts (the configured
 * recognizer first, then the local ones on the PATH). Each transcript is added as untrusted data, cut to
 * OMC_MEDIA_MAX_CHARS characters, and cached under the project's .omc/state/media-cache by the file's SHA-256. Video
 * files get a 4x4 contact sheet of frames under .omc/artifacts/media (src/tools/media-frames.ts).
 *
 * Behaviour follows openclaw's docs/nodes/media-understanding.md and docs/nodes/audio.md (MIT), and the contact sheet
 * with a frame by position follows oh-my-pi's prompts/system/video-attachment.md (MIT).
 *
 * The host ends a hook at its timeout and then drops its whole output, so the step has its own deadline
 * (OMC_MEDIA_DEADLINE_MS): it stops at the deadline, keeps the blocks it has, and says so in one line.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, relative, sep } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { untrustedEnvelope } from './context-text-sanitize.mjs';
import { findMediaPaths } from './media-paths.mjs';
import { projectOmcRoot } from './state-root.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const MIN_AUDIO_BYTES = 1024;
const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
const DEADLINE_LINE = '[Media] deadline reached';

// The transcriber and the frame functions come from the built rules injector, which is already committed on dev: the
// shipping gate follows only a literal dist path to a committed file, and the new modules ship with the next release
// build. The functions are loaded on first use by the injector's loadMediaUnderstanding(), so a prompt without media does
// not pay for them. A missing build, or one that predates the loader, makes the step say so instead of stopping the prompt.
let builtMedia;
async function loadBuilt() {
  if (builtMedia === undefined) {
    try {
      const runtimeBase = process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..', '..');
      const built = await import(pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'rules-injector', 'index.js')).href);
      builtMedia = typeof built.loadMediaUnderstanding === 'function' ? await built.loadMediaUnderstanding() : null;
    } catch {
      builtMedia = null;
    }
  }
  return builtMedia;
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

function cachePath(omcRoot, sha) {
  return join(omcRoot, 'state', 'media-cache', `${sha}.txt`);
}

function readCache(omcRoot, sha) {
  const file = cachePath(omcRoot, sha);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function writeCache(omcRoot, sha, text) {
  const file = cachePath(omcRoot, sha);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
}

/** One audio file: its block for the prompt context, or the deadline line when the deadline passed. */
async function describeAudio(item, { settings, deadlineAt, omcRoot }) {
  if (item.size < MIN_AUDIO_BYTES) return '[Audio] (empty or corrupt file)';
  // The size is checked before the file is read, so a huge file is never hashed or sent.
  if (item.size > settings.maxBytes) return `[Audio] ${item.path}: file is larger than OMC_MEDIA_MAX_BYTES`;
  let sha;
  let text;
  try {
    sha = sha256(item.path);
    text = readCache(omcRoot, sha);
    if (text === null) {
      const built = await loadBuilt();
      if (typeof built?.transcribeQueued !== 'function') throw new Error('the plugin build is missing');
      text = (await built.transcribeQueued(item.path, { maxBytes: settings.maxBytes, deadlineAt })).text;
      // Empty text is not cached, so a later prompt tries the recognizers again.
      if (text !== '') writeCache(omcRoot, sha, text);
    }
  } catch (error) {
    if (Date.now() >= deadlineAt) return DEADLINE_LINE;
    return `[Audio] transcription failed: ${oneLine(error)}`;
  }
  return `[Audio] ${item.path}\n${untrustedEnvelope(cutText(text, settings.maxChars), 'file-content')}`;
}

/** One video file: its contact sheet and duration, or the reason no sheet was made. */
async function describeVideo(item, { media, deadlineAt, omcRoot, project }) {
  if (item.size > VIDEO_MAX_BYTES) return `[Video] ${item.path}: file is larger than 50 MB`;
  const sheetFile = join(omcRoot, 'artifacts', 'media', `${sha256(item.path).slice(0, 16)}.png`);
  let duration;
  try {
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

/**
 * The media context of a prompt: the text the hook adds to the turn, or null when the prompt names no media. A failure
 * is answered with a line in the text and never throws, so the hook still answers the prompt.
 */
export async function mediaContext(data) {
  try {
    const project = data.cwd || process.cwd();
    const items = findMediaPaths(data.prompt, project);
    if (items.length === 0) return null;
    const media = await loadBuilt();
    if (typeof media?.mediaSettings !== 'function' || typeof media?.writeContactSheet !== 'function') {
      return '[Media] the plugin build is missing';
    }
    const settings = media.mediaSettings(process.env);
    // The .omc of the repository or workspace, or of the project outside git (never the home directory).
    const omcRoot = await projectOmcRoot(project);
    const deadlineAt = Date.now() + settings.deadlineMs;
    const blocks = [];
    for (const item of items) {
      if (Date.now() >= deadlineAt) {
        blocks.push(DEADLINE_LINE);
        break;
      }
      const block =
        item.kind === 'video'
          ? await describeVideo(item, { media, deadlineAt, omcRoot, project })
          : await describeAudio(item, { settings, deadlineAt, omcRoot });
      blocks.push(block);
      if (block === DEADLINE_LINE) break;
    }
    return blocks.join('\n\n');
  } catch {
    return null;
  }
}
