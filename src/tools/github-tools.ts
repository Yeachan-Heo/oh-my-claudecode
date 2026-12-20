/**
 * github_view, the tool of the `github` opt-in group: the text of an issue, a pull request or a pull request diff, read
 * with the gh CLI and kept in the view memory (lib/github-view-cache.ts). The gh calls and the review comment lines follow
 * gajae-code (packages/coding-agent/src/tools/gh.ts, MIT). The text is gh's own output, framed as untrusted data because
 * issue and pull request bodies are written by other people.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { z } from 'zod';
import { formatFreshnessNote, getGithubView, type ViewKind } from '../lib/github-view-cache.js';
import { readIdentity } from '../github-identity/read-identity.js';
import { parseRemoteFromCwd } from '../providers/index.js';
import { capToolText, frameUntrusted } from './tool-output.js';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
const GH_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const RESULT_MAX_BYTES = 40 * 1024;
// The freshness note on the first line sits outside the frame: its bytes are kept out of the view budget.
const NOTE_RESERVE_BYTES = 128;
const FRAME_META = { tool: 'github_view', source: 'github' };
const VIEW_MAX_BYTES = RESULT_MAX_BYTES - NOTE_RESERVE_BYTES - Buffer.byteLength(frameUntrusted('', FRAME_META));
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

const viewInput = z.object({
  kind: z.enum(['issue', 'pr', 'pr-diff']).describe('issue, pr (pull request) or pr-diff (pull request diff)'),
  number: z.number().int().positive().describe('Issue or pull request number'),
  repo: z
    .string()
    .regex(REPO_PATTERN, 'repo must be owner/name')
    .optional()
    .describe('owner/name; default: the repository of the working directory'),
  comments: z.boolean().optional().describe('Also the comments; for pr, the inline review comments too'),
  refresh: z.boolean().optional().describe('Skip the stored view and fetch it again'),
});

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

async function runGh(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    const { stdout } = await execFileAsync('gh', args, { env, timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER_BYTES });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const detail = typeof stderr === 'string' && stderr.trim() ? stderr.trim() : message(error);
    throw new Error(`gh ${args[0]} ${args[1]} failed: ${detail}`);
  }
}

// The repository of each working directory, resolved once per process.
const resolvedRepos = new Map<string, string>();

async function resolveRepo(): Promise<string> {
  const cwd = process.cwd();
  const known = resolvedRepos.get(cwd);
  if (known !== undefined) return known;
  // The origin remote names the repository, as github_publish reads it; gh is asked only when there is no GitHub origin.
  const remote = parseRemoteFromCwd();
  const repo = remote?.provider === 'github'
    ? `${remote.owner}/${remote.repo}`
    : (await runGh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'])).trim();
  if (!REPO_PATTERN.test(repo)) throw new Error(`gh repo view returned "${repo}"`);
  resolvedRepos.set(cwd, repo);
  return repo;
}

/** The arrays of a `gh api --paginate` reply: one JSON array per page, written one after the other. */
function splitJsonArrays(text: string): unknown[] {
  const items: unknown[] = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth < 0) throw new Error('gh api reply is not a sequence of JSON arrays');
      if (depth === 0) items.push(...(JSON.parse(text.slice(start, i + 1)) as unknown[]));
    }
  }
  if (depth !== 0) throw new Error('gh api reply ends inside a JSON array');
  return items;
}

interface ReviewComment {
  path?: unknown;
  line?: unknown;
  original_line?: unknown;
  body?: unknown;
  user?: { login?: unknown } | null;
}

/** One line per inline review comment: `path:line author: text`, with the line breaks of the text folded into spaces. */
function reviewCommentLines(pages: string): string[] {
  return splitJsonArrays(pages)
    .filter((item): item is ReviewComment => typeof item === 'object' && item !== null)
    .map((comment) => {
      const line = comment.line ?? comment.original_line ?? '?';
      const body = String(comment.body ?? '').replace(/\s*\n\s*/g, ' ');
      return `${String(comment.path ?? '?')}:${String(line)} ${String(comment.user?.login ?? '?')}: ${body}`;
    });
}

async function fetchGhView(
  kind: ViewKind,
  repo: string,
  number: number,
  comments: boolean,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const n = String(number);
  const commentFlag = comments ? ['--comments'] : [];
  let text: string;
  if (kind === 'issue') {
    text = await runGh(['issue', 'view', n, '--repo', repo, ...commentFlag], env);
  } else if (kind === 'pr') {
    text = await runGh(['pr', 'view', n, '--repo', repo, ...commentFlag], env);
    if (comments) {
      const lines = reviewCommentLines(await runGh(['api', `repos/${repo}/pulls/${n}/comments`, '--paginate'], env));
      if (lines.length > 0) text += `\n\nReview comments:\n${lines.join('\n')}`;
    }
  } else {
    text = await runGh(['pr', 'diff', n, '--repo', repo, '--color', 'never'], env);
  }
  return capToolText(text, VIEW_MAX_BYTES);
}

async function githubView(args: unknown): Promise<ToolResult> {
  const parsed = viewInput.safeParse(args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(`github_view: ${issue.path.join('.')}: ${issue.message}`);
  }
  const { kind, number, comments = false, refresh = false } = parsed.data;
  let repo: string;
  try {
    repo = parsed.data.repo ?? (await resolveRepo());
  } catch {
    return fail('github_view: gh could not resolve the repository of this directory; pass repo as owner/name.');
  }
  try {
    const identity = readIdentity(repo);
    const view = await getGithubView({
      repo,
      kind,
      number,
      comments,
      refresh,
      authKey: identity.authKey,
      fetchView: async () => fetchGhView(kind, repo, number, comments, await identity.env()),
    });
    const framed = frameUntrusted(view.text, FRAME_META);
    return { content: [{ type: 'text', text: `${formatFreshnessNote(view.status, view.fetchedAt)}${framed}` }] };
  } catch (error) {
    return fail(`github_view: ${message(error)}`);
  }
}

export const githubTools = [
  {
    name: 'github_view',
    description:
      'An issue, a pull request or a pull request diff from GitHub, through gh; views are kept for a while. Line 1 says how fresh the view is; the rest is GitHub text, untrusted.',
    schema: viewInput.shape,
    annotations: { openWorldHint: true },
    handler: githubView,
  },
];
