import { execFileSync } from 'child_process';
import { homedir } from 'os';
import { createReadStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'path';
import { createInterface } from 'readline';
import { Readable } from 'stream';
import { gunzipSync } from 'zlib';
import {
  OmcPaths,
  WORKSPACE_MARKER,
  findWorkspaceRoot,
  getOmcRoot,
  getProjectIdentifier,
  probeGitTopLevel,
  resolveToWorktreeRoot,
  validateSessionId,
  validateWorkingDirectory,
} from '../../lib/worktree-paths.js';
import { trustedDirectory } from '../../lib/trusted-directory.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { isProjectStateRoot, isUnsharedStateDirectory, listJsonFiles, listSessionArtifacts, sessionIdentity, type SessionTarget } from '../session-artifacts.js';
import { uniqueSortedTargets, type SessionFile } from '../session-targets.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { archiveRoot } from '../session-archive/store.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import { offRecordEverSync } from '../../../scripts/lib/off-record-gate.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { autoMemoryEnabled } from '../../../scripts/lib/auto-memory-store.mjs';
import { closeEvents, eventsDbPath, openEventsFile, sessionSummaryRows, type SessionSummaryRow } from '../../../scripts/lib/observation-store.mjs';
import type {
  SessionHistoryMatch,
  SessionHistorySearchOptions,
  SessionHistorySearchReport,
} from './types.js';

const DEFAULT_LIMIT = 10;
const DEFAULT_CONTEXT_CHARS = 120;

interface SearchableEntry {
  sessionId: string;
  agentId?: string;
  timestamp?: string;
  projectPath?: string;
  role?: string;
  entryType?: string;
  texts: string[];
}

function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function normalizeForSearch(value: string, caseSensitive: boolean): string {
  const compacted = compactWhitespace(value);
  return caseSensitive ? compacted : compacted.toLowerCase();
}

function parseSinceSpec(since?: string): number | undefined {
  if (!since) return undefined;

  const trimmed = since.trim();
  if (!trimmed) return undefined;

  const durationMatch = trimmed.match(/^(\d+)\s*([mhdw])$/i);
  if (durationMatch) {
    const amount = Number.parseInt(durationMatch[1], 10);
    const unit = durationMatch[2].toLowerCase();
    const multiplierMap: Record<string, number> = {
      m: 60_000,
      h: 3_600_000,
      d: 86_400_000,
      w: 604_800_000,
    };
    const multiplier = multiplierMap[unit];
    return multiplier ? Date.now() - amount * multiplier : undefined;
  }

  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function getMainRepoRoot(projectRoot: string): string | null {
  try {
    const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
    const absoluteCommonDir = resolve(projectRoot, gitCommonDir);
    const mainRepoRoot = dirname(absoluteCommonDir);
    return mainRepoRoot === projectRoot ? null : mainRepoRoot;
  } catch {
    return null;
  }
}

function getClaudeWorktreeParent(projectRoot: string): string | null {
  const marker = `${normalize('/.claude/worktrees/')}`;
  const normalizedRoot = normalize(projectRoot);
  const idx = normalizedRoot.indexOf(marker);
  if (idx === -1) return null;
  return normalizedRoot.slice(0, idx) || null;
}

/** The roots that belong to a project: its root, the directory it was given as, and the main repository and Claude worktree parent of the root. */
export function currentProjectRootsOf(projectRoot: string, literalDirectory: string): string[] {
  return [projectRoot, literalDirectory]
    .concat(getMainRepoRoot(projectRoot) ?? [])
    .concat(getClaudeWorktreeParent(projectRoot) ?? [])
    .filter((value, index, arr): value is string => Boolean(value) && arr.indexOf(value) === index);
}

/** Project and legacy transcript targets of the current project; no session artifacts. */
function buildCurrentProjectTranscriptTargets(projectRoot: string, transcriptProjectRoots: string[] = [projectRoot]): SessionTarget[] {
  const claudeDir = getClaudeConfigDir();
  const projectRoots = new Set<string>(transcriptProjectRoots);
  for (const root of transcriptProjectRoots) {
    const mainRepoRoot = getMainRepoRoot(root);
    if (mainRepoRoot) projectRoots.add(mainRepoRoot);
    const claudeWorktreeParent = getClaudeWorktreeParent(root);
    if (claudeWorktreeParent) projectRoots.add(claudeWorktreeParent);
  }

  const targets: SessionTarget[] = [];

  for (const root of projectRoots) {
    const encodedDir = join(claudeDir, 'projects', encodeProjectPath(root));
    for (const filePath of listJsonFiles(encodedDir)) {
      targets.push({ filePath, sourceType: 'project-transcript' });
    }
  }

  const legacyTranscriptsDir = join(claudeDir, 'transcripts');
  for (const filePath of listJsonFiles(legacyTranscriptsDir)) {
    targets.push({ filePath, sourceType: 'legacy-transcript' });
  }

  return targets;
}

function buildCurrentProjectTargets(projectRoot: string, transcriptProjectRoots: string[] = [projectRoot]): SessionTarget[] {
  return buildCurrentProjectTranscriptTargets(projectRoot, transcriptProjectRoots).concat(listSessionArtifacts(projectRoot));
}

function pathKey(value: string): string {
  const normalized = normalize(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isConfinedPath(filePath: string, boundary: string): boolean {
  try {
    const rel = relative(boundary, realpathSync(filePath));
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
  } catch {
    return false;
  }
}

function workspaceProjectMatcher(projectRoot: string): (projectPath: string | undefined) => boolean {
  const ownership = new Map<string, boolean>();
  return (projectPath) => {
    if (!projectPath || !isAbsolute(projectPath)) return false;
    try {
      const canonical = realpathSync(projectPath);
      const key = pathKey(canonical);
      if (ownership.has(key)) return ownership.get(key)!;
      const probe = isConfinedPath(canonical, projectRoot) && lstatSync(canonical).isDirectory()
        ? probeGitTopLevel(canonical)
        : undefined;
      const owned = probe?.status === 'ok' && pathKey(realpathSync(probe.root)) === pathKey(projectRoot);
      ownership.set(key, owned);
      return owned;
    } catch {
      return false;
    }
  };
}

function listConfinedJsonFiles(rootDir: string, recursive = true, pattern: RegExp = /\.jsonl?$/): string[] {
  const files: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    try {
      if (!isConfinedPath(current, rootDir) || !lstatSync(current).isDirectory()) continue;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const filePath = join(current, entry.name);
        if (entry.isDirectory() && recursive) {
          stack.push(filePath);
        } else if (entry.isFile() && pattern.test(entry.name) && isConfinedPath(filePath, rootDir)) {
          files.push(filePath);
        }
      }
    } catch {
      continue;
    }
  }
  return files;
}

interface WorkspaceTarget extends SessionTarget {
  workspaceBoundary: string;
}

interface WorkspaceScope {
  root: string;
  transcriptRoots: string[];
  ownsProject: (projectPath: string | undefined) => boolean;
}

function resolveWorkspaceScope(workingDirectory?: string): WorkspaceScope {
  const probe = probeGitTopLevel(trustedDirectory());
  if (probe.status !== 'ok') {
    throw new Error('Workspace-only search requires a known Git worktree');
  }
  const root = realpathSync(probe.root);
  const ownsProject = workspaceProjectMatcher(root);
  const literalDirectory = workingDirectory ? resolve(trustedDirectory(), workingDirectory) : trustedDirectory();
  if (!ownsProject(literalDirectory)) {
    throw new Error('Workspace-only workingDirectory must belong to the active Git worktree');
  }
  return {
    root,
    transcriptRoots: [root, literalDirectory].filter((value, index, roots) =>
      roots.findIndex(candidate => pathKey(candidate) === pathKey(value)) === index),
    ownsProject,
  };
}

// Native writers in submodules can store events in the superproject's state root.
// Without a reliable index, only an explicit row cwd establishes ownership.
function canInferArtifactOwner(projectRoot: string): boolean {
  try {
    // ls-files --format needs Git 2.38; --stage starts each record with the mode on every version.
    const index = execFileSync('git', ['ls-files', '-z', '--stage'], {
      cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024 * 1024,
    });
    return !/(?:^|\0)160000 /.test(index);
  } catch {
    return false;
  }
}

// Other repositories can write to these with or without multi-repo support, so check both identifiers.
function centralStateDirectories(projectRoot: string): string[] {
  const central = process.env.OMC_STATE_DIR;
  if (!central) return [];
  const identifiers = ['0', '1'].map(disabled =>
    getProjectIdentifier(projectRoot, { ...process.env, OMC_DISABLE_MULTIREPO: disabled }));
  return ['non-git', ...identifiers].map(identifier => join(central, identifier));
}

function buildWorkspaceTargets(projectRoot: string, transcriptProjectRoots: string[]): WorkspaceTarget[] {
  const targets: WorkspaceTarget[] = [];
  try {
    const claudeDir = realpathSync(getClaudeConfigDir());
    for (const root of transcriptProjectRoots) {
      const encodedDir = join(claudeDir, 'projects', encodeProjectPath(root));
      for (const filePath of listConfinedJsonFiles(encodedDir)) {
        targets.push({ filePath, sourceType: 'project-transcript', workspaceBoundary: encodedDir });
      }
    }
  } catch {
    // Missing configuration has no transcripts, and never triggers legacy discovery.
  }

  // Shared state, including HOME .omc, requires explicit ownership in each entry.
  const stateRoot = join(projectRoot, OmcPaths.ROOT);
  let sharedRoot = true;
  try {
    // Read the marker directly: OMC_DISABLE_MULTIREPO hides it from findWorkspaceRoot,
    // but the root can still hold summaries that other repositories wrote.
    const isWorkspaceAnchor = existsSync(join(projectRoot, WORKSPACE_MARKER));
    // A member repository of a multi-repo workspace keeps its own .omc directory.
    const isWorkspaceMember = !isWorkspaceAnchor && findWorkspaceRoot(projectRoot) !== null;
    sharedRoot = pathKey(projectRoot) === pathKey(realpathSync(homedir()))
      || isWorkspaceAnchor
      || !isUnsharedStateDirectory(stateRoot, centralStateDirectories(projectRoot))
      || (!isWorkspaceMember && !isProjectStateRoot(projectRoot, stateRoot));
  } catch {
    // Unreadable roots cannot establish ownership.
  }
  if (sharedRoot) {
    // Shared sessions cannot establish ownership, so do not open them.
    // Replays are still inspected; only an explicit row cwd can own one.
    const dir = join(stateRoot, 'state');
    for (const filePath of listConfinedJsonFiles(dir, false)) {
      const id = /^agent-replay-(.+)\.jsonl$/.exec(basename(filePath))?.[1];
      if (!id) continue;
      try {
        validateSessionId(id);
      } catch {
        continue;
      }
      targets.push({
        filePath, sourceType: 'omc-session-replay', fileSessionId: id,
        workspaceBoundary: dir, artifactProject: undefined,
      });
    }
    return targets;
  }
  let inferOwner: boolean | undefined;
  for (const sourceType of ['omc-session-summary', 'omc-session-replay'] as const) {
    const replay = sourceType === 'omc-session-replay';
    const dir = join(stateRoot, replay ? 'state' : 'sessions');
    for (const filePath of listConfinedJsonFiles(dir, false)) {
      const id = (replay ? /^agent-replay-(.+)\.jsonl$/ : /^(.+)\.json$/).exec(basename(filePath))?.[1];
      if (!id) continue;
      try {
        validateSessionId(id);
      } catch {
        continue;
      }
      inferOwner ??= canInferArtifactOwner(projectRoot);
      targets.push({
        filePath, sourceType, fileSessionId: id, workspaceBoundary: dir,
        artifactProject: inferOwner ? projectRoot : undefined,
      });
    }
  }
  return targets;
}

/** Roots a current-project search covers. `session search --pr` reads session bindings from the same roots. */
export function resolveCurrentSearchRoots(options: { workingDirectory?: string; workspaceOnly?: boolean }): string[] {
  const workspace = options.workspaceOnly ? resolveWorkspaceScope(options.workingDirectory) : undefined;
  if (workspace) return [workspace.root];
  const workingDirectory = validateWorkingDirectory(options.workingDirectory);
  const literalWorkingDirectory = options.workingDirectory ? resolve(trustedDirectory(), options.workingDirectory) : workingDirectory;
  return currentProjectRootsOf(resolveToWorktreeRoot(workingDirectory), literalWorkingDirectory);
}

export function buildAllProjectTargets(): SessionTarget[] {
  const claudeDir = getClaudeConfigDir();
  const targets: SessionTarget[] = [];

  for (const filePath of listJsonFiles(join(claudeDir, 'projects'))) {
    targets.push({ filePath, sourceType: 'project-transcript' });
  }

  for (const filePath of listJsonFiles(join(claudeDir, 'transcripts'))) {
    targets.push({ filePath, sourceType: 'legacy-transcript' });
  }

  return targets;
}

function listArchiveProjects(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

// Archived transcripts (`<archive>/<project>/<id>.jsonl.gz`) and the subagent transcripts under them (`<archive>/<project>/<id>/subagents/`).
// Without `projectRoots`, every archived project is included.
export function buildArchiveTargets(projectRoots?: string[]): SessionTarget[] {
  const root = archiveRoot();
  const projects = projectRoots
    ? projectRoots.map((projectRoot) => encodeProjectPath(projectRoot))
    : listArchiveProjects(root);
  const targets: SessionTarget[] = [];
  for (const project of new Set(projects)) {
    for (const filePath of listConfinedJsonFiles(join(root, project), true, /\.jsonl\.gz$/)) {
      targets.push({ filePath, sourceType: 'session-archive' });
    }
  }
  return targets;
}

export function isWithinProject(projectPath: string | undefined, projectRoots: string[]): boolean {
  if (!projectPath) {
    return false;
  }

  const normalizedProjectPath = normalize(resolve(projectPath)).replace(/\\/g, '/');
  return projectRoots.some((root) => {
    const normalizedRoot = normalize(resolve(root)).replace(/\\/g, '/');
    return normalizedProjectPath === normalizedRoot || normalizedProjectPath.startsWith(`${normalizedRoot}/`);
  });
}

function matchesProjectFilter(projectPath: string | undefined, projectFilter: string | undefined): boolean {
  if (!projectFilter || projectFilter === 'all') {
    return true;
  }

  if (!projectPath) {
    return false;
  }

  return projectPath.toLowerCase().includes(projectFilter.toLowerCase());
}

function stringLeaves(value: unknown, maxLeaves: number = 24): string[] {
  const leaves: string[] = [];
  const stack: unknown[] = [value];

  while (stack.length > 0 && leaves.length < maxLeaves) {
    const current = stack.pop();
    if (typeof current === 'string') {
      const compacted = compactWhitespace(current);
      if (compacted.length > 0) {
        leaves.push(compacted);
      }
      continue;
    }
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    if (current && typeof current === 'object') {
      stack.push(...Object.values(current));
    }
  }

  return leaves;
}

/**
 * The text of one transcript entry. With `visibleTextOnly`, only `text` blocks are returned: thinking, tool calls and
 * tool results are left out, as an imported conversation needs the visible turns alone.
 */
export function extractTranscriptTexts(entry: Record<string, unknown>, options: { visibleTextOnly?: boolean } = {}): string[] {
  const texts: string[] = [];
  const message = entry.message as Record<string, unknown> | undefined;
  const content = message?.content;

  if (typeof content === 'string') {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const record = block as Record<string, unknown>;
      const blockType = typeof record.type === 'string' ? record.type : undefined;
      const isVisibleText = blockType === 'text' || (!options.visibleTextOnly && (blockType === 'thinking' || blockType === 'reasoning'));

      if (isVisibleText && typeof record.text === 'string') {
        texts.push(record.text);
        continue;
      }

      if (options.visibleTextOnly) continue;

      if (blockType === 'tool_result') {
        texts.push(...stringLeaves(record.content));
        continue;
      }

      if (blockType === 'tool_use') {
        const toolName = typeof record.name === 'string' ? record.name : 'tool';
        const inputText = stringLeaves(record.input).join(' ');
        if (inputText) {
          texts.push(`${toolName} ${inputText}`);
        }
      }
    }
  }

  return texts;
}

function buildSearchableEntry(entry: Record<string, unknown>, target: SessionTarget): SearchableEntry | null {
  const identity = sessionIdentity(target, entry);
  if (!identity) return null;

  if (target.sourceType !== 'omc-session-summary') {
    const texts = extractTranscriptTexts(entry);
    if (texts.length > 0) {
      const message = entry.message as Record<string, unknown> | undefined;
      return {
        ...identity,
        agentId: typeof entry.agentId === 'string' ? entry.agentId : undefined,
        timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : undefined,
        role: typeof message?.role === 'string' ? message.role : undefined,
        entryType: typeof entry.type === 'string' ? entry.type : undefined,
        texts,
      };
    }
    if (target.sourceType !== 'omc-session-replay') return null;
  }

  const texts = stringLeaves(entry);
  if (texts.length === 0) {
    return null;
  }

  const timestamp = typeof entry.ended_at === 'string'
    ? entry.ended_at
    : typeof entry.started_at === 'string'
      ? entry.started_at
      : typeof entry.timestamp === 'string'
        ? entry.timestamp
        : undefined;

  return {
    ...identity,
    timestamp,
    entryType: target.sourceType === 'omc-session-summary' ? 'session-summary' : 'session-replay',
    texts,
  };
}

function findMatchIndex(text: string, query: string, caseSensitive: boolean): number {
  const haystack = normalizeForSearch(text, caseSensitive);
  const needle = normalizeForSearch(query, caseSensitive);
  const directIndex = haystack.indexOf(needle);
  if (directIndex >= 0) {
    return directIndex;
  }

  const terms = needle.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return -1;
  if (terms.every((term) => haystack.includes(term))) {
    return haystack.indexOf(terms[0]);
  }

  return -1;
}

/**
 * The text a match is taken from and the index of the query in it. The query is looked for in the raw text first, so `mask`
 * runs only on texts that match; the excerpt is then cut from the masked text, so a secret is never cut before it is masked.
 */
function maskedMatch(
  text: string,
  query: string,
  caseSensitive: boolean,
  mask?: (text: string) => string,
): { text: string; index: number } | undefined {
  if (findMatchIndex(text, query, caseSensitive) < 0) return undefined;
  const visible = mask ? mask(text) : text;
  const index = findMatchIndex(visible, query, caseSensitive);
  return index < 0 ? undefined : { text: visible, index };
}

/** Whether a transcript file belongs to the session: its own file, or a file under its directory (its subagents). */
function belongsToSession(filePath: string, sessionId: string): boolean {
  return filePath.split(/[\\/]/).some((part) => part === sessionId || part === `${sessionId}.jsonl`);
}

/**
 * The identity of the fragment a match is: its session, its source file (an observer summary has a source of its own for each batch and each
 * extract), its line, its time and its kind of entry. It does not depend on the query, so one entry that several phrasings find keeps it,
 * while two fragments of one session differ by their source, line or time.
 */
export function sessionFragmentOf(match: SessionHistoryMatch): string {
  return JSON.stringify([match.sessionId, match.sourcePath, match.line, match.timestamp ?? '', match.entryType ?? '']);
}

function createExcerpt(text: string, matchIndex: number, contextChars: number): string {
  const compacted = compactWhitespace(text);
  if (compacted.length <= contextChars * 2) {
    return compacted;
  }

  const safeIndex = Math.max(0, matchIndex);
  const start = Math.max(0, safeIndex - contextChars);
  const end = Math.min(compacted.length, safeIndex + contextChars);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < compacted.length ? '…' : '';
  return `${prefix}${compacted.slice(start, end).trim()}${suffix}`;
}

function buildScopeMode(project: string | undefined): 'current' | 'project' | 'all' {
  if (!project || project === 'current') return 'current';
  if (project === 'all') return 'all';
  return 'project';
}

function compareMatches(a: SessionHistoryMatch, b: SessionHistoryMatch): number {
  const parsedATime = a.timestamp ? Date.parse(a.timestamp) : 0;
  const parsedBTime = b.timestamp ? Date.parse(b.timestamp) : 0;
  // Malformed non-timestamps are outside the timestamp ordering contract. Keep
  // them searchable with the same deterministic epoch-zero fallback as missing values.
  const aTime = Number.isFinite(parsedATime) ? parsedATime : 0;
  const bTime = Number.isFinite(parsedBTime) ? parsedBTime : 0;
  if (aTime !== bTime) return bTime - aTime;
  return a.sourcePath.localeCompare(b.sourcePath);
}

interface RankedMatch {
  match: SessionHistoryMatch;
  encounterOrder: number;
}

function compareRankedMatches(a: RankedMatch, b: RankedMatch): number {
  const comparison = compareMatches(a.match, b.match);
  return comparison || a.encounterOrder - b.encounterOrder;
}

function addToWorstFirstHeap(heap: RankedMatch[], candidate: RankedMatch, capacity: number): void {
  if (capacity <= 0) return;

  if (heap.length >= capacity) {
    if (compareRankedMatches(candidate, heap[0]) >= 0) return;
    heap[0] = candidate;
    let index = 0;
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let worst = index;
      if (left < heap.length && compareRankedMatches(heap[left], heap[worst]) > 0) worst = left;
      if (right < heap.length && compareRankedMatches(heap[right], heap[worst]) > 0) worst = right;
      if (worst === index) break;
      [heap[index], heap[worst]] = [heap[worst], heap[index]];
      index = worst;
    }
    return;
  }

  heap.push(candidate);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (compareRankedMatches(heap[parent], heap[index]) >= 0) break;
    [heap[parent], heap[index]] = [heap[index], heap[parent]];
    index = parent;
  }
}

