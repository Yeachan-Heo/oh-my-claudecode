/**
 * Builds the text that `omc webchat copy` puts on the clipboard: a header with the
 * answer format, the read-only files, the editable files, an optional list of the
 * tracked files and the instructions.
 *
 * Paths are checked by the advisor input builder (verifyPath) and the text is masked
 * by its redactPatterns; both live in a plain CommonJS file in scripts/ and are loaded
 * from the package root, the same way the ask command finds its scripts.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { WebchatError } from './types.js';

const ADVISOR_INPUT_SCRIPT = join('scripts', 'provider', 'lib', 'advisor-input.cjs');
const DEFAULT_MAP_BYTES = 8000;

interface AdvisorInputLib {
  verifyPath(raw: string, base: string, options: { env: NodeJS.ProcessEnv }): { real?: string; refusal?: string };
  redactPatterns(text: string): string;
  caps(env: NodeJS.ProcessEnv): { input: number };
}

export const WEBCHAT_HEADER = [
  'You change the repository below. Answer only with file blocks, in one of these two forms.',
  'Whole file: a line with the path (relative to the repository root), then a fenced block with the complete new content of the file. A file that does not exist is created.',
  'Edit: a line with the path, then one or more sections. A section is the line `<<<<<<< SEARCH`, the exact existing text, the line `=======`, the new text and the line `>>>>>>> REPLACE`. The existing text must occur exactly once in the file. The sections may stand in a fenced block or without one.',
  'Change only the files under EDITABLE FILES. The READ-ONLY files are context. Never write absolute paths, `..`, or paths under .git, .claude or .omc.',
].join('\n');

let advisorInput: AdvisorInputLib | null = null;

function packageRoot(): string {
  // The CommonJS bundle (bridge/cli.cjs) has __dirname; source and dist use import.meta.url.
  const here = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
  for (const up of [join(here, '..'), join(here, '..', '..'), join(here, '..', '..', '..')]) {
    if (existsSync(join(up, ADVISOR_INPUT_SCRIPT))) return up;
  }
  throw new WebchatError(`${ADVISOR_INPUT_SCRIPT} is missing from the package`);
}

function loadAdvisorInput(): AdvisorInputLib {
  if (advisorInput === null) {
    const script = join(packageRoot(), ADVISOR_INPUT_SCRIPT);
    advisorInput = createRequire(script)(script) as AdvisorInputLib;
  }
  return advisorInput;
}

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

/** Reads a listed file after the path check; a refused path is a WebchatError. */
function readListedFile(lib: AdvisorInputLib, root: string, raw: string, env: NodeJS.ProcessEnv): string {
  const verdict = lib.verifyPath(raw, root, { env });
  if (verdict.refusal || verdict.real === undefined) {
    throw new WebchatError(`path ${raw} refused (${verdict.refusal ?? 'unknown reason'})`);
  }
  const content = readFileSync(verdict.real);
  if (content.includes(0)) throw new WebchatError(`${raw} is a binary file`);
  return content.toString('utf-8');
}

function mapBytes(env: NodeJS.ProcessEnv): number {
  const value = Number(env.OMC_WEBCHAT_MAP_BYTES);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAP_BYTES;
}

/** The tracked files, one per line, cut before the line that would pass the byte limit. */
function repositoryMap(root: string, limit: number): string {
  const listed = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .filter((line) => line.length > 0);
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

function fileSections(lib: AdvisorInputLib, root: string, files: string[], env: NodeJS.ProcessEnv): string {
  return files
    .map((raw) => `=== file ${raw} ===\n${readListedFile(lib, root, raw, env)}`)
    .join('\n');
}

/** The package text. Throws a WebchatError for a refused path, a binary file or a package over the input cap. */
export function buildWebchatPack(options: WebchatPackOptions): string {
  const env = options.env ?? process.env;
  const lib = loadAdvisorInput();
  const parts = [WEBCHAT_HEADER, ''];
  if (options.readFiles.length > 0) {
    parts.push(section('READ-ONLY FILES (context, do not change):', fileSections(lib, options.root, options.readFiles, env)));
  }
  if (options.addFiles.length > 0) {
    parts.push(section('EDITABLE FILES (you may change these):', fileSections(lib, options.root, options.addFiles, env)));
  }
  if (options.includeMap) {
    parts.push(section('REPOSITORY FILES (git ls-files):', repositoryMap(options.root, mapBytes(env))));
  }
  parts.push(section('INSTRUCTIONS:', options.instructions.trim() || '(none)'));
  const text = lib.redactPatterns(parts.join('\n'));
  const cap = lib.caps(env).input;
  if (text.length > cap) {
    throw new WebchatError(`the package is ${text.length} characters, over the input cap of ${cap}; remove a file`);
  }
  return text;
}
