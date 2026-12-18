#!/usr/bin/env node

/**
 * UserPromptSubmit hook: media understanding before the turn (switch: OMC_MEDIA_UNDERSTANDING=1, off by default).
 *
 * The audio files the prompt names are transcribed by the recognizer queue of src/voice/stt.ts (the configured
 * recognizer first, then the local ones on the PATH). Each transcript is added as untrusted data, cut to
 * OMC_MEDIA_MAX_CHARS characters, and cached under .omc/state/media-cache by the file's SHA-256.
 *
 * The host ends a hook at its timeout and then drops its whole output, so the hook has its own deadline
 * (OMC_MEDIA_DEADLINE_MS): it stops at the deadline, keeps the blocks it has, and says so in one line.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { untrustedEnvelope } from './lib/context-text-sanitize.mjs';
import { findMediaPaths } from './lib/media-paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// The transcriber lives in dist, loaded through the plugin root like the rules injector does. It is loaded only when an
// audio file is found, so a prompt without media does not pay for it. Without a build each file reports the failure.
let voice;
async function loadVoice() {
  if (voice !== undefined) return voice;
  try {
    const runtimeBase = process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..');
    voice = await import(pathToFileURL(join(runtimeBase, 'dist', 'voice', 'stt.js')).href);
  } catch {
    voice = null;
  }
  return voice;
}

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_DEADLINE_MS = 110_000;
const MIN_AUDIO_BYTES = 1024;
const DEADLINE_LINE = '[Media] deadline reached';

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
  const sha = createHash('sha256').update(readFileSync(item.path)).digest('hex');
  let text = readCache(project, sha);
  if (text === null) {
    try {
      const stt = await loadVoice();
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

async function describe(item, context) {
  if (item.kind === 'audio') return describeAudio(item, context);
  return null;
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
      const block = await describe(item, { config, deadlineAt, project });
      if (block !== null) blocks.push(block);
      if (blocks.at(-1) === DEADLINE_LINE) break;
    }
    print(blocks.length > 0 ? createHookOutput(blocks.join('\n\n')) : { continue: true });
  } catch {
    print({ continue: true });
  }
}

main();