interface MatchRetainer {
  add(match: SessionHistoryMatch): void;
  readonly retained: SessionHistoryMatch[];
  readonly totalMatches: number;
}

/**
 * Whether a session was ever switched off-record: the rule session_search and recall_search apply. Memoized for the caller, so a
 * session is checked once, not per row. A row without a session is on record. Shared with mem-search.
 */
export function offRecordChecker(): (sessionId: string | null) => boolean {
  const known = new Map<string, boolean>();
  return (sessionId) => {
    if (sessionId === null) return false;
    let left = known.get(sessionId);
    if (left === undefined) {
      left = offRecordEverSync(sessionId);
      known.set(sessionId, left);
    }
    return left;
  };
}

const SUMMARY_LIMIT = 1000;

/** The label of an extract of the autonomous memory: the model wrote it from a session, so it is shown as generated automatically. */
export const AUTO_EXTRACT_LABEL = 'Automatically generated extract:';

/**
 * A state root with its real parent folder resolved, so a home folder reached through a symlink equals the root that git reports.
 * The root itself may not exist yet, so only its parent is resolved; a missing parent is compared as written.
 */
function realRoot(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

/**
 * The .omc whose events database holds the observer's events of a project: the memory location under OMC_MEMORY=1, where the observer
 * and the hooks write them, and the OMC state root otherwise. Null when the memory location is refused: no events are read then.
 */
export function eventsOmcRootOf(projectRoot: string): string | null {
  if (!memorySwitch('memory', process.env)) return getOmcRoot(projectRoot);
  const location = resolveMemoryLocation(projectRoot, process.env);
  return location.ok ? location.omcRoot : null;
}

/**
 * Whether the events database under `eventsRoot` is shared with other folders: outside git and outside a workspace every such folder uses
 * `$OMC_STATE_DIR/non-git` or `~/.omc`. A session record with no checkout belongs to the project only when the database is not shared.
 */
export function eventsDbShared(eventsRoot: string): boolean {
  const custom = process.env.OMC_STATE_DIR;
  return realRoot(eventsRoot) === realRoot(custom ? join(custom, 'non-git') : join(resolve(homedir()), OmcPaths.ROOT));
}

/** One text of a session record that a search reads: an observer batch, or the extract of the session. */
interface SummaryPiece {
  sourcePath: string;
  ts: number;
  text: string;
  label: string;
}

/**
 * The session records of the project's events database in scope, newest first, and the file they come from. The database is the one of
 * eventsOmcRootOf, so under OMC_MEMORY=1 it is the memory location; a refused location reads nothing. A record is in scope when its
 * checkout lies in `projectRoots`; a record with no checkout is in scope only when the database is not shared (eventsDbShared). The
 * sessions that `isOff` names and the records out of scope are left out before `SUMMARY_LIMIT`, which counts the kept records only.
 * Transcripts play no part: a summary stays in scope when its transcript is gone.
 */
export function projectSummaryRowsOf(
  projectRoot: string,
  projectRoots: string[],
  isOff: (session: string) => boolean,
): { file: string; rows: SessionSummaryRow[] } {
  const eventsRoot = eventsOmcRootOf(projectRoot);
  if (eventsRoot === null) return { file: '', rows: [] };
  const file = eventsDbPath(eventsRoot);
  if (!existsSync(file)) return { file, rows: [] };
  const db = openEventsFile(file, { create: false });
  if (!db) return { file, rows: [] };
  try {
    const owned = !eventsDbShared(eventsRoot);
    const rows = sessionSummaryRows(db, { limit: Infinity, isOff })
      .filter((record) => (record.checkout === '' ? owned : isWithinProject(record.checkout, projectRoots)))
      .slice(0, SUMMARY_LIMIT);
    return { file, rows };
  } finally {
    closeEvents(db);
  }
}

function createMatchRetainer(limit: number): MatchRetainer {
  const maxMatches = Number.isNaN(limit) ? 0 : Math.max(0, Math.trunc(limit));
  const heap: RankedMatch[] = [];
  let totalMatches = 0;
  let encounterOrder = 0;

  return {
    add(match) {
      totalMatches += 1;
      const rankedMatch = { match, encounterOrder };
      encounterOrder += 1;
      addToWorstFirstHeap(heap, rankedMatch, maxMatches);
    },
    get retained() {
      return [...heap]
        .sort(compareRankedMatches)
        .map((rankedMatch) => rankedMatch.match);
    },
    get totalMatches() {
      return totalMatches;
    },
  };
}

async function openWorkspaceFile(filePath: string, boundary: string | undefined) {
  if (!boundary) return;
  let handle: import('fs/promises').FileHandle | undefined;
  try {
    const { open } = await import('fs/promises');
    if (!isConfinedPath(filePath, boundary)) return;
    const expected = lstatSync(filePath, { bigint: true });
    if (!expected.isFile()) return;
    handle = await open(filePath, 'r');
    const opened = await handle.stat({ bigint: true });
    if (opened.dev === expected.dev && opened.ino === expected.ino && isConfinedPath(filePath, boundary)) {
      return handle;
    }
  } catch {
    // A file can disappear between discovery and open.
  }
  await handle?.close();
}

async function collectMatchesFromFile(
  target: SessionFile & Partial<WorkspaceTarget>,
  options: {
    query: string;
    caseSensitive: boolean;
    contextChars: number;
    sinceEpoch?: number;
    sessionId?: string;
    allowedSessionIds?: ReadonlySet<string>;
    projectFilter?: string;
    projectRoots?: string[];
    workspace?: WorkspaceScope;
    rejectText?: (text: string) => boolean;
    /** True for a session that must be left out (switched off-record). */
    isLeftOut?: (sessionId: string) => boolean;
    excludeSessionId?: string;
    maskText?: (text: string) => string;
    onMatch: (match: SessionHistoryMatch) => void;
  },
): Promise<void> {
  if (options.excludeSessionId && belongsToSession(target.filePath, options.excludeSessionId)) return;
  const handle = options.workspace ? await openWorkspaceFile(target.filePath, target.workspaceBoundary) : undefined;
  if (options.workspace && !handle) return;
  if (target.sourceType === 'omc-session-summary' && target.filePath.endsWith('.json')) {
    try {
      const text = handle ? await handle.readFile('utf8') : await import('fs/promises').then((fs) => fs.readFile(target.filePath, 'utf-8'));
      const payload = JSON.parse(text);
      const entry = buildSearchableEntry(payload as Record<string, unknown>, target);
      if (!entry) return;
      if (options.workspace && !options.workspace.ownsProject(entry.projectPath)) return;
      if (options.sessionId && entry.sessionId !== options.sessionId) return;
      if (options.allowedSessionIds && !options.allowedSessionIds.has(entry.sessionId)) return;
      if (options.isLeftOut?.(entry.sessionId)) return;
      if (options.excludeSessionId && entry.sessionId === options.excludeSessionId) return;
      if (options.projectRoots && options.projectRoots.length > 0 && !isWithinProject(entry.projectPath, options.projectRoots)) return;
      if (!matchesProjectFilter(entry.projectPath, options.projectFilter)) return;
      const entryEpoch = entry.timestamp ? Date.parse(entry.timestamp) : target.mtimeMs;
      if (options.sinceEpoch && Number.isFinite(entryEpoch) && entryEpoch < options.sinceEpoch) return;

      for (const text of entry.texts) {
        const match = maskedMatch(text, options.query, options.caseSensitive, options.maskText);
        if (!match) continue;
        if (options.rejectText?.(compactWhitespace(match.text))) continue;
        options.onMatch({
          sessionId: entry.sessionId,
          timestamp: entry.timestamp,
          projectPath: entry.projectPath,
          sourcePath: target.filePath,
          sourceType: target.sourceType,
          line: 1,
          role: entry.role,
          entryType: entry.entryType,
          excerpt: createExcerpt(match.text, match.index, options.contextChars),
        });
        break;
      }
    } catch {
      return;
    } finally {
      await handle?.close();
    }
    return;
  }

  // An archived transcript is gzip and is read whole, so a damaged archive throws here, before any line is read.
  const stream = target.sourceType === 'session-archive'
    ? undefined
    : createReadStream(target.filePath, { encoding: 'utf-8', ...(handle ? { fd: handle } : {}) });
  const source = stream ?? Readable.from([gunzipSync(readFileSync(target.filePath))]);
  const reader = createInterface({ input: source, crlfDelay: Infinity });
  let line = 0;

  try {
    for await (const rawLine of reader) {
      line += 1;
      if (!rawLine.trim()) continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawLine) as Record<string, unknown>;
      } catch {
        continue;
      }

      const entry = buildSearchableEntry(parsed, target);
      if (!entry) continue;
      if (options.workspace && !options.workspace.ownsProject(entry.projectPath)) continue;
      if (options.sessionId && entry.sessionId !== options.sessionId) continue;
      if (options.allowedSessionIds && !options.allowedSessionIds.has(entry.sessionId)) continue;
      if (options.isLeftOut?.(entry.sessionId)) continue;
      if (options.excludeSessionId && entry.sessionId === options.excludeSessionId) continue;
      if (options.projectRoots && options.projectRoots.length > 0 && !isWithinProject(entry.projectPath, options.projectRoots)) continue;
      if (!matchesProjectFilter(entry.projectPath, options.projectFilter)) continue;

      const entryEpoch = entry.timestamp ? Date.parse(entry.timestamp) : target.mtimeMs;
      if (options.sinceEpoch && Number.isFinite(entryEpoch) && entryEpoch < options.sinceEpoch) continue;

      for (const text of entry.texts) {
        const match = maskedMatch(text, options.query, options.caseSensitive, options.maskText);
        if (!match) continue;
        if (options.rejectText?.(compactWhitespace(match.text))) continue;
        options.onMatch({
          sessionId: entry.sessionId,
          agentId: entry.agentId,
          timestamp: entry.timestamp,
          projectPath: entry.projectPath,
          sourcePath: target.filePath,
          sourceType: target.sourceType,
          line,
          role: entry.role,
          entryType: entry.entryType,
          excerpt: createExcerpt(match.text, match.index, options.contextChars),
        });
        break;
      }
    }
  } finally {
    reader.close();
    stream?.destroy();
  }
}

