/**
 * `omc public-check`: private text in the content a repository publishes.
 *
 * Scans the tracked files (default), the added lines of the staged diff (--staged) or the added lines of the diff
 * against a revision (--range). The rules come from scripts/lib/public-safe-text.mjs. A tracked file under
 * .omc/state/ is reported by its path. Exit codes: 0 clean, 1 findings, 2 error.
 */

import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { classifyPrivateText, PUBLIC_BOUNDARY_CATEGORIES } from '../../../scripts/lib/public-safe-text.mjs';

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

interface BoundaryConfig {
  orgMarkers: string[];
  allowPrivateDocUrls: string[];
}

interface AddedLine {
  number: number;
  text: string;
}

class PublicCheckError extends Error {}

function readStringList(section: Record<string, unknown>, key: string): string[] {
  const value = section[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new PublicCheckError(`publicBoundary.${key} must be a list of strings`);
  }
  return value as string[];
}

// The organization markers and the allowed documentation URLs come from the user configuration (`publicBoundary`).
function readBoundaryConfig(): BoundaryConfig {
  const path = join(getClaudeConfigDir(), '.omc-config.json');
  if (!existsSync(path)) return { orgMarkers: [], allowPrivateDocUrls: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new PublicCheckError(`cannot parse ${path}`);
  }
  const section = (parsed as { publicBoundary?: unknown } | null)?.publicBoundary;
  if (section === undefined) return { orgMarkers: [], allowPrivateDocUrls: [] };
  if (section === null || typeof section !== 'object' || Array.isArray(section)) {
    throw new PublicCheckError('publicBoundary must be an object');
  }
  const record = section as Record<string, unknown>;
  return {
    orgMarkers: readStringList(record, 'orgMarkers'),
    allowPrivateDocUrls: readStringList(record, 'allowPrivateDocUrls'),
  };
}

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

// The added lines of a unified diff with zero context, grouped by the new path of each file.
function parseAddedLines(diff: string): Map<string, AddedLine[]> {
  const files = new Map<string, AddedLine[]>();
  let file: string | null = null;
  let newLine = 0;
  // A `+++` line is a file header only before the first hunk of a file; inside a hunk it is an added line.
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      file = null;
    } else if (!inHunk && line.startsWith('+++ ')) {
      const target = line.slice(4);
      file = target === '/dev/null' ? null : target.replace(/^b\//, '');
      if (file !== null && !files.has(file)) files.set(file, []);
    } else if (line.startsWith('@@ ')) {
      inHunk = true;
      const match = /\+(\d+)(?:,\d+)? @@/.exec(line);
      newLine = match ? Number(match[1]) : 0;
    } else if (inHunk && line.startsWith('+') && file !== null) {
      files.get(file)?.push({ number: newLine, text: line.slice(1) });
      newLine += 1;
    }
  }
  return files;
}

// Classifies the text of one file as a whole (multi-line rules apply) and maps each hit back to its line.
function scanFile(file: string, lines: AddedLine[], config: BoundaryConfig, findings: PublicCheckFinding[]): void {
  const text = lines.map((line) => line.text).join('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.text.length + 1;
  }
  const hits = classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES, {
    orgMarkers: config.orgMarkers,
    allowedUrls: config.allowPrivateDocUrls,
  });
  for (const hit of hits) {
    let k = starts.length - 1;
    while (k > 0 && starts[k] > hit.index) k -= 1;
    findings.push({ file, line: lines[k].number, category: hit.category, reason: hit.reason });
  }
}

function checkPath(file: string, findings: PublicCheckFinding[]): void {
  if (file.startsWith(TRACKED_STATE_PREFIX)) {
    findings.push({ file, line: 1, category: 'tracked_state', reason: 'tracked OMC state file' });
  }
}

function scanTracked(root: string, config: BoundaryConfig, findings: PublicCheckFinding[]): void {
  const files = git(root, ['ls-files', '-z']).split('\0').filter((file) => file !== '');
  for (const file of files) {
    checkPath(file, findings);
    let content: Buffer;
    try {
      content = readFileSync(join(root, file));
    } catch {
      throw new PublicCheckError(`cannot read ${file}`);
    }
    if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) continue;
    const lines = content.toString('utf8').split('\n').map((text, index) => ({ number: index + 1, text }));
    scanFile(file, lines, config, findings);
  }
}

function scanDiff(root: string, args: string[], config: BoundaryConfig, findings: PublicCheckFinding[]): void {
  for (const [file, lines] of parseAddedLines(git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', ...args]))) {
    checkPath(file, findings);
    scanFile(file, lines, config, findings);
  }
}

function collectFindings(options: PublicCheckOptions): PublicCheckFinding[] {
  const sources = [options.tracked === true, options.staged === true, options.range !== undefined].filter(Boolean);
  if (sources.length > 1) throw new PublicCheckError('choose one of --tracked, --staged or --range');
  if (options.range !== undefined && options.range.trim() === '') throw new PublicCheckError('--range needs a revision');
  const cwd = options.cwd ?? process.cwd();
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const config = readBoundaryConfig();
  const findings: PublicCheckFinding[] = [];
  if (options.staged) scanDiff(root, ['--cached'], config, findings);
  else if (options.range !== undefined) scanDiff(root, [options.range], config, findings);
  else scanTracked(root, config, findings);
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
