/**
 * Agent Result Tool
 *
 * MCP tool `agent_result`: the saved final report of a subagent, written by the SubagentStop hook (scripts/lib/agent-result-store.mjs) under
 * state/sessions/<session>/agent-results/<agent_id>.json. Registered only when OMC_AGENT_RESULT=1, in the standalone registry (tool-registry.ts),
 * in the in-process server (omc-tools-server.ts) and in the aggregate `allCustomTools` (index.ts).
 * The server does not know the calling session: a read looks first in the session named by CLAUDE_CODE_SESSION_ID, then in every session of the
 * project, since the server keeps the ids of a session it was started in after /clear.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot, getWorktreeRoot, isSensitiveStateLocation } from '../lib/worktree-paths.js';

const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_ID_PATTERN = /^(?!\.)[A-Za-z0-9._-]{1,200}$/;
const DEFAULT_LIMIT = 4000;
const MAX_LIMIT = 20_000;
// The listing shows the newest results only, so a project with many sessions answers in bounded time.
const LIST_MAX = 50;
const DAMAGED = 'result file is damaged; its text is not shown.';

const agentResultSchema = {
  id: z.string().optional().describe('agent_id of the subagent; omit to list the saved results'),
  session: z.string().optional().describe('Session that holds the result; needed when the id is saved in more than one session other than your own'),
  query: z.string().min(1).optional().describe('Dotted path into the first JSON of the report, e.g. items.0.n; the JSON is the whole text or a ```json block'),
  structured: z.boolean().optional().describe('true: the value the agent yielded through agent_yield (its structured result) instead of the report text; query then reads into that value'),
  offset: z.number().int().min(0).optional().describe('Character to start from (default 0)'),
  limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe('Characters to return (default 4000, at most 20000)'),
};

interface AgentResultReply {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

interface StoredResult {
  agent_type?: unknown;
  completed_at?: unknown;
  text: string;
  bytes: number;
  sha256: string;
  structured?: unknown;
  truncated?: unknown;
  transcript_path?: unknown;
}

const ok = (text: string): AgentResultReply => ({ content: [{ type: 'text', text }] });
const fail = (text: string): AgentResultReply => ({ content: [{ type: 'text', text }], isError: true });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isSessionId = (name: string): boolean => SESSION_ID_PATTERN.test(name);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function resolveResultDirectory(cwd: string): string {
  const workspaceRoot = findWorkspaceRoot(cwd);
  if (workspaceRoot && (process.env.OMC_STATE_DIR || !isSensitiveStateLocation(workspaceRoot))) return workspaceRoot;
  const resolveRoot = process.env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
  return resolveRoot(cwd) ?? cwd;
}

function sessionsRoots(): string[] {
  const cwd = process.cwd();
  const rawCwd = resolve(cwd);
  const normalized = join(getOmcRoot(resolveResultDirectory(cwd)), 'state', 'sessions');
  if (process.env.OMC_STATE_DIR || !getGitTopLevel(rawCwd)) return [normalized];
  const legacy = join(getOmcRoot(rawCwd), 'state', 'sessions');
  return resolve(legacy) === resolve(normalized) ? [normalized] : [normalized, legacy];
}

function resultsDir(root: string, session: string): string {
  return join(root, session, 'agent-results');
}

function sessionNames(root: string): string[] {
  try {
    return readdirSync(root).filter(isSessionId).sort();
  } catch {
    return [];
  }
}

// The result file of an agent in a session, when it is a plain file: a link is not followed.
function resultFile(root: string, session: string, agentId: string): string | undefined {
  const file = join(resultsDir(root, session), `${agentId}.json`);
  try {
    return lstatSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

type Located = { session: string; file: string } | { error: string };

// The session that holds the result: the session named, else the caller's own session, else the one other session that holds the id.
function locate(roots: readonly string[], agentId: string, session: string | undefined, ownSession: string | undefined): Located {
  const findFile = (name: string) => {
    for (const root of roots) {
      const file = resultFile(root, name, agentId);
      if (file) return file;
    }
    return undefined;
  };
  if (session !== undefined) {
    if (!isSessionId(session)) return { error: 'session: not a session id.' };
    const file = findFile(session);
    return file ? { session, file } : { error: `No saved result for ${agentId} in session ${session}.` };
  }
  if (ownSession !== undefined && isSessionId(ownSession)) {
    const file = findFile(ownSession);
    if (file) return { session: ownSession, file };
  }
  const hits: Array<{ session: string; file: string }> = [];
  const names = new Set<string>();
  for (const root of roots) {
    for (const name of sessionNames(root)) names.add(name);
  }
  for (const name of [...names].sort()) {
    if (name === ownSession) continue;
    const file = findFile(name);
    if (file) hits.push({ session: name, file });
  }
  if (hits.length === 0) return { error: `No saved result for ${agentId}.` };
  if (hits.length > 1) {
    return {
      error: `${agentId} is saved in ${hits.length} sessions (${hits.map((h) => h.session).join(', ')}). Pass session to choose one.`,
    };
  }
  return hits[0];
}

type Read = { record: StoredResult } | { error: string };

// The stored text, when the file parses and its byte count and digest match the text it holds.
function readResult(file: string): Read {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return { error: 'result file cannot be read.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: DAMAGED };
  }
  if (!isRecord(parsed) || typeof parsed.text !== 'string' || typeof parsed.bytes !== 'number' || typeof parsed.sha256 !== 'string') {
    return { error: DAMAGED };
  }
  if (Buffer.byteLength(parsed.text, 'utf8') !== parsed.bytes || sha256(parsed.text) !== parsed.sha256) return { error: DAMAGED };
  return { record: parsed as unknown as StoredResult };
}

// The first JSON of a report: the whole text when it is JSON, else the first ```json block that parses.
function firstJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text.trim()) };
  } catch { /* not the whole text */ }
  const fence = /```json[ \t]*\r?\n([\s\S]*?)```/g;
  for (let match = fence.exec(text); match !== null; match = fence.exec(text)) {
    try {
      return { value: JSON.parse(match[1]) };
    } catch { /* next block */ }
  }
  return undefined;
}

