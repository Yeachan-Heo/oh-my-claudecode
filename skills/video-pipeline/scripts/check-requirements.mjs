#!/usr/bin/env node
/* global process, console */
// Checks the `requires:` block of a video brief before a team starts.
// Reports missing environment variable names and missing binary names.
// An env name must also be listed in OMC_TEAM_WORKER_ENV_PASSTHROUGH: a worker pane starts with a clean
// environment and gets only the names on that list, so a variable set in the director shell alone is missing for the worker.
// It never prints a variable value and never runs a binary.
//
// Block format (inside the brief, at column 0, indented entries below it):
//   requires:
//     env: [ELEVENLABS_API_KEY]
//     bin:
//       - ffmpeg
import { readFileSync } from 'node:fs';
import { BIN_NAME, ENV_NAME, missingBin, missingEnv } from './lib/requirement-names.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const REQUIRES_HEADER = /^requires:\s*(#.*)?$/;

function unquote(value) {
  return value.replace(/^(['"])(.*)\1$/, '$2');
}

function parseInlineList(value) {
  const inner = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  return inner.split(',').map((part) => unquote(part.trim())).filter((part) => part !== '');
}

function parseRequires(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => REQUIRES_HEADER.test(line));
  if (start === -1) throw new Error('no requires: block at column 0');
  const requires = { env: [], bin: [] };

  let key = null;
  for (let index = start + 1; index < lines.length; index++) {
    const raw = lines[index];
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(raw)) break;
    const line = trimmed;
    const field = /^(env|bin):\s*(.*)$/.exec(line);
    if (field) {
      key = field[1];
      requires[key].push(...parseInlineList(field[2]));
      continue;
    }
    const item = /^-\s+(.+)$/.exec(line);
    if (!item || key === null) {
      throw new Error(`requires block line ${index + 1}: expected "env:", "bin:" or a list item`);
    }
    requires[key].push(unquote(item[1].trim()));
  }

  requires.env.forEach((name, position) => {
    if (!ENV_NAME.test(name)) throw new Error(`requires block env entry ${position + 1} is not a variable name`);
  });
  requires.bin.forEach((name, position) => {
    if (!BIN_NAME.test(name)) throw new Error(`requires block bin entry ${position + 1} is not a binary name`);
  });
  return requires;
}

function passthroughNames() {
  return (process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '');
}

function main(argv) {
  const briefPath = argv[2];
  if (!briefPath) {
    console.error('usage: check-requirements.mjs <brief.md>');
    return 2;
  }

  let requires;
  try {
    requires = parseRequires(readFileSync(briefPath, 'utf8'));
  } catch (error) {
    console.error(error.message);
    return 2;
  }

  const passthrough = passthroughNames();
  const missing = [
    ...missingEnv(requires.env, process.env).map((name) => `missing env: ${name}`),
    ...requires.env
      .filter((name) => process.env[name] && !passthrough.includes(name))
      .map((name) => `missing passthrough: ${name}`),
    ...missingBin(requires.bin, process.env, process.platform).map((name) => `missing bin: ${name}`),
  ];
  if (missing.length > 0) {
    for (const line of missing) console.log(line);
    return 1;
  }
  console.log('requirements ok');
  return 0;
}

process.exitCode = main(process.argv);
