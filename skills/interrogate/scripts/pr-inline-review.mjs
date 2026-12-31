#!/usr/bin/env node

// Publishes interrogate findings as one inline pull request review. Trial by default: prints the payload and writes
// nothing. `--post` writes only with OMC_PR_INLINE_PUBLISH=1 and the payloadSha256 that the trial printed (`--approved`).
// The findings name the commit they were reviewed at (`reviewedSha`), which must be the PR head.
// Every text that would be sent passes the outbound gate (scripts/lib/public-boundary.mjs, the same rules as
// `omc public-check`) before its fingerprint marker is added.
// Inline placement and the Skip section follow claude-octopus adapters/factory/commands/octo-review.md (MIT).
//
// Exit codes: 0 done (trial, posted, or nothing new to post), 1 refused or failed (usage, gate, read, write),
// 2 publication disabled.

import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
const USAGE = 'usage: pr-inline-review.mjs <findings.json> --pr N [--repo O/R] [--post --approved SHA256]';

// `path:line` or `path:start-end`; anything else (or a reversed range) has no line.
export function parseLocation(location) {
  if (typeof location !== 'string') return null;
  const match = LOCATION.exec(location.trim());
  if (match === null) return null;
  const start = Number(match[2]);
  const end = match[3] === undefined ? undefined : Number(match[3]);
  if (start < 1 || (end !== undefined && end < start)) return null;
  return { path: match[1].replace(/\\/g, '/').replace(/^\.\//, ''), start, end: end === undefined || end === start ? undefined : end };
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
  const result = { file: null, pr: null, repo: null, post: false, approved: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--post') result.post = true;
    else if (arg === '--pr') result.pr = argv[(index += 1)] ?? '';
    else if (arg === '--repo') result.repo = argv[(index += 1)] ?? '';
    else if (arg === '--approved') result.approved = argv[(index += 1)] ?? '';
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (result.file === null) result.file = arg;
    else throw new Error('one findings file is expected');
  }
  if (result.file === null) throw new Error(USAGE);
  if (!/^[1-9][0-9]*$/.test(result.pr ?? '')) throw new Error('--pr needs a pull request number');
  if (result.repo !== null && !/^[^/\s]+\/[^/\s]+$/.test(result.repo)) throw new Error('--repo needs O/R');
  if (result.approved !== null && !/^[0-9a-f]{64}$/.test(result.approved)) {
    throw new Error('--approved needs the payloadSha256 that the trial printed');
  }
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
    reviewedSha: typeof parsed.reviewedSha === 'string' ? parsed.reviewedSha.trim() || null : null,
    findings: parsed.findings.map(validateFinding),
  };
}

function reviewersText(finding) {
  const list = Array.isArray(finding.reviewers) ? finding.reviewers : finding.reviewers ? [finding.reviewers] : [];
  return list.length > 0 ? list.join(', ') : 'not recorded';
}

// The fields of an inline comment as the gate sees them. The working-tree prefix is cut from the command and the outputs.
function inlineFields(finding, clean) {
  const fields = [['claim', finding.claim]];
  if (finding.command) fields.push(['command', clean(finding.command)]);
  if (finding.expectedOutput) fields.push(['expectedOutput', clean(finding.expectedOutput)]);
  if (finding.actualOutput) fields.push(['actualOutput', clean(finding.actualOutput)]);
  if (finding.intendedBehavior) fields.push(['intendedBehavior', finding.intendedBehavior]);
  fields.push(['reviewers', reviewersText(finding)]);
  return fields;
}

function inlineBody(finding, fields) {
  const value = Object.fromEntries(fields);
  const lines = [`**${finding.severity}: ${finding.claim}**`, ''];
  if (value.command) lines.push(`- Reproduction: \`${value.command}\``);
  if (value.expectedOutput) lines.push(`- Expected: ${value.expectedOutput}`);
  if (value.actualOutput) lines.push(`- Actual: ${value.actualOutput}`);
  if (value.intendedBehavior) lines.push(`- Intended: ${value.intendedBehavior}`);
  lines.push(`- Reviewers: ${value.reviewers}`);
  return lines.join('\n');
}

function summaryItem(finding, reason, where) {
  const place = where ? `${where}, ${reason}` : reason;
  return `- [${finding.severity}] ${finding.claim} (${place}; reviewers: ${reviewersText(finding)})`;
}

// Refuses the text when the scanner reports a hit or fails. The error names the place and the field that holds the hit,
// never the text: `fields` are the parts the text is built from, as [name, value] pairs.
function gate(text, scan, config, place) {
  let hits;
  try {
    hits = scan(text, config);
  } catch {
    throw new Error(`outbound gate failed for ${place.label}; nothing was sent`);
  }
  if (hits.length > 0) {
    const categories = [...new Set(hits.map((hit) => hit.category))].join(', ');
    const field = place.fields.find(([, value]) => fieldHits(scan, value, config))?.[0] ?? 'fixed text';
    throw new Error(`outbound gate refused ${place.label}, field ${field} (${categories}); nothing was sent`);
  }
}

function fieldHits(scan, value, config) {
  try {
    return scan(String(value), config).length > 0;
  } catch {
    return true;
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

function defaultRunner(program, cwd) {
  return (args) =>
    execFileSync(program, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: GH_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
}

// The working tree as a `/` path with a trailing `/`: the prefix that repo-relative paths are cut from.
function rootPrefix(cwd) {
  return resolve(cwd).split('\\').join('/').replace(/\/?$/, '/');
}

// A location under the working tree becomes repo-relative; any other path is kept. Drive letters compare as the platform does.
function relativeToRoot(cwd, path) {
  const root = rootPrefix(cwd);
  const head = path.slice(0, root.length);
  const same = process.platform === 'win32' ? head.toLowerCase() === root.toLowerCase() : head === root;
  return same ? path.slice(root.length) : path;
}

// Free text (a command, an output) loses the working-tree prefix, which may be written with either separator.
// A one-word root such as /app is a common name, so it is cut only where a whole path starts (src/app/ stays) or right after
// a short flag (-I/app/include). A longer root is cut wherever it occurs, so a flag (-I/home/..), a colour code (ESC[31m/home/..)
// or a drive after a flag (-IC:\Users\..) cannot keep the local root in published text.
// A root followed by a separator goes; a root standing alone becomes `.`. A name that goes on after the root (a letter, a digit,
// `_`, `-`, `@`, `~`, or `.` before a word) is another name: `proj-old`, `proj@fix` and `proj.ts` are not the root. A root at the
// end of a text, before a space, a quote or a sentence dot (`read /home/a/proj.`), is cut too.
function stripRoot(text, cwd) {
  const root = rootPrefix(cwd);
  if (root.length <= 1) return text;
  const segments = root.slice(0, -1).split('/');
  const body = segments.map(escapeRegExp).join('[\\\\/]');
  const separator = '[\\\\/]';
  const end = '(?![\\p{L}\\p{N}_@~-]|\\.\\w)';
  const pattern =
    segments.filter(Boolean).length === 1
      ? `(?:(?<![\\w.-])${body}${separator}|(?<=(?:^|[\\s"'=(])-[A-Za-z]{1,2})${body}(?:${separator}|${end}))`
      : `${body}(?:${separator}|${end})`;
  return text.replace(new RegExp(pattern, process.platform === 'win32' ? 'giu' : 'gu'), (match) =>
    /[/\\]$/.test(match) ? '' : '.',
  );
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// REVIEW.md of the base branch, read through the API: the checkout of the reviewed branch cannot change which findings are
// skipped. A base without the file skips nothing.
function baseReviewText(gh, repoPath, baseRefOid) {
  if (typeof baseRefOid !== 'string' || baseRefOid === '') {
    throw new Error('the base branch of the pull request is unknown; nothing was sent');
  }
  let file;
  try {
    file = JSON.parse(gh(['api', `${repoPath}/contents/REVIEW.md?ref=${baseRefOid}`]));
  } catch (error) {
    if (error instanceof Error && error.message.includes('HTTP 404')) return '';
    throw error;
  }
  return Buffer.from(file.content, 'base64').toString('utf8');
}

// Line numbers are the PR head's: the checkout must be that head, and no reviewed file may have an uncommitted change.
// Runs before anything is sent, in trial mode too, so a trial payload is never built on another tree.
function assertReviewedTree(git, headRefOid, reviewed) {
  const local = git(['rev-parse', 'HEAD']).trim();
  if (local.toLowerCase() !== headRefOid.toLowerCase()) {
    throw new Error(
      `local HEAD ${local.slice(0, 7)} is not the PR head ${headRefOid.slice(0, 7)}; push your commits, or check out the PR head and review it; nothing was sent`,
    );
  }
  const listed =
    git(['diff', '--name-only', '--no-renames', '-z', 'HEAD']) +
    git(['ls-files', '--others', '--exclude-standard', '--full-name', '-z']);
  const dirty = new Set(listed.split('\0').filter((path) => path !== ''));
  const changed = [...reviewed].filter((path) => dirty.has(path)).sort();
  if (changed.length > 0) {
    throw new Error(
      `reviewed files have uncommitted changes (${changed.join(', ')}); commit and push them, or check out the PR head and review it; nothing was sent`,
    );
  }
}

// The findings name the commit they were reviewed at. Publishing on any other PR head would put comments on the lines of another tree.
function assertReviewedCommit(reviewedSha, headRefOid) {
  if (reviewedSha === null) {
    throw new Error('the findings file has no reviewedSha; record the HEAD of the review in it; nothing was sent');
  }
  if (reviewedSha.toLowerCase() !== headRefOid.toLowerCase()) {
    throw new Error(
      `findings were reviewed at ${reviewedSha.slice(0, 7)}, the PR head is ${headRefOid.slice(0, 7)}; review the PR head again; nothing was sent`,
    );
  }
}

// A repo-relative location with its line or range, as the review names it.
function formatLocation({ path, start, end }) {
  return end === undefined ? `${path}:${start}` : `${path}:${start}-${end}`;
}

/**
 * Builds the review for the findings of one interrogate run and, with --post, --approved and OMC_PR_INLINE_PUBLISH=1, writes it.
 *
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, gh?: (args: string[]) => string, git?: (args: string[]) => string,
 *   scanText?: (text: string, config: unknown) => { category: string }[], loadConfig?: () => unknown,
 *   out?: (text: string) => void, err?: (text: string) => void }} [options]
 * @returns {Promise<number>} exit code
 */
export async function runInlineReview(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const out = options.out ?? ((text) => process.stdout.write(text));
  const err = options.err ?? ((text) => process.stderr.write(text));
  const gh = options.gh ?? defaultRunner('gh', cwd);
  const git = options.git ?? defaultRunner('git', cwd);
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
    const { verdict, reviewedSha, findings } = readFindings(resolve(cwd, args.file));
    let config;
    try {
      config = options.loadConfig ? options.loadConfig() : loadScanConfig({ cwd, env });
    } catch (error) {
      throw new Error(`outbound gate rules unavailable (${error instanceof Error ? error.message : String(error)}); nothing was sent`);
    }
    const repoArgs = args.repo === null ? [] : ['-R', args.repo];
    const repoPath = args.repo === null ? 'repos/{owner}/{repo}' : `repos/${args.repo}`;
    const head = JSON.parse(gh(['pr', 'view', args.pr, ...repoArgs, '--json', 'headRefOid,baseRefOid']));
    assertReviewedCommit(reviewedSha, head.headRefOid);
    const lines = commentableLines(gh(['pr', 'diff', args.pr, ...repoArgs]));
    const patterns = skipPatterns(baseReviewText(gh, repoPath, head.baseRefOid));
    const known = markersIn([
      ...parseLines(gh(['api', `${repoPath}/pulls/${args.pr}/comments`, '--paginate', '--jq', '.[] | tojson'])),
      ...parseLines(gh(['api', `${repoPath}/pulls/${args.pr}/reviews`, '--paginate', '--jq', '.[] | tojson'])),
    ]);

    // A location under the working tree is published repo-relative; the local root never leaves the machine.
    const clean = (text) => stripRoot(String(text ?? ''), cwd);
    const seen = new Set();
    const inline = [];
    const summary = [];
    let omitted = 0;
    let duplicates = 0;
    let persistent = 0;
    for (const [index, finding] of findings.entries()) {
      const number = index + 1;
      const parsed = parseLocation(finding.location);
      const location = parsed === null ? null : { ...parsed, path: relativeToRoot(cwd, parsed.path) };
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
        inline.push({ number, key, finding, location });
      } else {
        summary.push({ number, key, finding, location, reason: location === null ? 'no line' : 'outside the diff' });
      }
    }

    const published = [...inline, ...summary].flatMap(({ location }) => (location === null ? [] : [location.path]));
    assertReviewedTree(git, head.headRefOid, new Set([...lines.keys(), ...published]));
    if (findings.length > 0 && omitted === findings.length) {
      err('pr-inline-review: warning: REVIEW.md of the base branch skips every finding\n');
    }
    const comments = inline.map(({ number, key, finding, location }) => {
      const fields = inlineFields(finding, clean);
      const body = inlineBody(finding, fields);
      gate(body, scan, config, { label: `finding ${number}`, fields });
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
    const summaryItems = summary.map(({ number, key, finding, location, reason }) => {
      const where = location === null ? clean(finding.location) : formatLocation(location);
      const item = summaryItem(finding, reason, where);
      gate(item, scan, config, {
        label: `finding ${number}`,
        fields: [
          ['claim', finding.claim],
          ['location', where],
          ['reviewers', reviewersText(finding)],
        ],
      });
      return `${item} <!-- omc-interrogate:${key} -->`;
    });
    const header = `Interrogate verdict: ${verdict}`;
    gate(header, scan, config, { label: 'the review header', fields: [['verdict', verdict]] });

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
    const payloadSha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    if (!args.post) {
      out(`${JSON.stringify({ mode: 'trial', new: fresh, persistent, omitted, duplicates, payloadSha256, payload }, null, 2)}\n`);
      return 0;
    }
    if (args.approved !== payloadSha256) {
      err('pr-inline-review: the payload differs from the approved trial, or --approved is missing; run the trial again and pass its payloadSha256; nothing was sent\n');
      return 1;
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

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  main();
}
