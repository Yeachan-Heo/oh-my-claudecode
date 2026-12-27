/**
 * Session transcripts of the current project as MCP resources (`omc-session://<uuid>`).
 *
 * Behind OMC_SESSION_RESOURCES=1. The host lists these resources after `@` and attaches one without
 * a model call. Only project transcripts are listed or read; the text is the slimmed session (see
 * slim.ts), redacted and capped at 32000 characters.
 */

import { realpathSync, statSync } from 'fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'path';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ErrorCode,
  ListResourcesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { buildCurrentProjectTranscriptTargets, isConfinedPath } from '../features/session-history-search/index.js';
import { readTranscriptEntries, redactSessionText, slimSession, textOf } from '../features/session-history-search/slim.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';

const URI_PREFIX = 'omc-session://';
const SESSION_ID = /^[0-9a-f-]{36}$/;
const LIST_LIMIT = 30;
const NAME_PROMPT_CHARS = 60;
// A name is read from the first 64 KB of a transcript at most, so listing 30 sessions reads a bounded amount.
const NAME_SCAN_CHARS = 64 * 1024;
const MAX_CHARS = 32_000;

interface ProjectSession {
  id: string;
  filePath: string;
  mtimeMs: number;
}

/** A request for a session resource that does not name one of this project's sessions. */
export class SessionResourceError extends Error {}

export function sessionResourcesEnabled(): boolean {
  return process.env.OMC_SESSION_RESOURCES === '1';
}

/** The project root, plus the start directory when it lies inside the root: Claude Code keeps a subdirectory's sessions under its own encoded directory. */
function transcriptRootsOf(projectRoot: string, projectDir?: string): string[] {
  if (!projectDir) return [projectRoot];
  const dir = resolve(projectDir);
  const rel = relative(projectRoot, dir);
  const inside = rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
  return inside ? [projectRoot, dir] : [projectRoot];
}

/** The newest transcripts of the given roots, one per session id, newest first. */
function projectSessions(projectRoot: string, transcriptRoots: string[]): ProjectSession[] {
  const byId = new Map<string, ProjectSession>();
  for (const target of buildCurrentProjectTranscriptTargets(projectRoot, transcriptRoots)) {
    if (target.sourceType !== 'project-transcript' || !target.filePath.endsWith('.jsonl')) continue;
    const id = basename(target.filePath, '.jsonl');
    if (!SESSION_ID.test(id)) continue;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(target.filePath).mtimeMs;
    } catch {
      continue;
    }
    const current = byId.get(id);
    if (!current || mtimeMs > current.mtimeMs) byId.set(id, { id, filePath: target.filePath, mtimeMs });
  }
  return [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * The session's ai-title, or else the start of its first prompt; redacted before it is cut. Only the first
 * NAME_SCAN_CHARS characters of the transcript are read, so an ai-title further in is not used.
 */
async function sessionName(filePath: string): Promise<string | undefined> {
  let prompt: string | undefined;
  for await (const entry of readTranscriptEntries(filePath, NAME_SCAN_CHARS)) {
    if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') {
      const title = entry.aiTitle.replace(/\s+/g, ' ').trim();
      if (title) return redactSessionText(title);
    }
    if (prompt === undefined && entry.type === 'user' && entry.isMeta !== true && entry.isSidechain !== true) {
      const text = textOf(entry).replace(/\s+/g, ' ').trim();
      if (text) prompt = redactSessionText(text).slice(0, NAME_PROMPT_CHARS);
    }
  }
  return prompt;
}

/** A transcript is read only when its real path stays inside its own project directory. */
export function isConfinedTranscript(filePath: string): boolean {
  const projectsDir = join(getClaudeConfigDir(), 'projects');
  const projectDir = join(projectsDir, relative(projectsDir, filePath).split(sep)[0]);
  try {
    return isConfinedPath(filePath, realpathSync(projectDir));
  } catch {
    return false;
  }
}

/**
 * The resources of this project's newest sessions, named by their title or first prompt. `projectDir` is the directory
 * Claude Code was started in (CLAUDE_PROJECT_DIR); its sessions are listed too when it is inside `projectRoot`.
 */
export async function listSessionResources(
  projectRoot: string,
  projectDir?: string,
): Promise<{ uri: string; name: string; mimeType: string }[]> {
  const resources: { uri: string; name: string; mimeType: string }[] = [];
  for (const session of projectSessions(projectRoot, transcriptRootsOf(projectRoot, projectDir)).slice(0, LIST_LIMIT)) {
    resources.push({
      uri: `${URI_PREFIX}${session.id}`,
      name: (await sessionName(session.filePath)) ?? session.id,
      mimeType: 'text/plain',
    });
  }
  return resources;
}

/** The slimmed text of one session of this project, under a header that names it. Throws SessionResourceError. */
export async function readSessionResource(projectRoot: string, uri: string, projectDir?: string): Promise<string> {
  const id = uri.startsWith(URI_PREFIX) ? uri.slice(URI_PREFIX.length) : '';
  if (!SESSION_ID.test(id)) {
    throw new SessionResourceError(`Not a session resource URI: ${uri}`);
  }
  const session = projectSessions(projectRoot, transcriptRootsOf(projectRoot, projectDir))
    .find((candidate) => candidate.id === id);
  if (!session || !isConfinedTranscript(session.filePath)) {
    throw new SessionResourceError(`Session not found in this project: ${id}`);
  }
  const name = (await sessionName(session.filePath)) ?? id;
  const header = `--- Referenced session "${name}" (slimmed, read-only) ---\n`;
  const body = await slimSession(session.filePath, MAX_CHARS - header.length);
  return header + body;
}

/** Registers the SDK 1.x list and read handlers. Call only when `resources` was declared in the capabilities. */
export function registerSessionResources(server: Server, projectRoot: string, projectDir?: string): void {
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: await listSessionResources(projectRoot, projectDir),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    try {
      const text = await readSessionResource(projectRoot, uri, projectDir);
      return { contents: [{ uri, mimeType: 'text/plain', text }] };
    } catch (error) {
      if (error instanceof SessionResourceError) {
        throw new McpError(ErrorCode.InvalidParams, error.message);
      }
      throw error;
    }
  });
}
