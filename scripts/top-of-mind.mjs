#!/usr/bin/env node
/* global process, console, Buffer */

/**
 * UserPromptSubmit: top-of-mind block.
 * Repeats a fixed text in every turn, so rules do not fade from context. Sources, in order:
 * OMC_TOP_OF_MIND_TEXT, the file named by OMC_TOP_OF_MIND_FILE (a leading ~/ is expanded), and with
 * OMC_TOP_OF_MIND_DIRECTIVES=1 the high-priority user directives of project memory.
 *
 * Idea from goose's top-of-mind MCP (Apache-2.0, documentation/docs/mcp/tom-mcp.md). The code is written for OMC.
 * The host limits each additionalContext field to 10 000 characters and moves a longer one to a file, so the whole
 * block, frame included, stays within HOST_LIMIT. The host keeps each injected block in the conversation, so every
 * turn adds one more copy until the next compaction.
 *
 * Disabled by DISABLE_OMC=1 or OMC_SKIP_HOOKS=top-of-mind. With no source, or when every source is empty or missing,
 * the hook prints nothing and exits 0.
 */

import { closeSync, openSync, readSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const HOST_LIMIT = 9500;
const DEFAULT_MAX_CHARS = 4000;
const OPEN_TAG = '<top-of-mind>';
const CLOSE_TAG = '</top-of-mind>';
const TRUNCATED_NOTE = '[top-of-mind truncated]';
// The frame is OPEN_TAG, a newline, the body, a newline and CLOSE_TAG.
const FRAME_OVERHEAD = OPEN_TAG.length + CLOSE_TAG.length + 2;
// The smallest limit that still holds the frame, the note and at least one body character.
const MIN_MAX_CHARS = FRAME_OVERHEAD + TRUNCATED_NOTE.length + 1;
// A UTF-8 character is at most 4 bytes, so this many bytes always decode to at least HOST_LIMIT characters.
const FILE_READ_BYTES = HOST_LIMIT * 4;

function isDisabled() {
  const skipped = (process.env.OMC_SKIP_HOOKS || '').split(',').map(name => name.trim());
  return process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    skipped.includes('top-of-mind');
}

// An unset, non-integer or too small value falls back to the default. Values above the host limit are cut to it.
function maxCharsFromEnv(raw) {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_CHARS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_MAX_CHARS) return DEFAULT_MAX_CHARS;
  return Math.min(value, HOST_LIMIT);
}

function expandHome(path) {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

// Reads at most maxBytes from the start of the file.
function readFileHead(path, maxBytes) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytes = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.toString('utf-8', 0, bytes);
  } finally {
    closeSync(fd);
  }
}

function readOptionalFile(path) {
  try {
    return readFileHead(path, FILE_READ_BYTES);
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error(`[omc top-of-mind] cannot read ${path}: ${error.message}`);
    return '';
  }
}

// High-priority directives of the project memory of the prompt's project. The storage module comes from dist/,
// so without a build the directives are skipped and the other sources still apply.
async function readHighPriorityDirectives(projectRoot) {
  const storagePath = join(__dirname, '..', 'dist', 'hooks', 'project-memory', 'storage.js');
  const storage = await import(pathToFileURL(storagePath).href).catch(error => {
    console.error(`[omc top-of-mind] dist/ unavailable: ${error.message}`);
    return null;
  });
  if (!storage) return [];
  const memory = await storage.loadProjectMemory(projectRoot);
  if (!Array.isArray(memory?.userDirectives)) return [];
  return memory.userDirectives
    .filter(directive => directive.priority === 'high' && typeof directive.directive === 'string')
    .map(directive => directive.directive.trim());
}

// Cuts to at most length UTF-16 units without leaving a high surrogate whose low half lies after the cut.
function cutBefore(text, length) {
  if (text.length <= length) return text;
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

// The whole block, frame included, stays within maxChars. A longer body keeps its start and ends with the note.
function fitBlock(body, maxChars) {
  const room = maxChars - FRAME_OVERHEAD;
  const fitted = body.length <= room
    ? body
    : `${cutBefore(body, room - TRUNCATED_NOTE.length - 1).trimEnd()}\n${TRUNCATED_NOTE}`;
  return `${OPEN_TAG}\n${fitted}\n${CLOSE_TAG}`;
}

function parsePayload(input) {
  try {
    const parsed = JSON.parse(input);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function main() {
  const input = await readStdin();
  if (isDisabled()) return;

  // The payload is read only for its cwd, which selects the project memory of the directives.
  const payload = parsePayload(input);
  const projectRoot = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();

  const parts = [(process.env.OMC_TOP_OF_MIND_TEXT || '').trim()];
  const file = (process.env.OMC_TOP_OF_MIND_FILE || '').trim();
  if (file) parts.push(readOptionalFile(expandHome(file)).trim());
  if (process.env.OMC_TOP_OF_MIND_DIRECTIVES === '1') parts.push(...await readHighPriorityDirectives(projectRoot));

  const body = parts.filter(Boolean).join('\n');
  if (!body) return;

  const maxChars = maxCharsFromEnv(process.env.OMC_TOP_OF_MIND_MAX_CHARS);
  console.log(JSON.stringify({
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: fitBlock(body, maxChars),
    },
  }));
}

main().catch(error => {
  console.error(`[omc top-of-mind] ${error instanceof Error ? error.message : String(error)}`);
});
