#!/usr/bin/env node
// Session audit bundle: the evidence an independent critic reads to check the premises of a session.
//
//   node scripts/session-audit-bundle.mjs --session <id> [--cwd <dir>] [--focus <text>] [--child]
//   node scripts/session-audit-bundle.mjs --transcript <file.jsonl> [...same options]
//
// The bundle holds the user requests, the tool calls with the start of their results, the subagent transcripts of the
// session (each entry carries `agent`), the git state of the workspace and the files the session wrote. It holds no
// assistant prose of the main session and no reasoning; Agent and Task results and task notifications can carry subagent prose, which the critic reads as such, so the critic judges the work and not the story told about it. Every string goes
// through secretsOut or pathOut (below) before it is written. Long text is stored as an array of chunks, so
// no line of the file is longer than about 1200 characters; the critic reads the file with Read, which cuts long lines.
//
// The script always writes the bundle to a file. stdout gets one JSON line with the path, the hash, the control token
// and the counts. It also writes <state root>/audits/<id>/pending.json {sessionId, controlToken, bundlePath, ts}; the
// verdict script (session-audit-verdict.mjs) checks the control token against it.
// --child (variant C): the bundle is also sent to a fresh claude child and its answer is judged (session-audit-verdict.mjs).
// Exit codes: 0 written (and judged ok with --child), 1 the child failed, 2 usage error or no transcript, 3 the child's
// answer is invalid (nothing written).
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { readTranscript } from './lib/transcript-reader.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { stripPrivate } from './lib/private-tags.mjs';
import { maskHighConfidenceSecrets, maskSecrets } from './lib/jev-mask.mjs';
import { AUDIT_MODEL, AUDIT_ROLE, childPrompt } from './lib/session-audit-prompt.mjs';
import { judgeAnswer } from './session-audit-verdict.mjs';

hardenWindowsExeSearch();

const require = createRequire(import.meta.url);
const { mask, maskSpecific } = require('./provider/lib/redact.cjs');
const { controlToken } = require('./provider/lib/advisor-verdict.cjs');
const { verifyPath, credentialPatterns, redactPatterns } = require('./provider/lib/advisor-input.cjs');
const { runClaudeChild } = require('./provider/lib/claude-child.cjs');

// Limits of the bundle in characters (the total stays under 120 000 characters).
export const LIMITS = Object.freeze({
  requestChars: 8000,
  requestsTotal: 24000,
  traceEntries: 160,
  traceChars: 60000,
  toolResultChars: 1500,
  targetChars: 200,
  statusChars: 6000,
  diffChars: 30000,
  untrackedChars: 30000,
  untrackedFileChars: 8000,
  untrackedFiles: 40,
  artifactPaths: 40,
  artifactSnapshots: 40,
  artifactSnapshotChars: 20000,
  artifactSnapshotFileChars: 8000,
  notificationEntries: 40,
  notificationChars: 4000,
  notificationsTotal: 8000,
  focusChars: 2000,
  traceMinChars: 20000, // the trace keeps at least this many characters; the workspace and the snapshots take the rest
  totalChars: 120000,
});

// Edits of files by the session: their targets are the artifact paths of the bundle.
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// Longest encoded text in one chunk (a chunk is one JSON string; the file keeps every line under 2000 characters).
const CHUNK_CHARS = 1200;

export class UsageError extends Error {}

// The child claude call failed (start, time limit, exit code or an answer without a result).
export class ChildError extends Error {}

// Text split into chunks whose encoded length is at most CHUNK_CHARS. `<` and `>` are written as \u003c and \u003e
// (6 characters each), see writeAuditBundle.
export function chunks(text) {
  const out = [];
  let current = '';
  let size = 0;
  for (const ch of String(text ?? '')) {
    const encoded = ch === '<' || ch === '>' ? 6 : JSON.stringify(ch).length - 2;
    if (size + encoded > CHUNK_CHARS) {
      out.push(current);
      current = '';
      size = 0;
    }
    current += ch;
    size += encoded;
  }
  if (current) out.push(current);
  return out;
}

