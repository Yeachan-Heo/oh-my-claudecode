/**
 * Builds the text that `omc webchat copy` puts on the clipboard: a header with the
 * answer format, the read-only files, the editable files, an optional list of the
 * tracked files and the instructions.
 *
 * Paths are checked by the advisor input builder (verifyPath). Every piece (each file,
 * the map, the instructions) is masked on its own by maskSecrets, the masking of
 * scripts/provider/lib/advisor-input.cjs, before the pieces are joined: a secret pattern
 * cannot then span two files. The advisor input builder is a plain CommonJS file in scripts/
 * and is loaded from the package root, the same way the ask command finds its scripts.
 */

import { readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { type AdvisorInputLib, loadAdvisorInput } from './advisor-input.js';
import { UNSAFE_PATH_CHARS, WebchatError } from './types.js';

const DEFAULT_MAP_BYTES = 8000;
/** The most bytes one character takes in UTF-8: the bytes read from the listed files are capped at the character cap times this. */
const MAX_BYTES_PER_CHAR = 4;

export const WEBCHAT_HEADER = [
  'You change the repository below. Answer only with file blocks, in one of these two forms. Leave a blank line before every path line.',
  'Whole file: a line with the path (relative to the repository root), then a fenced block with the complete new content of the file. A file that does not exist is created. Open the block with more backticks than any run of backticks in the content (four when the content has a three-backtick fence, and always four for a .md or .mdx file), so the content can hold its own fences.',
  'Edit: a line with the path, then one or more sections. A section is the line `<<<<<<< SEARCH`, the exact existing text, the line `=======`, the new text and the line `>>>>>>> REPLACE`. The existing text must occur exactly once in the file. The sections may stand in a fenced block or without one.',
  'Change only the files under EDITABLE FILES. The READ-ONLY files are context. Never write absolute paths, `..`, or paths under .git, .claude or .omc.',
].join('\n');

export interface WebchatPackOptions {
  /** Repository root (the git top level). Every listed path is checked against it. */
  root: string;
  /** Files the answer may change. */
  addFiles: string[];
  /** Files given as context only. */
  readFiles: string[];
  includeMap: boolean;
  instructions: string;
  env?: NodeJS.ProcessEnv;
}

/** The bytes the listed files may still add to the package. */
interface ByteBudget {
  left: number;
}

/** Reads a listed file after the path check, masked; a refused path is a WebchatError. The size is checked before the read. */
function readListedFile(lib: AdvisorInputLib, root: string, raw: string, env: NodeJS.ProcessEnv, budget: ByteBudget): string {
  const verdict = lib.verifyPath(raw, root, { env });
  if (verdict.refusal || verdict.real === undefined) {
    throw new WebchatError(`path ${raw} refused (${verdict.refusal ?? 'unknown reason'})`);
  }
  const stats = statSync(verdict.real);
  if (!stats.isFile()) throw new WebchatError(`${raw} is not a regular file`);
  if (stats.size > budget.left) {
    throw new WebchatError(`${raw} does not fit: the listed files exceed the input cap of ${lib.caps(env).input} characters; remove a file`);
  }
  budget.left -= stats.size;
  const content = readFileSync(verdict.real);
  if (content.includes(0)) throw new WebchatError(`${raw} is a binary file`);
  return lib.maskSecrets(content.toString('utf-8'));
}

function mapBytes(env: NodeJS.ProcessEnv): number {
  const value = Number(env.OMC_WEBCHAT_MAP_BYTES);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAP_BYTES;
}

/** The tracked files, one per line, cut before the line that would pass the byte limit. Names with control or direction characters are left out. */
function repositoryMap(root: string, limit: number): string {
  // -z: the names come NUL-separated and unquoted, so a name with a non-ASCII letter is listed as it is.
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
    .split('\0')
    .filter((name) => name.length > 0 && !UNSAFE_PATH_CHARS.test(name));
  const lines: string[] = [];
  let used = 0;
  for (const line of listed) {
    const size = Buffer.byteLength(`${line}\n`, 'utf-8');
    if (used + size > limit) {
      lines.push(`[map cut at ${limit} bytes]`);
      break;
    }
    lines.push(line);
    used += size;
  }
  return lines.join('\n');
}

function section(title: string, body: string): string {
  return `${title}\n${body.endsWith('\n') || body === '' ? body : `${body}\n`}`;
}

function fileSections(lib: AdvisorInputLib, root: string, files: string[], env: NodeJS.ProcessEnv, budget: ByteBudget): string {
  return files
    .map((raw) => `=== file ${raw} ===\n${readListedFile(lib, root, raw, env, budget)}`)
    .join('\n');
}

/** The package text. Throws a WebchatError for a refused path, a binary file or a package over the input cap. */
export function buildWebchatPack(options: WebchatPackOptions): string {
  const env = options.env ?? process.env;
  const lib = loadAdvisorInput();
  const cap = lib.caps(env).input;
  const budget: ByteBudget = { left: cap * MAX_BYTES_PER_CHAR };
  const parts = [WEBCHAT_HEADER, ''];
  if (options.readFiles.length > 0) {
    parts.push(section('READ-ONLY FILES (context, do not change):', fileSections(lib, options.root, options.readFiles, env, budget)));
  }
  if (options.addFiles.length > 0) {
    parts.push(section('EDITABLE FILES (you may change these):', fileSections(lib, options.root, options.addFiles, env, budget)));
  }
  if (options.includeMap) {
    parts.push(section('REPOSITORY FILES (git ls-files):', lib.maskSecrets(repositoryMap(options.root, mapBytes(env)))));
  }
  parts.push(section('INSTRUCTIONS:', lib.maskSecrets(options.instructions.trim() || '(none)')));
  const text = parts.join('\n');
  if (text.length > cap) {
    throw new WebchatError(`the package is ${text.length} characters, over the input cap of ${cap}; remove a file`);
  }
  return text;
}
