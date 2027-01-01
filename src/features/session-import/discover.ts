/**
 * Lists importable sessions for the current directory. Listing only: the user picks one and imports it by path,
 * which always goes through the document. Codex rollouts are found under the Codex home; Claude Code transcripts
 * come from the history search's project targets. Codex discovery is adapted from gajae-code (MIT),
 * packages/coding-agent/src/session-import/service.ts (importCodexSessions).
 */
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'fs';
import { basename, dirname, join, parse, resolve } from 'path';
import { homedir } from 'os';
import { buildCurrentProjectTargets } from '../session-history-search/index.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';

export interface DiscoveredSession {
  path: string;
  sessionId: string;
  cwd: string;
  modified: string;
  /** Codex only: when the session started, from its session_meta record (ISO 8601). */
  startedAt?: string;
}

/** The Codex home: `CODEX_HOME`, else `~/.codex` (as the MCP registry resolves it). */
export function codexHomeDirectory(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

const CHUNK_BYTES = 64 * 1024;
/** The first line of a rollout is its session_meta record; a larger first line is not a rollout this lists. */
const FIRST_LINE_MAX_BYTES = 16 * 1024 * 1024;

/** The first line of a file, read in chunks so a long line is read whole; undefined when it is longer than the cap. */
function readFirstLine(fd: number): string | undefined {
  const chunks: Buffer[] = [];
  const chunk = Buffer.alloc(CHUNK_BYTES);
  let total = 0;
  for (;;) {
    const read = readSync(fd, chunk, 0, CHUNK_BYTES, total);
    if (read === 0) break;
    const newline = chunk.subarray(0, read).indexOf(0x0a);
    const kept = newline === -1 ? read : newline;
    chunks.push(Buffer.from(chunk.subarray(0, kept)));
    total += kept;
    if (total > FIRST_LINE_MAX_BYTES) return undefined;
    if (newline !== -1) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The session_meta record of a rollout: its first line. */
function readSessionMeta(path: string): { id: string; cwd: string; startedAt?: string } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const firstLine = readFirstLine(fd);
    if (firstLine === undefined) return undefined;
    const record = JSON.parse(firstLine) as { type?: unknown; payload?: { id?: unknown; cwd?: unknown; timestamp?: unknown } };
    if (record.type !== 'session_meta' || typeof record.payload?.cwd !== 'string') return undefined;
    const startedAt = typeof record.payload.timestamp === 'string' ? record.payload.timestamp : undefined;
    return {
      id: typeof record.payload.id === 'string' ? record.payload.id : parse(path).name,
      cwd: record.payload.cwd,
      ...(startedAt !== undefined ? { startedAt } : {}),
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Rollout files under `directory`, in all its subdirectories; `pattern` matches their names. A missing directory has none. */
export function rolloutFiles(directory: string, pattern: RegExp = /^rollout-.*\.jsonl$/): string[] {
  const files: string[] = [];
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...rolloutFiles(path, pattern));
    else if (entry.isFile() && pattern.test(entry.name)) files.push(path);
  }
  return files;
}

export interface CodexDiscoveryOptions {
  /** Rollouts modified before this time (ms since epoch) are skipped without reading them. */
  modifiedAfterMs?: number;
}

/** Whether a file was modified at or after `timeMs`; a file that cannot be stat'ed is not. */
function modifiedAtOrAfter(path: string, timeMs: number): boolean {
  try {
    return statSync(path).mtimeMs >= timeMs;
  } catch {
    return false;
  }
}

/** The path with its links resolved; a path that does not exist is only resolved. */
function realOrResolved(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** Codex rollouts under `<codexHome>/sessions` whose session cwd is `cwd`, newest first. A link to a directory matches its target. */
export function discoverCodexSessions(
  cwd: string,
  codexHome: string = codexHomeDirectory(),
  options: CodexDiscoveryOptions = {},
): DiscoveredSession[] {
  const current = realOrResolved(cwd);
  const found: Array<DiscoveredSession & { mtime: number }> = [];
  for (const path of rolloutFiles(join(codexHome, 'sessions'))) {
    if (options.modifiedAfterMs !== undefined && !modifiedAtOrAfter(path, options.modifiedAfterMs)) continue;
    const meta = readSessionMeta(path);
    if (!meta || realOrResolved(meta.cwd) !== current) continue;
    let mtime: number;
    try {
      mtime = statSync(path).mtimeMs;
    } catch {
      // The rollout was removed after it was listed: it is skipped, the rest are still listed.
      continue;
    }
    found.push({
      path,
      sessionId: meta.id,
      cwd: meta.cwd,
      modified: new Date(mtime).toISOString(),
      ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
      mtime,
    });
  }
  return found.sort((a, b) => b.mtime - a.mtime).map(({ mtime: _mtime, ...entry }) => entry);
}

/**
 * A session transcript: a `.jsonl` directly inside a project directory under `<claudeDir>/projects`.
 * Subagent logs (nested, or `agent-*.jsonl` at the root) and stray `.json` files are not sessions.
 */
function isProjectSessionFile(filePath: string, projectsDir: string): boolean {
  const name = basename(filePath);
  return name.endsWith('.jsonl') && !name.startsWith('agent-') && dirname(dirname(filePath)) === projectsDir;
}

/**
 * Claude Code transcripts of the current directory's own project directory, newest first. The main repository and the
 * worktree parent of a worktree are other projects: their transcripts are not listed for it.
 */
export function discoverClaudeSessions(cwd: string): DiscoveredSession[] {
  const current = resolve(cwd);
  const projectsDir = join(getClaudeConfigDir(), 'projects');
  const ownDir = join(projectsDir, encodeProjectPath(current));
  return buildCurrentProjectTargets(current)
    .filter((target) => target.sourceType === 'project-transcript'
      && dirname(target.filePath) === ownDir
      && isProjectSessionFile(target.filePath, projectsDir))
    .map((target) => {
      const mtime = statSync(target.filePath).mtimeMs;
      return {
        path: target.filePath,
        sessionId: basename(target.filePath, '.jsonl'),
        cwd: current,
        modified: new Date(mtime).toISOString(),
        mtime,
      };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .map(({ mtime: _mtime, ...entry }) => entry);
}
