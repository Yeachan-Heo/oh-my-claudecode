/**
 * Lists importable sessions for the current directory. Listing only: the user picks one and imports it by path,
 * which always goes through the document. Codex rollouts are found under the Codex home; Claude Code transcripts
 * come from the history search's project targets. Codex discovery is adapted from gajae-code (MIT),
 * packages/coding-agent/src/session-import/service.ts (importCodexSessions).
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from 'fs';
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
}

/** The Codex home: `CODEX_HOME`, else `~/.codex` (as the MCP registry resolves it). */
export function codexHomeDirectory(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

const HEAD_BYTES = 64 * 1024;

/** The session_meta record of a rollout, read from its first 64 KiB. */
function readSessionMeta(path: string): { id: string; cwd: string } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    const firstLine = buffer.subarray(0, read).toString('utf8').split('\n')[0] ?? '';
    const record = JSON.parse(firstLine) as { type?: unknown; payload?: { id?: unknown; cwd?: unknown } };
    if (record.type !== 'session_meta' || typeof record.payload?.cwd !== 'string') return undefined;
    return { id: typeof record.payload.id === 'string' ? record.payload.id : parse(path).name, cwd: record.payload.cwd };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function rolloutFiles(directory: string): string[] {
  const files: string[] = [];
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...rolloutFiles(path));
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) files.push(path);
  }
  return files;
}

/** Codex rollouts under `<codexHome>/sessions` whose session cwd is `cwd`, newest first. */
export function discoverCodexSessions(cwd: string, codexHome: string = codexHomeDirectory()): DiscoveredSession[] {
  const current = resolve(cwd);
  const found: Array<DiscoveredSession & { mtime: number }> = [];
  for (const path of rolloutFiles(join(codexHome, 'sessions'))) {
    const meta = readSessionMeta(path);
    if (!meta || resolve(meta.cwd) !== current) continue;
    const mtime = statSync(path).mtimeMs;
    found.push({ path, sessionId: meta.id, cwd: meta.cwd, modified: new Date(mtime).toISOString(), mtime });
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
