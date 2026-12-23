/**
 * `omc public-check`: private text in the content a repository publishes.
 *
 * Scans the tracked files (default), the added lines of the staged diff (--staged) or the added lines of the diff
 * against a revision (--range). The rules and the line scan come from scripts/lib/public-boundary.mjs. A tracked file
 * under .omc/state/ is reported by its path. Exit codes: 0 clean, 1 findings, 2 error.
 */

import { execFileSync } from 'child_process';
import { lstatSync, readFileSync, readlinkSync } from 'fs';
import { join } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { addedLinesByFile, readPublicBoundarySettings, scanLines } from '../../../scripts/lib/public-boundary.mjs';

const TRACKED_STATE_PREFIX = '.omc/state/';
const BINARY_PROBE_BYTES = 8000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export interface PublicCheckOptions {
  cwd?: string;
  tracked?: boolean;
  staged?: boolean;
  range?: string;
  json?: boolean;
}

export interface PublicCheckFinding {
  file: string;
  line: number;
  category: string;
  reason: string;
}

interface Settings {
  orgMarkers: string[];
  allowPrivateDocUrls: string[];
  publicRemotes: string[];
}

interface NumberedLine {
  number: number;
  text: string;
}

class PublicCheckError extends Error {}

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=off', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    throw new PublicCheckError(`git ${args[0]} failed (is this a git repository?)`);
  }
}

function settingsOrThrow(): Settings {
  try {
    return readPublicBoundarySettings(join(getClaudeConfigDir(), '.omc-config.json'));
  } catch (error) {
    throw new PublicCheckError(error instanceof Error ? error.message : String(error));
  }
}

function checkPath(file: string, findings: PublicCheckFinding[]): void {
  if (file.startsWith(TRACKED_STATE_PREFIX)) {
    findings.push({ file, line: 1, category: 'tracked_state', reason: 'tracked OMC state file' });
  }
}

function addHits(file: string, lines: NumberedLine[], settings: Settings, findings: PublicCheckFinding[]): void {
  for (const hit of scanLines(lines, settings)) {
    findings.push({ file, line: hit.line, category: hit.category, reason: hit.reason });
  }
}

// Paths of the sparse checkout that the index holds but the working tree does not: the tag `S` of `git ls-files -t`.
function skipWorktreePaths(root: string): Set<string> {
  const tagged = git(root, ['ls-files', '-z', '-t']).split('\0');
  return new Set(tagged.filter((entry) => entry.startsWith('S ')).map((entry) => entry.slice(2)));
}

