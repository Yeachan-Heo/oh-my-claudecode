/**
 * `omc public-check`: private text in the content a repository publishes.
 *
 * Scans the tracked files (default), the added lines of the staged diff (--staged), the added lines of the diff
 * against a revision (--range), every file under a directory (--root) or one file (--file). The rules and the line scan
 * come from scripts/lib/public-boundary.mjs, the same rules the PreToolUse guard applies. A tracked file under
 * .omc/state/ is reported by its path. --accept-rules takes the current rules into the snapshot of every session
 * (the lock, OMC_PUBLIC_BOUNDARY_LOCK=1). Exit codes: 0 clean, 1 findings, 2 error.
 */

import { execFileSync } from 'child_process';
import { type Dirent, readdirSync, readFileSync } from 'fs';
import { join, relative, resolve, sep } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import {
  acceptPublicBoundaryRules,
  addedLinesByFile,
  loadPublicBoundaryRules,
  scanLines,
} from '../../../scripts/lib/public-boundary.mjs';

const TRACKED_STATE_PREFIX = '.omc/state/';
const BINARY_PROBE_BYTES = 8000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export interface PublicCheckOptions {
  cwd?: string;
  tracked?: boolean;
  staged?: boolean;
  range?: string;
  root?: string;
  file?: string;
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
  privatePaths: string[];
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

function settingsOrThrow(cwd: string): Settings {
  try {
    return loadPublicBoundaryRules({ configPath: join(getClaudeConfigDir(), '.omc-config.json'), cwd });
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

// The text of a file read from disk, or null when it is binary. A UTF-16 file with a byte order mark is decoded from it: its ASCII
// characters hold NUL bytes, so without the mark it would pass as binary and be reported clean.
function readText(file: string, path: string): string | null {
  let content: Buffer;
  try {
    content = readFileSync(path);
  } catch {
    throw new PublicCheckError(`cannot read ${file}`);
  }
  if (content[0] === 0xff && content[1] === 0xfe) return content.subarray(2).toString('utf16le');
  if (content[0] === 0xfe && content[1] === 0xff) {
    const bytes = Buffer.from(content.subarray(2, content.length - ((content.length - 2) % 2)));
    return bytes.swap16().toString('utf16le');
  }
  if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) return null;
  return content.toString('utf8');
}

function scanText(file: string, text: string, settings: Settings, findings: PublicCheckFinding[]): void {
  const lines = text.split('\n').map((line, index) => ({ number: index + 1, text: line }));
  addHits(file, lines, settings, findings);
}

// One file read from disk and scanned; a binary file is skipped.
function scanFile(file: string, path: string, settings: Settings, findings: PublicCheckFinding[]): void {
  const text = readText(file, path);
  if (text !== null) scanText(file, text, settings, findings);
}

function scanTracked(root: string, settings: Settings, findings: PublicCheckFinding[]): void {
  // Each entry is `<mode> <object> <stage>\t<path>`. A submodule (160000) is a directory and a symlink (120000) has no
  // content of its own: neither is read, though their names are still checked.
  const entries = git(root, ['ls-files', '-z', '-s']).split('\0').filter((entry) => entry !== '');
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    const mode = entry.slice(0, entry.indexOf(' '));
    const file = entry.slice(tab + 1);
    checkPath(file, findings);
    if (mode === '160000' || mode === '120000') continue;
    scanFile(file, join(root, file), settings, findings);
  }
}

// Every regular file under `dir`, named by its path from `base` with '/' separators. Symbolic links and .git are skipped.
function scanDirectory(base: string, dir: string, settings: Settings, findings: PublicCheckFinding[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    throw new PublicCheckError(`cannot read directory ${relative(base, dir) || '.'}`);
  }
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) scanDirectory(base, path, settings, findings);
    else if (entry.isFile()) scanFile(relative(base, path).split(sep).join('/'), path, settings, findings);
  }
}

function scanDiff(root: string, args: string[], settings: Settings, findings: PublicCheckFinding[]): void {
  const diff = git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', ...args]);
  for (const [file, lines] of addedLinesByFile(diff)) {
    checkPath(file, findings);
    addHits(file, lines, settings, findings);
  }
}

function collectFindings(options: PublicCheckOptions): PublicCheckFinding[] {
  const sources = [
    options.tracked === true,
    options.staged === true,
    options.range !== undefined,
    options.root !== undefined,
    options.file !== undefined,
  ].filter(Boolean);
  if (sources.length > 1) throw new PublicCheckError('choose one of --tracked, --staged, --range, --root or --file');
  if (options.range !== undefined && options.range.trim() === '') throw new PublicCheckError('--range needs a revision');
  const cwd = options.cwd ?? process.cwd();
  const settings = settingsOrThrow(cwd);
  const findings: PublicCheckFinding[] = [];
  if (options.file !== undefined) {
    const text = readText(options.file, resolve(cwd, options.file));
    // An explicit file that cannot be scanned is an error, never a clean result.
    if (text === null) throw new PublicCheckError(`${options.file} is a binary file, so it cannot be scanned`);
    scanText(options.file, text, settings, findings);
  } else if (options.root !== undefined) {
    const base = resolve(cwd, options.root);
    scanDirectory(base, base, settings, findings);
  } else {
    const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
    if (options.staged) scanDiff(root, ['--cached'], settings, findings);
    else if (options.range !== undefined) scanDiff(root, [options.range], settings, findings);
    else scanTracked(root, settings, findings);
  }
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

/**
 * `omc public-check --accept-rules`: takes the current rules into the snapshot of every session of the project, so the
 * sessions go on after a deliberate change of the rules. It runs only from a terminal (stdin and stdout are TTYs), with or without the
 * lock. A TTY test is not an identity check: under the lock the session is kept from it by the Bash hook, which refuses a command that
 * contains accept-rules (lib/public-boundary.mjs), not by this function. The rules must load first. Returns the exit code.
 */
export async function acceptPublicBoundaryRulesCommand(options: { cwd?: string } = {}): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('public-check: --accept-rules runs only from a terminal (stdin and stdout must be a TTY)');
    return 2;
  }
  try {
    const cwd = options.cwd ?? process.cwd();
    const configPath = join(getClaudeConfigDir(), '.omc-config.json');
    loadPublicBoundaryRules({ configPath, cwd });
    const written = await acceptPublicBoundaryRules({ directory: cwd, configPath });
    console.log(`public-check: rules accepted for ${written} session(s)`);
    return 0;
  } catch (error) {
    console.error(`public-check: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
