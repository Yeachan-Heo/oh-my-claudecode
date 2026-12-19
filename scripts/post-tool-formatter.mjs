/* global process */
// OMC Post-Tool-Formatter (PostToolUse for Write, Edit and MultiEdit)
// Runs the configured formatters on the file the agent has just changed. Opt-in: OMC_FORMATTER=1 is the only switch. A
// `formatter` key in the project config (<state root>/config.json) or in the user's .omc-config.json chooses the formatters;
// it never switches them on, so a cloned project cannot start a command by itself. Adds a short note for the model only when
// the formatter changed the file. Formatter failures go to <state>/formatter.log.
//
// This module is not a hook of its own: post-tool-rules-injector.mjs, the one registered PostToolUse handler for these
// tools, calls formatterContextFor in-process, so a formatter that is switched off starts no process.

import { Buffer } from 'node:buffer';
import { mkdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { appendRegularFile } from './lib/regular-file.mjs';
import { formatAfterEdit, formatterConfigFor, loadFormatterSetting } from './lib/formatter.mjs';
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

function contextFor(cwd, filePath, formatter) {
  const shown = oneLine(relative(cwd, resolve(cwd, filePath)) || filePath);
  return clipBytes(
    `File ${shown} was formatted by ${oneLine(formatter)}. Read it before an edit that depends on its contents.`,
    CONTEXT_LIMIT_BYTES,
  );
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
  // With the auto-check on, its own process runs the formatters before the linter, so this stays silent.
  if (process.env.OMC_AUTO_CHECK === '1') return null;
  if (!EDIT_TOOLS.has(toolName) || typeof filePath !== 'string' || filePath === '') return null;

  // Without the switch no config file is read and no process starts.
  if (process.env.OMC_FORMATTER !== '1') return null;
  const config = formatterConfigFor(await loadFormatterSetting(cwd));
  if (config === false) return null;

  const result = formatAfterEdit({ filePath, cwd, config });
  if (result.errors.length > 0) await logErrors(cwd, filePath, result.errors);
  if (!result.changed) return null;
  return contextFor(cwd, filePath, result.formatter);
}