// The blobs of the given objects, in order, from one `git cat-file --batch` run. Each answer is `<object> <type> <size>`
// and the content, then a newline.
function indexBlobs(root: string, objects: string[]): Buffer[] {
  if (objects.length === 0) return [];
  let output: Buffer;
  try {
    output = execFileSync('git', ['cat-file', '--batch'], {
      cwd: root,
      input: `${objects.join('\n')}\n`,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    throw new PublicCheckError('git cat-file failed');
  }
  const blobs: Buffer[] = [];
  let start = 0;
  for (const object of objects) {
    const eol = output.indexOf(0x0a, start);
    const [name, type, size] = output.subarray(start, eol).toString('utf8').split(' ');
    if (name !== object || type !== 'blob') throw new PublicCheckError(`cannot read indexed object ${object}`);
    const from = eol + 1;
    blobs.push(output.subarray(from, from + Number(size)));
    start = from + Number(size) + 1;
  }
  return blobs;
}

// The content a tracked working-tree entry publishes. A symlink (120000) is its target, the text its blob holds. Without
// core.symlinks the entry is a plain file holding that text, so only a symlink on disk is read as a link.
function workingContent(root: string, file: string, mode: string): Buffer {
  const path = join(root, file);
  try {
    return mode === '120000' && lstatSync(path).isSymbolicLink() ? Buffer.from(readlinkSync(path)) : readFileSync(path);
  } catch {
    throw new PublicCheckError(`cannot read ${file}`);
  }
}

function scanContent(file: string, content: Buffer, settings: Settings, findings: PublicCheckFinding[]): void {
  if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) return;
  const lines = content.toString('utf8').split('\n').map((text, index) => ({ number: index + 1, text }));
  addHits(file, lines, settings, findings);
}

function scanTracked(root: string, settings: Settings, findings: PublicCheckFinding[]): void {
  // Each entry is `<mode> <object> <stage>\t<path>`. A submodule (160000) is a directory, so it is not read, though its
  // name is checked. An entry the sparse checkout keeps off disk is read from its blob in the index.
  const entries = git(root, ['ls-files', '-z', '-s']).split('\0').filter((entry) => entry !== '');
  const skipped = skipWorktreePaths(root);
  const indexed: { file: string; object: string }[] = [];
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    const [mode, object] = entry.slice(0, tab).split(' ');
    const file = entry.slice(tab + 1);
    checkPath(file, findings);
    if (mode === '160000') continue;
    if (skipped.has(file)) {
      indexed.push({ file, object });
      continue;
    }
    scanContent(file, workingContent(root, file, mode), settings, findings);
  }
  const blobs = indexBlobs(root, indexed.map((entry) => entry.object));
  indexed.forEach((entry, index) => scanContent(entry.file, blobs[index], settings, findings));
}

function scanDiff(root: string, args: string[], settings: Settings, findings: PublicCheckFinding[]): void {
  // The paths come from the name list, so a file with no added line (empty, binary, a pure rename) is checked too.
  const names = git(root, ['diff', '--name-only', '-z', '--diff-filter=d', ...args]).split('\0');
  for (const file of names) if (file !== '') checkPath(file, findings);
  // The prefixes are fixed here, so diff.mnemonicPrefix and diff.noprefix in the user's config do not change the paths.
  const diff = git(root, [
    'diff',
    '--unified=0',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    ...args,
  ]);
  for (const [file, lines] of addedLinesByFile(diff)) addHits(file, lines, settings, findings);
}

function collectFindings(options: PublicCheckOptions): PublicCheckFinding[] {
  const sources = [options.tracked === true, options.staged === true, options.range !== undefined].filter(Boolean);
  if (sources.length > 1) throw new PublicCheckError('choose one of --tracked, --staged or --range');
  if (options.range !== undefined && options.range.trim() === '') throw new PublicCheckError('--range needs a revision');
  // A range that starts with a dash is a git option (--output=<file>, --ext-diff), not a revision: git would run it.
  if (options.range !== undefined && options.range.trim().startsWith('-')) throw new PublicCheckError('--range needs a revision, not an option');
  const cwd = options.cwd ?? process.cwd();
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const settings = settingsOrThrow();
  const findings: PublicCheckFinding[] = [];
  if (options.staged) scanDiff(root, ['--cached'], settings, findings);
  else if (options.range !== undefined) scanDiff(root, [options.range], settings, findings);
  else scanTracked(root, settings, findings);
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.category.localeCompare(b.category));
  return findings.filter(
    (finding, index) =>
      index === 0 ||
      finding.file !== findings[index - 1].file ||
      finding.line !== findings[index - 1].line ||
      finding.category !== findings[index - 1].category,
  );
}

/** Runs the check and prints the result. Returns the exit code: 0 clean, 1 findings, 2 error. */
export function publicCheckCommand(options: PublicCheckOptions): number {
  try {
    const findings = collectFindings(options);
    if (options.json) {
      console.log(JSON.stringify({ ok: findings.length === 0, findings }, null, 2));
    } else if (findings.length === 0) {
      console.log('public-check: no private text found');
    } else {
      for (const finding of findings) console.log(`${finding.file}:${finding.line} ${finding.category}`);
    }
    return findings.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`public-check: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