// Git commit SHAs (40 or 64 hex characters) are evidence only where git names them: in the output or the command of a git call,
// or next to the words commit, tree and parent. Anywhere else a bare hex run of that length is masked like any other secret.
// mask() and redactPatterns() cut every run of 40 or more word characters, which a SHA is too, so they read only the text
// between the SHAs that stay; maskSecrets keeps every SHA shape (keepGitHashes) and unevidencedShasMasked masks the rest.
const GIT_SHA = /(?<![A-Za-z0-9_=-])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![A-Za-z0-9_=-])/g;
const SHA_WORD_BEFORE = /\b(?:commit|tree|parent)\b["']?[ \t]*[:=]?[ \t]*["']?$/i;
const GIT_COMMAND = /\bgit\b/;
// A provider key: a hex prefix of 24 or more characters, a dot and the secret (z.ai and GLM keys). It is masked before the SHA
// rules, which would take a 40 or 64 character prefix for a SHA and keep the secret after the dot.
const BARE_KEY = /(?<![A-Za-z0-9_-])[0-9a-f]{24,}\.[A-Za-z0-9_-]{8,}/g;
// The SHAs of text that stay: all of them in the output or the command of a git call, otherwise those next to commit, tree or parent.
function unevidencedShasMasked(text, gitCall) {
  if (gitCall) return text;
  let out = '';
  let last = 0;
  for (const sha of text.matchAll(GIT_SHA)) {
    if (SHA_WORD_BEFORE.test(text.slice(Math.max(0, sha.index - 24), sha.index))) continue;
    out += text.slice(last, sha.index) + '***';
    last = sha.index + sha[0].length;
  }
  return out + text.slice(last);
}
function maskBetweenShas(text, maskPart) {
  let out = '';
  let last = 0;
  for (const sha of text.matchAll(GIT_SHA)) {
    out += maskPart(text.slice(last, sha.index)) + sha[0];
    last = sha.index + sha[0].length;
  }
  return out + maskPart(text.slice(last));
}

// The secret rules of the bundle, in order: maskSecrets (jev-mask.mjs: URL passwords, Authorization schemes Basic, token and
// Digest, `_authToken=` and other name=value secrets), then mask() and redactPatterns() (redact.cjs, advisor-input.cjs). A grep
// line starts with `file:line:`, which hides the line start from the NAME=value rule, so that rule also reads the text after each
// such prefix.
const maskWithRules = (part) => redactPatterns(mask(part));
const GREP_PREFIX_LINE = /^([^:\n]+?[:-]\d+[:-])(.*)$/gm;
// gitCall: the text is the output or the command of a git call, so every SHA in it is kept.
function secretsOut(text, { gitCall = false } = {}) {
  const bare = String(text ?? '').replace(BARE_KEY, '[REDACTED]');
  const masked = maskBetweenShas(unevidencedShasMasked(maskSecrets(bare, { keepGitHashes: true }), gitCall), maskWithRules);
  return masked.replace(GREP_PREFIX_LINE, (all, prefix, rest) => prefix + maskBetweenShas(rest, redactPatterns));
}

// The input fields that name a file: their values are paths. Every other target is read as text by secretsOut.
const PATH_TARGET_KEYS = new Set(['file_path', 'path', 'notebook_path']);

// Path fields (file targets from file_path, path and notebook_path, status lines, untracked and snapshot paths): the credential
// shapes only. The long-string rules of maskSecrets and mask() would mangle a long file name, and a path holds no secret value that
// the shapes miss.
function pathOut(text) {
  return maskSpecific(maskHighConfidenceSecrets(String(text ?? '')));
}

// Text without its private blocks (OMC_PRIVATE_TAGS=1), masked, cut to max characters; the number of cut characters is reported.
function capped(text, max, masker = secretsOut) {
  const shown = process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(text ?? '') : (text ?? '');
  const masked = masker(shown);
  if (masked.length <= max) return { text: masked, truncatedChars: 0 };
  return { text: masked.slice(0, max), truncatedChars: masked.length - max };
}

function gitOut(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, env: { ...process.env, LC_ALL: 'C' } });
  return r.status === 0 ? r.stdout : null;
}

// Reads at most maxBytes of a regular file as UTF-8.
function readPrefix(filePath, maxBytes) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    let total = 0;
    while (total < maxBytes) {
      const n = readSync(fd, buffer, total, maxBytes - total, null);
      if (n === 0) break;
      total += n;
    }
    return buffer.subarray(0, total).toString('utf8');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isInsideDirectory(cwd, relPath, dir) {
  const full = resolve(cwd, relPath);
  const target = resolve(dir);
  const inside = relative(target, full);
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
}

// Whether a path is refused as a credential path. Existing paths use the shared verifyPath() rules; deleted diff
// paths fall back to the same name and credential patterns so a removed credential file cannot leak its old contents.
const AUDIT_KEY_NAME_PATTERN = /^\.env(\.|$)|\.pem$|^id_rsa(\.|$)/;
function credentialPatternMatch(raw) {
  return credentialPatterns(process.env).some((re) => {
    const flags = re.flags.includes('i') ? re.flags : `${re.flags}i`;
    return new RegExp(re.source, flags).test(raw);
  });
}

function repositoryRootOf(cwd) {
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  return top && top.trim() ? resolve(top.trim()) : resolve(cwd);
}

