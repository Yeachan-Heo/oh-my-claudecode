/* global process */
// OMC Post-Tool-Formatter (PostToolUse for Write, Edit and MultiEdit)
// Runs the configured formatters on the file the agent has just changed. Opt-in: OMC_FORMATTER=1 is the only switch. A
// `formatter` key in the user's .omc-config.json chooses the formatters and may add commands. The project config
// (<state root>/config.json) may only switch formatters off, so a cloned project cannot start a command by itself. Adds a short
// note for the model only when the formatter changed the file. Formatter failures go to <state>/formatter.log.
//
// This module is not a hook of its own: post-tool-rules-injector.mjs, the one registered PostToolUse handler for these
// tools, calls formatterContextFor in-process, so a formatter that is switched off starts no process.

import { Buffer } from 'node:buffer';
import { mkdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { appendRegularFile } from './lib/regular-file.mjs';
import { formatAfterEdit, loadFormatterSetting } from './lib/formatter.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const CONTEXT_LIMIT_BYTES = 160;

function oneLine(text) {
  return Array.from(String(text), (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : char;
  }).join('');
}

function clipBytes(text, limit) {
  let out = '';
  for (const char of text) {
    if (Buffer.byteLength(out + char, 'utf8') > limit) break;
    out += char;
  }
  return out;
}

// The shortest form of the note keeps the advice whole: the path is shortened from its front (a leading ellipsis), and the formatter name
// is cut at 40 bytes. The advice is the reason for the note, so it is never cut.
const ADVICE = ' was formatted by ';
const TAIL = '. Read it before an edit that depends on its contents.';
const NAME_LIMIT_BYTES = 40;

// The last characters of a text that fit in limit bytes, with a leading ellipsis when the text is cut.
function tailBytes(text, limit) {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  const chars = Array.from(text);
  let out = '';
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    if (Buffer.byteLength(`\u2026${chars[i]}${out}`, 'utf8') > limit) break;
    out = chars[i] + out;
  }
  return `\u2026${out}`;
}

function contextFor(cwd, filePath, formatter) {
  const shown = oneLine(relative(cwd, resolve(cwd, filePath)) || filePath);
  const name = clipBytes(oneLine(formatter), NAME_LIMIT_BYTES);
  const room = CONTEXT_LIMIT_BYTES - Buffer.byteLength(`File ${ADVICE}${name}${TAIL}`, 'utf8');
  return `File ${tailBytes(shown, Math.max(room, 0))}${ADVICE}${name}${TAIL}`;
}

async function logErrors(cwd, filePath, errors) {
  try {
    const stateDir = join(await resolveOmcStateRoot(cwd), 'state');
    mkdirSync(stateDir, { recursive: true });
    const ts = new Date().toISOString();
    const lines = errors.map((error) => JSON.stringify({ ts, file: String(filePath).slice(0, 300), error }) + '\n');
    appendRegularFile(join(stateDir, 'formatter.log'), lines.join(''));
  } catch {
    // Logging never breaks the hook.
  }
}

/**
 * The model note for an edit whose formatter changed the file, or null when the formatter is off, the tool is not an
 * edit, or nothing changed. Formatter failures are logged to formatter.log; the caller treats a throw as no note.
 */
export async function formatterContextFor({ toolName, filePath, cwd }) {
  if (!EDIT_TOOLS.has(toolName) || typeof filePath !== 'string' || filePath === '') return null;

  // Without the switch no config file is read and no process starts.
  if (process.env.OMC_FORMATTER !== '1') return null;
  // The auto check hook formats the edit itself, before its lint (auto-check.mjs); two formatters on one file would race.
  const { autoCheckRunsFor } = await import('./lib/auto-check-config.mjs');
  if (autoCheckRunsFor(cwd, filePath)) return null;
  const config = await loadFormatterSetting(cwd);
  if (config === false) return null;

  const result = await formatAfterEdit({ filePath, cwd, config });
  if (result.errors.length > 0) await logErrors(cwd, filePath, result.errors);
  if (!result.changed) return null;
  return contextFor(cwd, filePath, result.formatter);
}