const topLevel = (value: unknown): string => {
  if (isRecord(value)) return Object.keys(value).join(', ');
  if (Array.isArray(value)) return `a list of ${value.length} items`;
  return typeof value;
};

// The value at a dotted path; a list is indexed by its position. A missing key or index names the top-level keys instead.
function pick(root: unknown, path: string): { value: unknown } | { error: string } {
  let current = root;
  for (const part of path.split('.')) {
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!/^\d+$/.test(part) || index >= current.length) {
        return { error: `${path}: no item ${part} in a list of ${current.length}.` };
      }
      current = current[index];
    } else if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, part)) {
      current = current[part];
    } else {
      return { error: `${path}: no such field. Top-level keys: ${topLevel(root)}.` };
    }
  }
  return { value: current };
}

// The part of the text that a call gets, then a line that says how much of it there is and where the next call starts.
function page(text: string, offset: number, limit: number): string {
  const start = Math.min(offset, text.length);
  const end = Math.min(text.length, start + limit);
  const footer = end < text.length
    ? `[${end} of ${text.length} chars, next offset ${end}]`
    : `[${end} of ${text.length} chars]`;
  return `${text.slice(start, end)}\n\n${footer}`;
}

// One line per saved result, newest first: id, type, time and size, read from each file (a file that does not parse is named as such).
function listResults(roots: readonly string[], session: string | undefined): string {
  const names = new Set<string>();
  if (session !== undefined) names.add(session);
  else for (const root of roots) for (const name of sessionNames(root)) names.add(name);
  const sessions = [...names].sort();
  const candidates: Array<{ session: string; file: string; agentId: string; mtimeMs: number }> = [];
  const seen = new Set<string>();
  for (const name of sessions) {
    for (const root of roots) {
      const dir = resultsDir(root, name);
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.endsWith('.json')) continue;
        const agentId = entry.slice(0, -'.json'.length);
        if (!AGENT_ID_PATTERN.test(agentId)) continue;
        const identity = `${name}\0${agentId}`;
        if (seen.has(identity)) continue;
        const file = join(dir, entry);
        try {
          const stat = lstatSync(file);
          if (stat.isFile()) {
            seen.add(identity);
            candidates.push({ session: name, file, agentId, mtimeMs: stat.mtimeMs });
          }
        } catch { /* vanished */ }
      }
    }
  }
  if (candidates.length === 0) return 'No saved results.';
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const lines = candidates.slice(0, LIST_MAX).map((c) => {
    let meta: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(c.file, 'utf8'));
      if (isRecord(parsed)) meta = parsed;
    } catch { /* shown below as unreadable */ }
    if (!meta) return `${c.agentId}  session ${c.session}  (unreadable)`;
    return `${c.agentId}  ${String(meta.agent_type ?? 'unknown type')}  ${String(meta.completed_at ?? 'no time')}  ${String(meta.bytes ?? '?')} bytes  session ${c.session}`;
  });
  if (candidates.length > LIST_MAX) lines.push(`… ${candidates.length - LIST_MAX} older results not listed.`);
  return lines.join('\n');
}

async function agentResultHandler(args: unknown): Promise<AgentResultReply> {
  const parsed = z.object(agentResultSchema).safeParse(args ?? {});
  if (!parsed.success) {
    return fail(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; '));
  }
  const { id, session, query, structured = false, offset = 0, limit = DEFAULT_LIMIT } = parsed.data;
  const roots = sessionsRoots();
  if (id === undefined) {
    if (query !== undefined) return fail('query needs id.');
    return ok(listResults(roots, session));
  }
  if (!AGENT_ID_PATTERN.test(id)) return fail('id: 1 to 128 letters, digits, "_" or "-".');

  const located = locate(roots, id, session, process.env.CLAUDE_CODE_SESSION_ID);
  if ('error' in located) return fail(located.error);
  const read = readResult(located.file);
  if ('error' in read) return fail(read.error);

  let text = read.record.text;
  if (structured) {
    if (read.record.structured === undefined) return fail(`${id} yielded no structured result.`);
    text = JSON.stringify(read.record.structured, null, 2);
  }
  if (query !== undefined) {
    const json = firstJson(text);
    if (!json) return fail('No JSON in the report: the text is not JSON and has no ```json block.');
    const picked = pick(json.value, query);
    if ('error' in picked) return fail(picked.error);
    text = typeof picked.value === 'string' ? picked.value : JSON.stringify(picked.value, null, 2);
  }
  const transcript = typeof read.record.transcript_path === 'string' ? read.record.transcript_path : undefined;
  const note = read.record.truncated === true
    ? `\n[The saved text was cut when it was saved${transcript ? `; the transcript is ${transcript}` : ''}.]`
    : '';
  return ok(`${page(text, offset, limit)}${note}`);
}

export const agentResultTool = {
  name: 'agent_result',
  description: 'Saved final report of a subagent, by its agent_id (saved only with OMC_AGENT_RESULT=1). Returns 4000 characters from offset; the footer gives the next offset. Without id, lists the saved results. query reads one field of the JSON in the report; structured: true returns the value the agent yielded through agent_yield instead of the report. A report that came back through SubagentHandback holds only its closing text.',
  schema: agentResultSchema,
  handler: async (args: unknown) => agentResultHandler(args),
};