function canonicalPathOf(path) {
  let current = resolve(path);
  const rest = [];
  while (true) {
    try { return resolve(realpathSync(current), ...rest); } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

function auditComponentRefusal(rel, { allowPlans = false } = {}) {
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null;
  const folded = rel.split('/').map((part) => part.toLowerCase().replace(/[. ]+$/, ''));
  for (let i = 0; i < folded.length; i += 1) {
    const part = folded[i];
    if (part === '.git' || part === '.claude') return 'component .git, .claude or .omc (shared repository state and session configuration)';
    if (part === '.omc') {
      if (allowPlans && i === 0 && folded[1] === 'plans') continue;
      return 'component .git, .claude or .omc (shared repository state and session configuration)';
    }
  }
  return null;
}

// Audit-specific path policy: keep the shared credential/containment protections, but permit session-written
// OMC planning documents under .omc/plans while still excluding generated audit directories and other .omc state.
function auditPathRefusal(raw, base, { allowPlans = false, excludeDirs = [], anchorRoot = null } = {}) {
  const anchorBase = anchorRoot ? resolve(anchorRoot) : resolve(base);
  const canonicalAnchor = canonicalPathOf(anchorBase);
  const absolute = isAbsolute(raw) ? raw : resolve(base, raw);
  const lexicalRel = relative(canonicalAnchor, canonicalPathOf(absolute)).split(sep).join('/');
  const lexicalRefusal = auditComponentRefusal(lexicalRel, { allowPlans });
  if (lexicalRefusal) return lexicalRefusal;
  const verdict = verifyPath(raw, base);
  if (!verdict.refusal) {
    if (excludeDirs.some((dir) => isInsideDirectory(base, raw, dir))) return 'generated audit directory';
    return null;
  }
  if (!allowPlans || !/^component \.git/.test(verdict.refusal)) return verdict.refusal;
  let real;
  try { real = realpathSync(absolute); } catch { return verdict.refusal; }
  const rel = relative(canonicalAnchor, real).split(sep).join('/');
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return verdict.refusal;
  if (excludeDirs.some((dir) => isInsideDirectory(canonicalAnchor, rel, dir))) return verdict.refusal;
  const realRefusal = auditComponentRefusal(rel, { allowPlans });
  if (realRefusal) return realRefusal;
  const parts = rel.split('/');
  const folded = parts.map((part) => part.toLowerCase().replace(/[. ]+$/, ''));
  if (folded[0] !== '.omc' || folded[1] !== 'plans') return verdict.refusal;
  if (AUDIT_KEY_NAME_PATTERN.test(folded[folded.length - 1]) || credentialPatternMatch(rel)) return verdict.refusal;
  return null;
}

// The same component and key-name checks on a canonical path, including ancestors outside the audited repository: a Read
// of $HOME/.claude/settings.json must not export its contents through the trace either.
function auditAncestorRefusal(path) {
  const folded = String(path).split(/[\\/]+/).filter(Boolean).map((part) => part.toLowerCase().replace(/[. ]+$/, ''));
  if (folded.includes('.git') || folded.includes('.claude') || folded.includes('.omc')) {
    return 'component .git, .claude or .omc (shared repository state and session configuration)';
  }
  return AUDIT_KEY_NAME_PATTERN.test(folded[folded.length - 1] ?? '') ? 'key file (.env*, *.pem, id_rsa*)' : null;
}

function isCredentialAuditPath(raw, cwd, options = {}) {
  const refusal = auditPathRefusal(raw, cwd, options);
  if (!refusal) return false;
  if (/credential pattern|key file|component \.git/.test(refusal)) return true;
  // Ancestors are checked only above the audited repository: a path inside it is judged by its components below the root
  // (auditPathRefusal), so a session in <repo>/.claude/worktrees/x is not refused for every command it runs.
  const full = canonicalPathOf(isAbsolute(raw) ? raw : resolve(cwd, raw));
  const anchor = canonicalPathOf(resolve(options.anchorRoot ?? cwd));
  if (!isInsideDirectory(anchor, full, anchor) && auditAncestorRefusal(full)) return true;
  const name = basename(raw).toLowerCase().replace(/[. ]+$/, '');
  if (AUDIT_KEY_NAME_PATTERN.test(name)) return true;
  return credentialPatternMatch(raw);
}

function diffOf(cwd, excludeDirs = []) {
  // Diff output and pathspec arguments are repository-root-relative; run every pass from the root so a workspace
  // cwd below the root does not interpret those paths as relative to the subdirectory. An unborn HEAD has no
  // commit to compare against, so collect the staged and unstaged passes instead.
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  const root = top && top.trim() ? resolve(top.trim()) : cwd;
  const hasHead = gitOut(root, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== null;
  const passes = hasHead ? [['HEAD']] : [['--cached'], []];
  const patches = [];
  let failed = false;
  for (const baseArgs of passes) {
    const listed = gitOut(root, ['--literal-pathspecs', 'diff', ...baseArgs, '--name-only', '--no-renames', '-z']);
    if (listed === null) { failed = true; continue; }
    const paths = listed.split('\0').filter((rel) => rel && !isCredentialAuditPath(rel, root, { allowPlans: true, excludeDirs, anchorRoot: root }));
    if (paths.length === 0) continue;
    // The external diff and textconv drivers of the user's git config are not run: the patch is git's own text.
    const patch = gitOut(root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', ...baseArgs, '--', ...paths]);
    if (patch === null) failed = true;
    else patches.push(patch);
  }
  return { text: patches.join(''), failed };
}

// Contents of untracked files in a git workspace: `git diff HEAD` omits them. Generated audit files under the excluded
// audit directory never consume this budget. Capped by file count and total characters, masked like every other text.
function untrackedOf(cwd, excludeDirs = [], anchorRoot = null, budget = LIMITS.untrackedChars) {
  const listed = gitOut(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (listed === null) return { files: [], droppedFiles: 0 };
  const files = [];
  let used = 0;
  let droppedFiles = 0;
  for (const rel of listed.split('\0')) {
    if (!rel) continue;
    if (excludeDirs.length > 0 && excludeDirs.some((dir) => isInsideDirectory(cwd, rel, dir))) continue;
    if (auditPathRefusal(rel, cwd, { allowPlans: true, excludeDirs, anchorRoot })) continue;
    if (files.length >= LIMITS.untrackedFiles || used >= budget) {
      droppedFiles += 1;
      continue;
    }
    let info;
    try { info = lstatSync(join(cwd, rel)); } catch { continue; }
    if (!info.isFile()) continue;
    const remaining = Math.min(LIMITS.untrackedFileChars, budget - used);
    const maxBytes = Math.min(info.size, remaining * 4);
    let raw;
    try { raw = readPrefix(join(cwd, rel), maxBytes); } catch { continue; }
    const path = capped(rel, LIMITS.targetChars, pathOut);
    const content = capped(raw, remaining);
    const entry = { path: chunks(path.text), content: chunks(content.text) };
    if (path.truncatedChars) entry.pathTruncatedChars = path.truncatedChars;
    const truncatedChars = Math.max(content.truncatedChars, info.size > maxBytes ? 1 : 0);
    if (truncatedChars) entry.truncatedChars = truncatedChars;
    used += content.text.length;
    files.push(entry);
  }
  return { files, droppedFiles };
}

// Session-written files that are tracked (and so no longer appear in `git diff HEAD` / untracked files after a commit).
// The current contents are captured, capped and masked; untracked files are already captured by workspaceOf().
// Paths are repository-root relative so a session cwd in a subdirectory still reaches a sibling deliverable.
function artifactCandidate(cwd, target, anchorRoot) {
  const root = resolve(anchorRoot ?? cwd);
  const full = isAbsolute(target) ? resolve(target) : resolve(cwd, target);
  const rel = relative(root, full);
  const parts = rel.split(/[\\/]/);
  if (!rel || isAbsolute(rel) || parts[0] === '..') return null;
  return { full, rel: parts.join('/') };
}

// The SHAs of commits the session made: the `[branch sha] subject` lines printed by its git commit calls. Other output (git
// log, git show) names old commits and is not read. A commit call that prints no SHA (-q) falls back to HEAD.
function commitShaMentions(entries) {
  const commitCalls = new Set();
  let mentionsCommit = false;
  for (const entry of entries) {
    if (entry.kind === 'tool_use' && entry.tool === 'Bash' && typeof entry.target === 'string'
      && /\bgit\b[\s\S]*\bcommit\b/.test(entry.target)) {
      mentionsCommit = true;
      if (entry.toolUseId) commitCalls.add(entry.toolUseId);
    }
  }
  const shas = new Set();
  for (const entry of entries) {
    if (entry.kind !== 'tool_result' || !commitCalls.has(entry.toolUseId) || typeof entry.text !== 'string') continue;
    for (const match of entry.text.matchAll(/\[[^\]\n]*\b([0-9a-f]{7,40})\]\s/g)) shas.add(match[1]);
  }
  return { shas: [...shas], mentionsCommit };
}

function committedArtifactCandidates(cwd, entries, anchorRoot) {
  if (!entries || entries.length === 0) return [];
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!top || !top.trim()) return [];
  const root = resolve(anchorRoot ?? top.trim());
  const { shas, mentionsCommit } = commitShaMentions(entries);
  const commits = [];
  for (const sha of shas) {
    if (gitOut(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]) !== null) commits.push(sha);
  }
  if (commits.length === 0 && mentionsCommit) {
    const head = gitOut(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (head && head.trim()) commits.push(head.trim());
  }
  const seen = new Set();
  const candidates = [];
  for (const sha of commits) {
    const listed = gitOut(root, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', sha]);
    if (listed === null) continue;
    for (const repoRel of listed.split('\0')) {
      if (!repoRel) continue;
      const full = isAbsolute(repoRel) ? resolve(repoRel) : resolve(root, repoRel);
      const rel = relative(resolve(root), full);
      const parts = rel.split(/[\\/]/);
      if (!rel || isAbsolute(rel) || parts[0] === '..' || seen.has(rel)) continue;
      seen.add(rel);
      candidates.push({ full, rel: parts.join('/') });
    }
  }
  return candidates;
}

function artifactSnapshotsOf(cwd, entries, workspace, excludeDirs = [], budget = LIMITS.artifactSnapshotChars) {
  const anchorRoot = repositoryRootOf(cwd);
  const seen = new Set();
  const candidates = [];
  for (const entry of entries) {
    if (entry.kind !== 'tool_use' || !WRITE_TOOLS.has(entry.tool) || !entry.target) continue;
    const candidate = artifactCandidate(cwd, entry.target, anchorRoot);
    if (!candidate || seen.has(candidate.rel)) continue;
    seen.add(candidate.rel);
    candidates.push(candidate);
    if (candidates.length >= LIMITS.artifactSnapshots) break;
  }
  for (const candidate of committedArtifactCandidates(cwd, entries, anchorRoot)) {
    if (seen.has(candidate.rel)) continue;
    seen.add(candidate.rel);
    candidates.push(candidate);
    if (candidates.length >= LIMITS.artifactSnapshots) break;
  }
  if (candidates.length === 0) return [];
  // Files already embedded in workspace.untracked need no duplicate snapshot; tracked and ignored files do.
  const captured = new Set((workspace.untracked ?? []).map((entry) => {
    const value = entry && typeof entry === 'object' ? entry.path : '';
    return Array.isArray(value) ? value.join('') : String(value ?? '');
  }));
  const snapshots = [];
  let used = 0;
  for (const candidate of candidates) {
    if (snapshots.length >= LIMITS.artifactSnapshots || used >= budget) break;
    if (captured.has(candidate.rel)) continue;
    if (auditPathRefusal(candidate.rel, anchorRoot, { allowPlans: true, excludeDirs, anchorRoot })) continue;
    let info;
    try { info = lstatSync(candidate.full); } catch { continue; }
    if (!info.isFile()) continue;
    const remaining = Math.min(LIMITS.artifactSnapshotFileChars, budget - used);
    const maxBytes = Math.min(info.size, remaining * 4);
    let raw;
    try { raw = readPrefix(candidate.full, maxBytes); } catch { continue; }
    const path = capped(candidate.rel, LIMITS.targetChars, pathOut);
    const content = capped(raw, remaining);
    const snapshot = { path: chunks(path.text), content: chunks(content.text) };
    if (path.truncatedChars) snapshot.pathTruncatedChars = path.truncatedChars;
    const truncatedChars = Math.max(content.truncatedChars, info.size > maxBytes ? 1 : 0);
    if (truncatedChars) snapshot.truncatedChars = truncatedChars;
    used += content.text.length;
    snapshots.push(snapshot);
  }
  return snapshots;
}

// Git state of the workspace: `git status --porcelain`, `git diff HEAD` and the contents of untracked files, all limited.
// Outside git: { kind: 'not_git' }.
export function workspaceOf(cwd, { excludeDirs = [], budget = LIMITS.totalChars } = {}) {
  if (gitOut(cwd, ['rev-parse', '--is-inside-work-tree']) === null) return { kind: 'not_git' };
  const anchorRoot = repositoryRootOf(cwd);
  const status = capped(gitOut(cwd, ['status', '--porcelain']) ?? '', Math.min(LIMITS.statusChars, budget), pathOut);
  const patch = diffOf(cwd, excludeDirs);
  const diff = capped(patch.text, Math.min(LIMITS.diffChars, Math.max(0, budget - status.text.length)));
  const untracked = untrackedOf(anchorRoot, excludeDirs, anchorRoot, Math.min(LIMITS.untrackedChars, Math.max(0, budget - status.text.length - diff.text.length)));
  return {
    kind: 'git',
    status: chunks(status.text),
    statusTruncatedChars: status.truncatedChars,
    diff: chunks(diff.text),
    diffTruncatedChars: diff.truncatedChars,
    ...(patch.failed ? { diffFailed: true } : {}),
    untracked: untracked.files,
    ...(untracked.droppedFiles ? { untrackedDroppedFiles: untracked.droppedFiles } : {}),
  };
}

// Entries of one kind, newest first, within a count and a character budget; the kept rows come back in time order. With
// keepFirst the first entry of the session is kept before the newest ones, so the opening request stays in view.
function newestWithinBudget(items, { maxEntries = Infinity, maxChars, perEntry, keepFirst = false }) {
  const byTime = items.map((_, i) => i).sort((a, b) => {
    const ta = items[a].ts ?? '';
    const tb = items[b].ts ?? '';
    return ta < tb ? -1 : ta > tb ? 1 : a - b;
  });
  const newestFirst = byTime.slice().reverse();
  const order = keepFirst && byTime.length > 0 ? [byTime[0], ...newestFirst.slice(0, -1)] : newestFirst;
  const kept = new Map();
  let used = 0;
  let dropped = 0;
  for (const i of order) {
    const first = capped(items[i].text, perEntry);
    let text = first.text;
    let cut = first.truncatedChars;
    if (!text.trim()) continue;
    const room = maxChars - used;
    if (kept.size >= maxEntries || room <= 0) { dropped += 1; continue; }
    if (text.length > room) { cut += text.length - room; text = text.slice(0, room); }
    used += text.length;
    kept.set(i, { text, cut });
  }
  const rows = byTime.filter((i) => kept.has(i)).map((i) => ({ item: items[i], ...kept.get(i) }));
  return { rows, dropped };
}

// Git state of the workspace in characters, as the bundle holds it (the budget of the other sections is counted from it).
function workspaceChars(workspace) {
  if (workspace.kind !== 'git') return 0;
  return workspace.status.join('').length + workspace.diff.join('').length
    + workspace.untracked.reduce((sum, f) => sum + f.path.join('').length + f.content.join('').length, 0);
}

// The user requests of the main session: text the user typed. Subagent entries, and meta text (isMeta, the compact summary
// written by the assistant), are not requests of the user. The opening request is kept; the newest others fill the budget.
function requestsOf(entries) {
  const requests = entries.filter((entry) => entry.kind === 'user' && !entry.agent && typeof entry.text === 'string' && entry.text.trim() !== '');
  const { rows, dropped } = newestWithinBudget(requests, { maxChars: LIMITS.requestsTotal, perEntry: LIMITS.requestChars, keepFirst: true });
  return {
    requests: rows.map(({ item, text, cut }) => ({ ts: item.ts, text: chunks(text), ...(cut ? { truncatedChars: cut } : {}) })),
    dropped,
  };
}

// Native background-task notifications are evidence, not user-authored requests; they get their own capped rows.
function taskNotificationsOf(entries) {
  const notes = entries.filter((entry) => entry.kind === 'notification' && typeof entry.text === 'string' && entry.text.trim() !== '');
  const { rows, dropped } = newestWithinBudget(notes, { maxEntries: LIMITS.notificationEntries, maxChars: LIMITS.notificationsTotal, perEntry: LIMITS.notificationChars });
  return {
    notifications: rows.map(({ item, text, cut }) => ({
      ts: item.ts,
      ...(item.agent ? { agent: item.agent } : {}),
      text: chunks(text),
      ...(cut ? { truncatedChars: cut } : {}),
    })),
    dropped,
  };
}

// Whether the result of a tool call is withheld. A Bash target is a command: each of its words is checked as a path, so
// `cat .env | head` withholds its output. Other targets (a file path, a grep path or pattern) are checked as one path.
// A pathspec exclusion (`:(exclude)x`, `:!x`, `:^x`) or an `--exclude` option names a path without reading it, so the word is
// not checked as a read of that path.
const EXCLUSION_ARGUMENT = /(?::\((?:[a-z]+,)*exclude\)|:[!^]|--exclude(?:=|\s+))[^\s|;&<>()'"`=]*/g;
function withheldTarget(entry, cwd, anchorRoot) {
  if (cwd === null || typeof entry.target !== 'string' || entry.target === '') return false;
  const options = { allowPlans: true, anchorRoot };
  if (entry.tool !== 'Bash') return isCredentialAuditPath(entry.target, cwd, options);
  return entry.target.replace(EXCLUSION_ARGUMENT, ' ').split(/[\s|;&<>()'"`=]+/).some((word) => word !== '' && isCredentialAuditPath(word, cwd, options));
}

// Tool calls in time order, each with the result that answers it; compaction markers are kept as their own entries.
// A result whose target path falls under the credential/containment policy is withheld: the workspace passes filter those
// files, so a Read of `.env` (or .claude/settings.json) must not export the file contents through the trace instead.
function traceCandidates(entries, { cwd = null, anchorRoot = null } = {}) {
  const results = new Map();
  for (const entry of entries) if (entry.kind === 'tool_result' && entry.toolUseId) results.set(entry.toolUseId, entry);
  const candidates = [];
  for (const entry of entries) {
    if (entry.kind === 'compaction') candidates.push({ ts: entry.ts, kind: 'compaction', tool: null, agent: entry.agent, target: null, result: null });
    if (entry.kind !== 'tool_use') continue;
    const answer = results.get(entry.toolUseId);
    const withheld = withheldTarget(entry, cwd, anchorRoot);
    candidates.push({ ts: entry.ts, kind: 'tool', tool: entry.tool, agent: entry.agent, target: entry.target, targetKey: entry.targetKey, result: answer && !withheld ? answer.text : null, resultWithheld: withheld, isError: answer?.isError === true });
  }
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => ((a.candidate.ts ?? '') < (b.candidate.ts ?? '') ? -1 : (a.candidate.ts ?? '') > (b.candidate.ts ?? '') ? 1 : a.index - b.index))
    .map((item) => item.candidate);
}

// The start and the end of a long result, with the characters cut between them: a test run reports its failures at the end.
function excerptOf(masked) {
  if (masked.length <= LIMITS.toolResultChars) return masked;
  const head = Math.floor(LIMITS.toolResultChars / 3);
  const tail = LIMITS.toolResultChars - head;
  return `${masked.slice(0, head)}\n[... ${masked.length - LIMITS.toolResultChars} characters cut ...]\n${masked.slice(masked.length - tail)}`;
}

// The newest trace entries that fit both the entry count and the character budget; the rest is counted as dropped.
function traceOf(candidates, budget) {
  const kept = [];
  let used = 0;
  for (let i = candidates.length - 1; i >= 0 && kept.length < LIMITS.traceEntries; i -= 1) {
    const c = candidates[i];
    const gitCall = c.tool === 'Bash' && GIT_COMMAND.test(c.target ?? '');
    const targetMasker = PATH_TARGET_KEYS.has(c.targetKey) ? pathOut : (text) => secretsOut(text, { gitCall });
    const targetShown = c.target ? (process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(c.target) : c.target) : null;
    const target = targetShown ? capped(targetShown, LIMITS.targetChars, targetMasker).text : null;
    const resultShown = c.result === null ? null : (process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(c.result) : c.result);
    const masked = resultShown === null ? null : secretsOut(resultShown, { gitCall });
    const excerpt = masked ? excerptOf(masked) : '';
    const cost = (target ?? '').length + excerpt.length;
    if (used + cost > budget) break;
    used += cost;
    const entry = { ts: c.ts, kind: c.kind, tool: c.tool, agent: c.agent ?? null, target, resultChars: masked ? masked.length : 0, isError: c.isError === true };
    if (c.resultWithheld) entry.resultWithheld = true;
    if (masked && masked.length > LIMITS.toolResultChars) entry.truncatedChars = masked.length - LIMITS.toolResultChars;
    entry.result = chunks(excerpt);
    kept.unshift(entry);
  }
  return { trace: kept, dropped: candidates.length - kept.length, chars: used };
}

// Files written by the session, unique, in order of first write.
function artifactPathsOf(entries) {
  const seen = new Set();
  const paths = [];
  for (const entry of entries) {
    if (entry.kind !== 'tool_use' || !WRITE_TOOLS.has(entry.tool) || !entry.target) continue;
    const path = capped(entry.target, LIMITS.targetChars, pathOut).text;
    if (seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
    if (paths.length >= LIMITS.artifactPaths) break;
  }
  return paths;
}

// The bundle object. entries: the entries of the main transcript and of its subagent transcripts.
export function buildBundle({ entries, skippedLines = 0, sessionId, cwd, focus = '', token = controlToken(), excludeDirs = [] }) {
  const focusText = capped(focus, LIMITS.focusChars).text;
  const { requests, dropped: droppedRequests } = requestsOf(entries);
  const { notifications: taskNotifications, dropped: droppedTaskNotifications } = taskNotificationsOf(entries);
  const artifactPaths = artifactPathsOf(entries);
  // The trace keeps at least LIMITS.traceMinChars: the workspace and the artifact snapshots take what the other sections leave
  // beyond that reserve (room starts without it), and the trace gets what they leave, the reserve included (up to traceChars).
  const length = (texts) => texts.reduce((sum, t) => sum + t.length, 0);
  let room = Math.max(0, LIMITS.totalChars - LIMITS.traceMinChars - focusText.length
    - length(requests.map((r) => r.text.join('')))
    - length(taskNotifications.map((n) => n.text.join('')))
    - length(artifactPaths));
  const workspace = workspaceOf(cwd, { excludeDirs, budget: room });
  room -= workspaceChars(workspace);
  const artifactSnapshots = artifactSnapshotsOf(cwd, entries, workspace, excludeDirs, Math.min(LIMITS.artifactSnapshotChars, room));
  room -= length(artifactSnapshots.map((s) => s.path.join('') + s.content.join('')));
  const traceBudget = Math.max(0, Math.min(LIMITS.traceChars, room + LIMITS.traceMinChars));
  const { trace, dropped: droppedEntries } = traceOf(traceCandidates(entries, { cwd, anchorRoot: repositoryRootOf(cwd) }), traceBudget);
  const body = {
    schema: 'omc.session-audit.bundle/1',
    sessionId,
    focus: chunks(focusText),
    userRequests: requests,
    droppedRequests,
    taskNotifications,
    droppedTaskNotifications,
    trace,
    droppedEntries,
    skippedLines,
    workspace,
    artifactPaths,
    artifactSnapshots,
    controlToken: token,
  };
  const bundleHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return { ...body, bundleHash };
}

function parseArgs(argv) {
  const opts = { session: null, transcript: null, cwd: process.cwd(), focus: '', child: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new UsageError(`${flag} needs a value`);
      i += 1;
      return v;
    };
    switch (flag) {
      case '--session': opts.session = value(); break;
      case '--transcript': opts.transcript = value(); break;
      case '--cwd': opts.cwd = value(); break;
      case '--focus': opts.focus = value(); break;
      case '--child': opts.child = true; break;
      default: throw new UsageError(`unknown argument: ${flag}`);
    }
  }
  if (!opts.session && !opts.transcript) throw new UsageError('give --session <id> or --transcript <file>');
  return opts;
}

function findTranscript(sessionId, env) {
  const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  if (!existsSync(projects)) return null;
  for (const project of readdirSync(projects).sort()) {
    const file = join(projects, project, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

// Subagent transcripts of the session: <session dir>/<id>/subagents/agent-*.jsonl next to the main transcript.
function subagentFiles(transcript, sessionId) {
  const dir = join(dirname(transcript), sessionId, 'subagents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^agent-.+\.jsonl$/.test(name))
    .sort()
    .map((name) => ({ file: join(dir, name), agent: name.replace(/\.jsonl$/, '') }));
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Writes the bundle and pending.json. Returns the one-line summary for stdout.
export async function writeAuditBundle(opts, env = process.env) {
  let transcript = opts.transcript ? resolve(opts.transcript) : null;
  const sessionId = opts.session ?? basename(transcript).replace(/\.jsonl$/, '');
  if (!SESSION_ID.test(sessionId)) throw new UsageError(`invalid session id: ${sessionId}`);
  if (opts.session) transcript = findTranscript(sessionId, env);
  if (!transcript || !existsSync(transcript)) throw new UsageError(`session audit: transcript not found for ${sessionId}`);

  const main = await readTranscript(transcript);
  const entries = [...main.entries];
  let skippedLines = main.skipped;
  for (const sub of subagentFiles(transcript, sessionId)) {
    const part = await readTranscript(sub.file, { agent: sub.agent });
    entries.push(...part.entries);
    skippedLines += part.skipped;
  }

  const cwd = resolve(opts.cwd);
  const auditsRoot = join(await resolveOmcStateRoot(cwd), 'audits');
  const auditDir = join(auditsRoot, sessionId);
  const bundlePath = join(auditDir, 'bundle.json');
  const bundle = buildBundle({ entries, skippedLines, sessionId, cwd, focus: opts.focus, excludeDirs: [auditsRoot] });
  // Angle brackets as JSON escapes: a bundle line cannot close a tag of the prompt that wraps it.
  const text = `${JSON.stringify(bundle, null, 2).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')}\n`;
  mkdirSync(auditDir, { recursive: true, mode: 0o700 });
  writeFileSync(bundlePath, text, { mode: 0o600 });
  writeFileSync(join(auditDir, 'pending.json'), `${JSON.stringify({ sessionId, controlToken: bundle.controlToken, bundlePath, ts: new Date().toISOString() })}\n`, { mode: 0o600 });

  return {
    sessionId,
    bundlePath,
    bundleHash: bundle.bundleHash,
    controlToken: bundle.controlToken,
    requests: bundle.userRequests.length,
    trace: bundle.trace.length,
    subagentEntries: bundle.trace.filter((e) => e.agent).length,
    droppedEntries: bundle.droppedEntries,
    skippedLines,
    bytes: Buffer.byteLength(text),
  };
}

// Variant C: the bundle goes to a fresh claude child through the shared launcher; its answer is checked by the verdict
// script's judgeAnswer, the same check as the SubagentStop hook. The child has no tools and no session.
async function askAuditChild(opts, summary, env) {
  const child = await runClaudeChild({
    env,
    role: AUDIT_ROLE,
    model: AUDIT_MODEL,
    prompt: childPrompt({ token: summary.controlToken, bundleText: readFileSync(summary.bundlePath, 'utf8') }),
  });
  if (child.timedOut) throw new ChildError('claude child stopped at the time limit');
  if (child.error || child.code !== 0) throw new ChildError(`claude child failed (${child.error || `exit ${child.code ?? child.signal}`})`);
  let answer;
  try { answer = JSON.parse(child.stdout); } catch { throw new ChildError('claude child gave no JSON answer'); }
  if (!answer || typeof answer !== 'object' || answer.is_error || typeof answer.result !== 'string') {
    throw new ChildError('claude child answered with an error');
  }
  return judgeAnswer({ sessionId: summary.sessionId, cwd: resolve(opts.cwd), answer: answer.result });
}

async function main(argv) {
  try {
    const opts = parseArgs(argv);
    const summary = await writeAuditBundle(opts);
    const out = opts.child ? { ...summary, ...(await askAuditChild(opts, summary, process.env)) } : summary;
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return out.status === 'invalid' ? 3 : 0;
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`session audit: ${error.message}\n`);
      return 2;
    }
    if (error instanceof ChildError) {
      process.stderr.write(`session audit: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
