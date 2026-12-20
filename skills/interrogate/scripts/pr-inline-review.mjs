#!/usr/bin/env node

// Publishes interrogate findings as one inline pull request review. Trial by default: prints the payload and writes
// nothing. `--post` writes only with OMC_PR_INLINE_PUBLISH=1. Every text that would be sent passes the outbound gate
// (scripts/lib/public-boundary.mjs, the same rules as `omc public-check`) before its fingerprint marker is added.
// Inline placement and the Skip section follow claude-octopus adapters/factory/commands/octo-review.md (MIT).
//
// Exit codes: 0 done (trial, posted, or nothing new to post), 1 refused or failed (usage, gate, read, write),
// 2 publication disabled.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { getClaudeConfigDir } from '../../../scripts/lib/config-dir.mjs';
import { loadPublicBoundaryRules, scanLines } from '../../../scripts/lib/public-boundary.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

const LOCATION = /^(.+?):(\d+)(?:-(\d+))?$/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const MARKER = /<!-- omc-interrogate:([0-9a-f]{16}) -->/g;
const GLOB_TOKEN = /\*|\?|\[[^\]]+\]|[^*?[]+|\[/g;
const SEVERITIES = new Set(['blocker', 'major', 'minor']);
const GH_MAX_BUFFER = 64 * 1024 * 1024;
const USAGE = 'usage: pr-inline-review.mjs <findings.json> --pr N [--repo O/R] [--post]';

// `path:line` or `path:start-end`; anything else (or a reversed range) has no line.
export function parseLocation(location) {
  if (typeof location !== 'string') return null;
  const match = LOCATION.exec(location.trim());
  if (match === null) return null;
  const start = Number(match[2]);
  const end = match[3] === undefined ? undefined : Number(match[3]);
  if (start < 1 || (end !== undefined && end < start)) return null;
  return { path: match[1].replace(/^\.\//, ''), start, end: end === undefined || end === start ? undefined : end };
}

// Lines of the new side that a review comment can sit on: the added and the context lines of each hunk.
// Returns a Map from path to a Set of line numbers.
export function commentableLines(patch) {
  const lines = new Map();
  let path = null;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  const add = (line) => {
    if (path === null) return;
    if (!lines.has(path)) lines.set(path, new Set());
    lines.get(path).add(line);
  };
  for (const raw of patch.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = raw[0];
      if (mark === '+') {
        add(newLine);
        newLine += 1;
        newLeft -= 1;
      } else if (mark === '-') {
        oldLeft -= 1;
      } else if (mark !== '\\') {
        add(newLine);
        newLine += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4).split('\t')[0];
      path = target === '/dev/null' ? null : target.replace(/^b\//, '');
    } else if (raw.startsWith('@@')) {
      const match = HUNK.exec(raw);
      if (match !== null) {
        oldLeft = match[1] === undefined ? 1 : Number(match[1]);
        newLine = Number(match[2]);
        newLeft = match[3] === undefined ? 1 : Number(match[3]);
      }
    }
  }
  return lines;
}

// Glob patterns of the `## Skip` section of REVIEW.md: one per line, an optional `- ` bullet, optional quotes.
export function skipPatterns(text) {
  const patterns = [];
  let inSkip = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (/^##\s/.test(line)) {
      inSkip = /^##\s+Skip\s*$/.test(line);
      continue;
    }
    if (!inSkip || line === '' || line.startsWith('#')) continue;
    const unquoted = line.replace(/^[-*]\s+/, '').replace(/^(['"])(.*)\1$/, '$2');
    if (unquoted !== '') patterns.push(unquoted);
  }
  return patterns;
}

// One entry per glob token: null for `*`, otherwise a test of one character.
function globTokens(pattern) {
  return (pattern.match(GLOB_TOKEN) ?? []).flatMap((token) => {
    if (token === '*') return [null];
    if (token === '?') return [() => true];
    if (token.startsWith('[') && token.endsWith(']')) {
      const set = new RegExp(`^${token.replace(/\\/g, '\\\\')}$`);
      return [(char) => set.test(char)];
    }
    return token.split('').map((literal) => (char) => char === literal);
  });
}

// Greedy match with one retry point: a `*` that fails is re-tried one character further on. Each step moves forward,
// so a Skip pattern with many stars cannot make the run slow the way a backtracking regular expression can.
function matchTokens(tokens, path) {
  let token = 0;
  let index = 0;
  let starToken = -1;
  let starIndex = 0;
  while (index < path.length) {
    if (token < tokens.length && tokens[token] === null) {
      starToken = token;
      starIndex = index;
      token += 1;
    } else if (token < tokens.length && tokens[token](path[index])) {
      token += 1;
      index += 1;
    } else if (starToken !== -1) {
      token = starToken + 1;
      starIndex += 1;
      index = starIndex;
    } else {
      return false;
    }
  }
  while (token < tokens.length && tokens[token] === null) token += 1;
  return token === tokens.length;
}

// `*` crosses slashes, `?` is one character, `[abc]` is a class; a trailing `/` names a directory and its descendants.
export function globMatches(pattern, path) {
  const tokens = globTokens(pattern);
  if (pattern.endsWith('/')) tokens.push(null);
  return matchTokens(tokens, path);
}

// First 16 hex characters of sha256(path + normalized claim): stable across runs, too short for the long-string rule.
export function fingerprint(path, claim) {
  const normal = String(claim).trim().replace(/\s+/g, ' ').toLowerCase();
  return createHash('sha256').update(`${path}\n${normal}`).digest('hex').slice(0, 16);
}

// The outbound scanner: hits as { category, line, reason }. The matched text is never returned.
export function scanText(text, config) {
  return scanLines(
    text.split('\n').map((line, index) => ({ number: index + 1, text: line })),
    config,
  );
}

// The rules the gate applies: the publicBoundary section of the Claude config, as `omc public-check` reads it.
export function loadScanConfig({ cwd, env = process.env }) {
  return loadPublicBoundaryRules({ configPath: join(getClaudeConfigDir(), '.omc-config.json'), cwd, env });
}

function parseArgs(argv) {
  const result = { file: null, pr: null, repo: null, post: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--post') result.post = true;
    else if (arg === '--pr') result.pr = argv[(index += 1)] ?? '';
    else if (arg === '--repo') result.repo = argv[(index += 1)] ?? '';
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (result.file === null) result.file = arg;
    else throw new Error('one findings file is expected');
  }
  if (result.file === null) throw new Error(USAGE);
  if (!/^[1-9][0-9]*$/.test(result.pr ?? '')) throw new Error('--pr needs a pull request number');
  if (result.repo !== null && !/^[^/\s]+\/[^/\s]+$/.test(result.repo)) throw new Error('--repo needs O/R');
  return result;
}

function validateFinding(finding, index) {
  if (finding === null || typeof finding !== 'object') throw new Error(`finding ${index + 1} is not an object`);
  if (!SEVERITIES.has(finding.severity)) throw new Error(`finding ${index + 1}: severity must be blocker, major or minor`);
  if (typeof finding.claim !== 'string' || finding.claim.trim() === '') {
    throw new Error(`finding ${index + 1}: claim must be text`);
  }
  return finding;
}

function readFindings(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.findings)) {
    throw new Error('the findings file must hold {"verdict": "...", "findings": [...]}');
  }
  return {
    verdict: typeof parsed.verdict === 'string' ? parsed.verdict : 'not recorded',
    findings: parsed.findings.map(validateFinding),
  };
}

function reviewersText(finding) {
  const list = Array.isArray(finding.reviewers) ? finding.reviewers : finding.reviewers ? [finding.reviewers] : [];
  return list.length > 0 ? list.join(', ') : 'not recorded';
}

function inlineBody(finding) {
  const lines = [`**${finding.severity}: ${finding.claim}**`, ''];
  if (finding.command) lines.push(`- Reproduction: \`${finding.command}\``);
  if (finding.expectedOutput) lines.push(`- Expected: ${finding.expectedOutput}`);
  if (finding.actualOutput) lines.push(`- Actual: ${finding.actualOutput}`);
  if (finding.intendedBehavior) lines.push(`- Intended: ${finding.intendedBehavior}`);
  lines.push(`- Reviewers: ${reviewersText(finding)}`);
  return lines.join('\n');
}

function summaryItem(finding, reason, where) {
  const place = where ? `${where}, ${reason}` : reason;
  return `- [${finding.severity}] ${finding.claim} (${place}; reviewers: ${reviewersText(finding)})`;
}

// Refuses the text when the scanner reports a hit or fails; the text itself never reaches an error message.
function gate(text, scan, config) {
  let hits;
  try {
    hits = scan(text, config);
  } catch {
    throw new Error('outbound gate failed; nothing was sent');
  }
  if (hits.length > 0) {
    const categories = [...new Set(hits.map((hit) => hit.category))].join(', ');
    throw new Error(`outbound gate refused the text (${categories}); nothing was sent`);
  }
}

function parseLines(text) {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function markersIn(rows) {
  const keys = new Set();
  for (const row of rows) {
    for (const match of String(row.body ?? '').matchAll(MARKER)) keys.add(match[1]);
  }
  return keys;
}

function inDiff(lines, location) {
  const numbers = lines.get(location.path);
  if (numbers === undefined) return false;
  const last = location.end ?? location.start;
  for (let line = location.start; line <= last; line += 1) {
    if (!numbers.has(line)) return false;
  }
  return true;
}

function defaultGh(cwd) {
  return (args) =>
    execFileSync('gh', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: GH_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
}

/**
 * Builds the review for the findings of one interrogate run and, with --post and OMC_PR_INLINE_PUBLISH=1, writes it.
 *
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, gh?: (args: string[]) => string,
 *   scanText?: (text: string, config: unknown) => { category: string }[], loadConfig?: () => unknown,
 *   out?: (text: string) => void, err?: (text: string) => void }} [options]
 * @returns {Promise<number>} exit code
 */
export async function runInlineReview(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const out = options.out ?? ((text) => process.stdout.write(text));
  const err = options.err ?? ((text) => process.stderr.write(text));
  const gh = options.gh ?? defaultGh(cwd);
  const scan = options.scanText ?? scanText;

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    err(`pr-inline-review: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (args.post && env.OMC_PR_INLINE_PUBLISH !== '1') {
    err('pr-inline-review: publication disabled; set OMC_PR_INLINE_PUBLISH=1 to post\n');
    return 2;
  }

  try {
    const { verdict, findings } = readFindings(resolve(cwd, args.file));
    let config;
    try {
      config = options.loadConfig ? options.loadConfig() : loadScanConfig({ cwd, env });
    } catch (error) {
      throw new Error(`outbound gate rules unavailable (${error instanceof Error ? error.message : String(error)}); nothing was sent`);
    }
    const repoArgs = args.repo === null ? [] : ['-R', args.repo];
    const repoPath = args.repo === null ? 'repos/{owner}/{repo}' : `repos/${args.repo}`;
    const head = JSON.parse(gh(['pr', 'view', args.pr, ...repoArgs, '--json', 'headRefOid']));
    const lines = commentableLines(gh(['pr', 'diff', args.pr, ...repoArgs]));
    const patterns = skipPatterns(existsSync(join(cwd, 'REVIEW.md')) ? readFileSync(join(cwd, 'REVIEW.md'), 'utf8') : '');
    const known = markersIn([
      ...parseLines(gh(['api', `${repoPath}/pulls/${args.pr}/comments`, '--paginate', '--jq', '.[] | tojson'])),
      ...parseLines(gh(['api', `${repoPath}/pulls/${args.pr}/reviews`, '--paginate', '--jq', '.[] | tojson'])),
    ]);

    // An absolute location under the working tree is matched and published as repo-relative; the local root never leaves.
    const root = resolve(cwd).replace(/\/?$/, '/');
    const shown = (text) => String(text ?? '').split(root).join('');
    const seen = new Set();
    const inline = [];
    const summary = [];
    let omitted = 0;
    let duplicates = 0;
    let persistent = 0;
    for (const finding of findings) {
      const parsed = parseLocation(finding.location);
      const location =
        parsed !== null && parsed.path.startsWith(root) ? { ...parsed, path: parsed.path.slice(root.length) } : parsed;
      if (location !== null && patterns.some((pattern) => globMatches(pattern, location.path))) {
        omitted += 1;
        continue;
      }
      const key = fingerprint(location?.path ?? String(finding.location ?? ''), finding.claim);
      if (seen.has(key)) {
        duplicates += 1;
        continue;
      }
      seen.add(key);
      if (known.has(key)) {
        persistent += 1;
        continue;
      }
      if (location !== null && inDiff(lines, location)) {
        inline.push({ key, finding, location });
      } else {
        summary.push({ key, finding, reason: location === null ? 'no line' : 'outside the diff' });
      }
    }

    if (findings.length > 0 && omitted === findings.length) {
      err('pr-inline-review: warning: REVIEW.md skips every finding; check that it is the base branch version\n');
    }
    const comments = inline.map(({ key, finding, location }) => {
      const body = inlineBody(finding);
      gate(body, scan, config);
      const comment = {
        path: location.path,
        line: location.end ?? location.start,
        side: 'RIGHT',
        body: `${body}\n\n<!-- omc-interrogate:${key} -->`,
      };
      if (location.end !== undefined) {
        comment.start_line = location.start;
        comment.start_side = 'RIGHT';
      }
      return comment;
    });
    const summaryItems = summary.map(({ key, finding, reason }) => {
      const item = summaryItem(finding, reason, shown(finding.location));
      gate(item, scan, config);
      return `${item} <!-- omc-interrogate:${key} -->`;
    });
    const header = `Interrogate verdict: ${verdict}`;
    gate(header, scan, config);

    const fresh = comments.length + summaryItems.length;
    const payload =
      fresh === 0
        ? null
        : {
            event: 'COMMENT',
            commit_id: head.headRefOid,
            body: [header, ...(summaryItems.length > 0 ? ['', 'Findings without an inline comment:', ...summaryItems] : [])].join('\n'),
            comments,
          };
    if (!args.post) {
      out(`${JSON.stringify({ mode: 'trial', new: fresh, persistent, omitted, duplicates, payload }, null, 2)}\n`);
      return 0;
    }
    if (fresh === 0) {
      out(`${JSON.stringify({ mode: 'post', new: 0, persistent, omitted, duplicates, posted: false }, null, 2)}\n`);
      return 0;
    }
    const dir = mkdtempSync(join(tmpdir(), 'omc-interrogate-'));
    try {
      const file = join(dir, 'review.json');
      writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
      try {
        gh(['api', `${repoPath}/pulls/${args.pr}/reviews`, '--method', 'POST', '--input', file]);
      } catch {
        err('pr-inline-review: write state unknown; check the PR comments before retrying. Nothing was retried.\n');
        return 1;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    out(`${JSON.stringify({ mode: 'post', new: fresh, persistent, omitted, duplicates, posted: true }, null, 2)}\n`);
    return 0;
  } catch (error) {
    err(`pr-inline-review: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function main() {
  hardenWindowsExeSearch();
  process.exitCode = await runInlineReview(process.argv.slice(2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
