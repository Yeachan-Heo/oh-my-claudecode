#!/usr/bin/env node
/* global process, console */
// OMC Post-Tool-Formatter Hook (PostToolUse for Write, Edit and MultiEdit)
// Runs the configured formatters on the file the agent has just changed. Opt-in: OMC_FORMATTER=1, or a `formatter`
// key in .omc/config.json (or the user's .omc-config.json). Adds a short note for the model only when the formatter
// changed the file. Formatter failures go to <state>/formatter.log.

import { Buffer } from 'node:buffer';
import { mkdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { readStdin } from './lib/stdin.mjs';
import { appendRegularFile } from './lib/regular-file.mjs';
import { formatAfterEdit, formatterConfigFor, loadFormatterSetting } from './lib/formatter.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const CONTEXT_LIMIT_BYTES = 160;

function emit(output) {
  console.log(JSON.stringify(output));
}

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

async function main() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim());
  if (process.env.DISABLE_OMC === '1' || process.env.DISABLE_OMC === 'true' || skipHooks.includes('post-tool-use')) {
    emit({ continue: true });
    return;
  }
  // With the auto-check on, its own process runs the formatters before the linter, so this hook stays silent.
  if (process.env.OMC_AUTO_CHECK === '1') {
    emit({ continue: true });
    return;
  }

  let data;
  try {
    data = JSON.parse(await readStdin());
  } catch {
    emit({ continue: true });
    return;
  }
  const toolName = data?.tool_name || data?.toolName || '';
  const toolInput = data?.tool_input || data?.toolInput || {};
  const filePath = toolInput.file_path;
  if (!EDIT_TOOLS.has(toolName) || typeof filePath !== 'string' || filePath === '') {
    emit({ continue: true });
    return;
  }

  const cwd = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : process.cwd();
  const config = formatterConfigFor(loadFormatterSetting(cwd), process.env);
  if (config === false) {
    emit({ continue: true });
    return;
  }

  const result = formatAfterEdit({ filePath, cwd, config });
  if (result.errors.length > 0) await logErrors(cwd, filePath, result.errors);
  if (!result.changed) {
    emit({ continue: true });
    return;
  }
  emit({
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: contextFor(cwd, filePath, result.formatter),
    },
  });
}

main().catch(() => {
  emit({ continue: true });
});