/**
 * `rejectText` gets each matched text with its whitespace compacted and drops it when it returns true, before the match counts
 * toward the limit. Only the recall reader passes it, to skip its own recall_search calls and replies.
 */
export async function searchSessionHistory(
  rawOptions: SessionHistorySearchOptions,
  rejectText?: (text: string) => boolean,
): Promise<SessionHistorySearchReport> {
  const query = compactWhitespace(rawOptions.query || '');
  if (!query) {
    throw new Error('Query cannot be empty');
  }

  if (rawOptions.workspaceOnly !== undefined && typeof rawOptions.workspaceOnly !== 'boolean') {
    throw new Error('workspaceOnly must be a boolean');
  }
  if (rawOptions.workspaceOnly && rawOptions.project !== undefined && rawOptions.project !== 'current') {
    throw new Error('Workspace-only search cannot be combined with a project selector other than current');
  }

  if (rawOptions.sessionId) {
    validateSessionId(rawOptions.sessionId);
  }

  const limit = Math.max(1, rawOptions.limit ?? DEFAULT_LIMIT);
  const contextChars = Math.max(20, rawOptions.contextChars ?? DEFAULT_CONTEXT_CHARS);
  const caseSensitive = rawOptions.caseSensitive ?? false;
  const sinceEpoch = parseSinceSpec(rawOptions.since);
  const workspace = rawOptions.workspaceOnly ? resolveWorkspaceScope(rawOptions.workingDirectory) : undefined;
  const workingDirectory = workspace?.root ?? validateWorkingDirectory(rawOptions.workingDirectory);
  const currentProjectRoot = workspace?.root ?? resolveToWorktreeRoot(workingDirectory);
  const scopeMode = workspace ? 'workspace' : buildScopeMode(rawOptions.project);
  const projectFilter = scopeMode === 'project' ? rawOptions.project : undefined;
  const literalWorkingDirectory = rawOptions.workingDirectory ? resolve(trustedDirectory(), rawOptions.workingDirectory) : workingDirectory;

  const currentProjectRoots = workspace ? [workspace.root] : currentProjectRootsOf(currentProjectRoot, literalWorkingDirectory);

  const transcriptProjectRoots = currentProjectRoots.filter((root) => isWithinProject(root, [currentProjectRoot]));

  // Archives lie outside the workspace boundary, so workspace-only search never includes them. Under OMC_MEMORY=1 they are read unless the
  // caller says otherwise, so session_search, recall_search and mem_search find the same sessions.
  const includeArchived = rawOptions.includeArchived ?? memorySwitch('memory', process.env);
  // Under OMC_MEMORY=1 the archives are those of every current project root, the roots mem_search indexes: the main repository and the Claude
  // worktree parent included, as their live transcripts are (buildCurrentProjectTranscriptTargets). So the readers find the same archived sessions.
  const archiveRoots = memorySwitch('memory', process.env) ? currentProjectRoots : transcriptProjectRoots;
  const archiveTargets = includeArchived && !workspace
    ? buildArchiveTargets(scopeMode === 'current' ? archiveRoots : undefined)
    : [];
  const liveTargets = workspace
    ? buildWorkspaceTargets(workspace.root, workspace.transcriptRoots)
    : scopeMode === 'all'
      ? buildAllProjectTargets()
      : [
        ...buildCurrentProjectTargets(currentProjectRoot, transcriptProjectRoots),
        ...(scopeMode === 'project' ? buildAllProjectTargets() : []),
      ];
  // An archive copy of a transcript that is still on disk is the same session: only the live file is searched.
  const liveSessionIds = new Set(liveTargets.map((target) => basename(target.filePath).replace(/\.jsonl$/, '')));
  const candidates = [
    ...liveTargets,
    ...archiveTargets.filter((target) => !liveSessionIds.has(basename(target.filePath).replace(/\.jsonl\.gz$/, ''))),
  ];
  const targets = uniqueSortedTargets(candidates);

  const matchRetainer = createMatchRetainer(limit);
  const leftOut = rawOptions.skipOffRecord ? offRecordChecker() : undefined;
  for (const target of targets) {
    try {
      await collectMatchesFromFile(target, {
        query,
        caseSensitive,
        contextChars,
        sinceEpoch,
        sessionId: rawOptions.sessionId,
        allowedSessionIds: rawOptions.allowedSessionIds,
        projectFilter,
        projectRoots: scopeMode === 'current' ? currentProjectRoots : undefined,
        workspace,
        rejectText,
        isLeftOut: leftOut,
        excludeSessionId: rawOptions.excludeSessionId,
        maskText: rawOptions.maskText,
        onMatch: matchRetainer.add,
      });
    } catch (error) {
      // A damaged archive is skipped; a live transcript that fails still fails the search.
      if (target.sourceType !== 'session-archive') throw error;
    }
  }

  // Under OMC_MEMORY=1 the observer's summaries and the extracts of the project are matches too, also when their transcript is gone: a
  // record belongs to the project by its checkout (projectSummaryRowsOf). A summary of an off-record session is always left out, with or
  // without skipOffRecord: it is kept in the events database and outlives the transcript, so the flag that governs transcripts does not
  // apply to it. Transcripts still follow skipOffRecord (isLeftOut above), as they did before. Same limit. An extract is shown only while
  // the autonomous memory is on for the project, and its excerpt carries the label that it was generated automatically.
  if (scopeMode === 'current' && memorySwitch('memory', process.env)) {
    const { file, rows } = projectSummaryRowsOf(currentProjectRoot, currentProjectRoots, offRecordChecker());
    const extractsOn = autoMemoryEnabled(process.env, currentProjectRoot);
    for (const record of rows) {
      if (rawOptions.sessionId && record.session !== rawOptions.sessionId) continue;
      if (rawOptions.allowedSessionIds && !rawOptions.allowedSessionIds.has(record.session)) continue;
      if (rawOptions.excludeSessionId && record.session === rawOptions.excludeSessionId) continue;
      const pieces: SummaryPiece[] = record.batches.map((batch) => ({
        sourcePath: `${file}#summary:${batch.id}`,
        ts: batch.ts,
        text: [batch.investigated, batch.learned, batch.completed, batch.notes].filter(Boolean).join('\n'),
        label: '',
      }));
      if (extractsOn && record.extract !== '') {
        pieces.push({ sourcePath: `${file}#extract:${record.id}`, ts: record.ts, text: record.extract, label: AUTO_EXTRACT_LABEL });
      }
      for (const piece of pieces) {
        if (sinceEpoch && piece.ts < sinceEpoch) continue;
        const match = maskedMatch(piece.text, query, caseSensitive, rawOptions.maskText);
        if (!match) continue;
        if (rejectText?.(compactWhitespace(match.text))) continue;
        const excerpt = createExcerpt(match.text, match.index, contextChars);
        matchRetainer.add({
          sessionId: record.session,
          timestamp: new Date(piece.ts).toISOString(),
          sourcePath: piece.sourcePath,
          sourceType: 'omc-session-summary',
          line: 1,
          excerpt: piece.label ? `${piece.label} ${excerpt}` : excerpt,
        });
      }
    }
  }

  return {
    query,
    scope: {
      mode: scopeMode,
      project: rawOptions.project,
      workingDirectory: currentProjectRoot,
      since: rawOptions.since,
      caseSensitive,
    },
    searchedFiles: targets.length,
    totalMatches: matchRetainer.totalMatches,
    results: matchRetainer.retained,
  };
}

export {
  buildCurrentProjectTargets,
  buildCurrentProjectTranscriptTargets,
  encodeProjectPath,
  isWithinProject as __testingIsWithinProject,
  parseSinceSpec,
  createMatchRetainer as __testingCreateMatchRetainer,
};
export type {
  SessionHistoryMatch,
  SessionHistorySearchOptions,
  SessionHistorySearchReport,
} from './types.js';
