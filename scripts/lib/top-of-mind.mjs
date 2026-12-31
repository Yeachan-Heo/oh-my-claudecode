/* global process, console, Buffer */

/**
 * Top-of-mind block: repeats a fixed text in every turn, so rules do not fade from context. skill-injector.mjs adds it
 * to its UserPromptSubmit output. Sources, in order: OMC_TOP_OF_MIND_TEXT, the file named by OMC_TOP_OF_MIND_FILE (a
 * leading ~/ is expanded), and with OMC_TOP_OF_MIND_DIRECTIVES=1 the high-priority user directives of project memory that have not expired.
 *
 * Idea from goose's top-of-mind MCP (Apache-2.0, documentation/docs/mcp/tom-mcp.md). The code is written for OMC.
 * The host limits each additionalContext field to 10 000 characters and moves a longer one to a file, so the whole
 * block, frame included, stays within HOST_LIMIT. The learned skills of the same prompt share that field, so the caller
 * passes their length as reservedChars and the block gets only the room that is left. The host keeps each injected
 * block in the conversation, so every turn adds one more copy until the next compaction.
 *
 * With no source set, or with OMC_SKIP_HOOKS=top-of-mind, the block is empty. DISABLE_OMC=1 turns off skill-injector.mjs
 * and with it the block.
 */

import { closeSync, openSync, readSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { loadContextText } from './context-text-loader.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const HOST_LIMIT = 9500;
const DEFAULT_MAX_CHARS = 4000;
const OPEN_TAG = '<top-of-mind>';
const CLOSE_TAG = '</top-of-mind>';
const TRUNCATED_NOTE = '[top-of-mind truncated]';
// The frame is OPEN_TAG, a newline, the body, a newline and CLOSE_TAG.
const FRAME_OVERHEAD = OPEN_TAG.length + CLOSE_TAG.length + 2;
// The smallest limit that still holds the frame, the note and at least one body character.
const MIN_MAX_CHARS = FRAME_OVERHEAD + TRUNCATED_NOTE.length + 2;
// A UTF-8 character is at most 4 bytes, so this many bytes always decode to at least HOST_LIMIT characters.
const FILE_READ_BYTES = HOST_LIMIT * 4;

function isSkipped() {
  const skipped = (process.env.OMC_SKIP_HOOKS || '').split(',').map(name => name.trim());
  return skipped.includes('top-of-mind');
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

// An expiry that has passed ends the directive, as in isDirectiveActive (directive-lifecycle.ts). Only a finite number
// counts, so an entry with null or text in expiresAt never expires.
function isExpired(directive, now) {
  return typeof directive.expiresAt === 'number' && Number.isFinite(directive.expiresAt) && now >= directive.expiresAt;
}

// High-priority directives of the project memory of the prompt's project. The storage module comes from dist/,
// so without a build the directives are skipped and the other sources still apply.
async function readHighPriorityDirectives(projectRoot) {
  // Literal dist paths, checked by scripts/plugin-shipping-surface.mjs.
  const storagePath = join(__dirname, '..', '..', 'dist', 'hooks', 'project-memory', 'storage.js');
  const rootPath = join(__dirname, '..', '..', 'dist', 'hooks', 'project-memory', 'root.js');
  const storage = await import(pathToFileURL(storagePath).href).catch(error => {
    console.error(`[omc top-of-mind] dist/ unavailable: ${error.message}`);
    return null;
  });
  if (!storage) return [];
  const roots = await import(pathToFileURL(rootPath).href).catch(() => null);
  const session = typeof roots?.resolveSessionMemoryRoot === 'function'
    ? roots.resolveSessionMemoryRoot(projectRoot)
    : { ok: true, root: projectRoot };
  if (!session.ok) return [];
  const memory = await storage.loadProjectMemory(session.root);
  if (!Array.isArray(memory?.userDirectives)) return [];
  const now = Date.now();
  return memory.userDirectives
    .filter(directive => directive && directive.priority === 'high' && typeof directive.directive === 'string' && !isExpired(directive, now))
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

// The top-of-mind block for a UserPromptSubmit payload, or '' when no source is set or the block is skipped. Reads only
// the environment and, with the directives switch on, the project memory of the payload's cwd. reservedChars is the
// length of the other text in the same additionalContext field. Its block is '' when no room is left for this one.
export async function topOfMindContext(payload, reservedChars = 0) {
  if (isSkipped()) return '';
  if (HOST_LIMIT - reservedChars < MIN_MAX_CHARS) return '';

  const projectRoot = typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();

  const parts = [(process.env.OMC_TOP_OF_MIND_TEXT || '').trim()];
  const file = (process.env.OMC_TOP_OF_MIND_FILE || '').trim();
  if (file) parts.push(readOptionalFile(expandHome(file)).trim());
  if (process.env.OMC_TOP_OF_MIND_DIRECTIVES === '1') {
    // A broken project memory loses its directives only; the text and the file still apply. Directives are read from the
    // project memory, which a repository can ship, so with the text cleaning on (OMC_CONTEXT_TEXT_SANITIZE) each one is
    // cleaned. The text and the file are the user's own configuration and are written as they are.
    try {
      const writers = await loadContextText();
      const directives = await readHighPriorityDirectives(projectRoot);
      parts.push(...directives.map(directive => (writers ? writers.cleanTextBlock(directive) : directive)));
    } catch (error) {
      console.error(`[omc top-of-mind] cannot read the project directives: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const body = parts.filter(Boolean).join('\n');
  if (!body) return '';

  return fitBlock(body, Math.min(maxCharsFromEnv(process.env.OMC_TOP_OF_MIND_MAX_CHARS), HOST_LIMIT - reservedChars));
}
