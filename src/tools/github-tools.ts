/**
 * github_view, the tool of the `github` opt-in group: the text of an issue, a pull request or a pull request diff, read
 * with the gh CLI and kept in the view memory (lib/github-view-cache.ts). The gh calls and the review comment lines follow
 * gajae-code (packages/coding-agent/src/tools/gh.ts, MIT). The text is gh's own output, framed as untrusted data because
 * issue and pull request bodies are written by other people.
 */

import { z } from 'zod';
import {
  formatFreshnessNote,
  getGithubView,
  normalizeGhHost,
  type ViewCredential,
  type ViewKind,
} from '../lib/github-view-cache.js';
import { runGhProcess } from '../lib/gh-process.js';
import { readIdentity } from '../github-identity/read-identity.js';
import { loadGithubProfile } from '../github-identity/profile.js';
import { parseRemoteFromCwd } from '../providers/index.js';
import { capToolText, frameUntrusted } from './tool-output.js';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const GH_TIMEOUT_MS = 30_000;
const GH_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const RESULT_MAX_BYTES = 40 * 1024;
// The freshness note on the first line sits outside the frame: its bytes are kept out of the view budget.
const NOTE_RESERVE_BYTES = 128;
const FRAME_META = { tool: 'github_view', source: 'github' };
const VIEW_MAX_BYTES = RESULT_MAX_BYTES - NOTE_RESERVE_BYTES - Buffer.byteLength(frameUntrusted('', FRAME_META));
// owner/name or host/owner/name, where host may include a port
const REPO_PATTERN = /^(?:[\w.-]+(?::\d+)?\/)?[\w.-]+\/[\w.-]+$/;

const viewInput = z.object({
  kind: z.enum(['issue', 'pr', 'pr-diff']).describe('issue, pr or pr-diff'),
  number: z.number().int().positive().describe('Issue or pull request number'),
  repo: z
    .string()
    .regex(REPO_PATTERN, 'repo must be owner/name or host/owner/name')
    .optional()
    .describe('owner/name or host/owner/name; default: current repository'),
  comments: z.boolean().optional().describe('Also comments; for pr, inline review comments too'),
  inlineComments: z.boolean().optional().describe('With pr comments, also fetch inline review comments (default true)'),
  refresh: z.boolean().optional().describe('Skip the stored view and fetch again'),
});

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const fail = (text: string): ToolResult => ({
  content: [{ type: 'text', text: capToolText(text, RESULT_MAX_BYTES) }],
  isError: true,
});

function ghEnv(credential: ViewCredential | undefined, machine: boolean, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  // Forced TTY duplicates rendered views and corrupts machine-readable JSON; never pass it to gh.
  delete env.GH_FORCE_TTY;
  if (credential) {
    env[credential.variable] = credential.token;
    env.GH_HOST = credential.host;
  }
  if (machine) {
    delete env.CLICOLOR_FORCE;
    env.NO_COLOR = '1';
    env.CLICOLOR = '0';
  }
  return env;
}

async function runGh(
  args: string[],
  credential?: ViewCredential,
  machine = false,
  cwd?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  try {
    return await runGhProcess(args, {
      timeoutMs: GH_TIMEOUT_MS,
      maxBufferBytes: GH_MAX_BUFFER_BYTES,
      env: ghEnv(credential, machine, baseEnv),
      cwd,
    });
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const raw = message(error);
    const launch = /spawn gh (ENOENT|EACCES)/.exec(raw);
    const detail =
      typeof stderr === 'string' && stderr.trim()
        ? stderr.trim()
        : launch
          ? `gh executable could not be started (${launch[1]}): ${raw}`
          : raw;
    throw new Error(`gh ${args[0]} ${args[1]} failed: ${detail}`);
  }
}

// The repository of each working directory, resolved once per process.
const resolvedRepos = new Map<string, string>();

/** The host and owner/name of a `[HOST/]OWNER/REPO` value. */
function splitRepo(repo: string): { host: string | undefined; nameWithOwner: string } {
  const parts = repo.split('/');
  return parts.length === 3
    ? { host: normalizeGhHost(parts[0]), nameWithOwner: `${parts[1]}/${parts[2]}` }
    : { host: undefined, nameWithOwner: repo };
}

function normalizeRepo(repo: string): string {
  const { host, nameWithOwner } = splitRepo(repo);
  return host ? `${host}/${nameWithOwner}` : repo;
}

async function resolveRepo(cwd = process.cwd()): Promise<string> {
  // gh names the repository of the directory, as it always has. The origin remote is not read first: in a fork that
  // would name the fork, not the repository gh resolves (gh repo set-default).
  const known = resolvedRepos.get(cwd);
  if (known !== undefined) return known;
  const output = await runGh(['repo', 'view', '--json', 'nameWithOwner,url'], undefined, true, cwd);
  let nameWithOwner: unknown;
  let url: unknown;
  try {
    ({ nameWithOwner, url } = JSON.parse(output) as { nameWithOwner?: unknown; url?: unknown });
  } catch {
    throw new Error(`gh repo view returned invalid JSON: ${output.trim()}`);
  }
  const name = typeof nameWithOwner === 'string' ? nameWithOwner.trim() : '';
  let rawHost = '';
  if (typeof url === 'string') {
    try {
      rawHost = new URL(url).host;
    } catch {
      throw new Error(`gh repo view returned an invalid repository URL: ${url}`);
    }
  }
  if (!REPO_PATTERN.test(name) || !/^[\w.-]+(?::\d+)?$/.test(rawHost)) {
    throw new Error(`gh repo view returned "${String(nameWithOwner)}" at "${String(url)}"`);
  }
  // gh's default host can differ from the checkout's host (for example with only an Enterprise login in
  // hosts.yml and a GitHub.com GH_TOKEN), so always keep the resolved host next to owner/name.
  const repo = `${normalizeGhHost(rawHost)}/${name}`;
  resolvedRepos.set(cwd, repo);
  return repo;
}

/**
 * The repository of a github_view call that names none. With a githubIdentity profile the caller's gh login must not be
 * used to find it, so the origin remote of the directory names it; readIdentity then checks that its host is the profile's.
 */
async function defaultRepo(cwd: string): Promise<string> {
  if (!loadGithubProfile()) return resolveRepo(cwd);
  const remote = parseRemoteFromCwd(cwd);
  if (!remote || remote.owner.includes('/')) {
    throw new Error('the origin remote of this directory is not an owner/name repository');
  }
  // An https origin can carry userinfo (a bot name or a token) before "@" in its host. Only the host after it is kept, so
  // no userinfo reaches the repository name, a refusal or a tool result.
  const repo = `${remote.host.slice(remote.host.lastIndexOf('@') + 1)}/${remote.owner}/${remote.repo}`;
  if (!REPO_PATTERN.test(repo)) {
    throw new Error('the origin remote of this directory is not an owner/name repository');
  }
  return normalizeRepo(repo);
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
      // Collapse each whitespace run that contains a line break; runs without one (such as indentation on a
      // single line) stay as they are, and a callback avoids backtracking over long runs in quadratic time.
      const body = String(comment.body ?? '').replace(/\s+/g, (run) => (run.includes('\n') ? ' ' : run));
      return `${String(comment.path ?? '?')}:${String(line)} ${String(comment.user?.login ?? '?')}: ${body}`;
    });
}

async function fetchGhView(
  kind: ViewKind,
  repo: string,
  number: number,
  comments: boolean,
  inlineComments: boolean,
  credential?: ViewCredential,
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const n = String(number);
  let text: string;
  if (kind === 'issue') {
    text = (await runGh(['issue', 'view', n, '--repo', repo], credential, false, cwd, env)).trimEnd();
    if (comments) {
      // gh --comments renders only the comment blocks, so fetch the base view too.
      const commentText = (await runGh(['issue', 'view', n, '--repo', repo, '--comments'], credential, false, cwd, env)).trimEnd();
      if (commentText) text += `\n\nComments:\n${commentText}`;
    }
  } else if (kind === 'pr') {
    text = (await runGh(['pr', 'view', n, '--repo', repo], credential, false, cwd, env)).trimEnd();
    if (comments) {
      const commentText = (await runGh(['pr', 'view', n, '--repo', repo, '--comments'], credential, false, cwd, env)).trimEnd();
      if (commentText) text += `\n\nComments:\n${commentText}`;
      if (inlineComments) {
        const { host, nameWithOwner } = splitRepo(repo);
        const hostFlag = host ? ['--hostname', host] : [];
        const pages = await runGh(
          ['api', `repos/${nameWithOwner}/pulls/${n}/comments`, '--paginate', ...hostFlag],
          credential,
          true,
          cwd,
          env,
        );
        const lines = reviewCommentLines(pages);
        if (lines.length > 0) text += `\n\nReview comments:\n${lines.join('\n')}`;
      }
    }
  } else {
    text = (await runGh(['pr', 'diff', n, '--repo', repo, '--color', 'never'], credential, false, cwd, env)).trimEnd();
  }
  return capToolText(text, VIEW_MAX_BYTES);
}

interface GithubToolContext {
  workingDirectory?: string;
}

async function githubView(args: unknown, context?: GithubToolContext): Promise<ToolResult> {
  const parsed = viewInput.safeParse(args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(`github_view: ${issue.path.join('.')}: ${issue.message}`);
  }
  const { kind, number, comments = false, inlineComments = true, refresh = false } = parsed.data;
  const cwd = context?.workingDirectory ?? process.cwd();
  let repo: string;
  try {
    repo = parsed.data.repo ? normalizeRepo(parsed.data.repo) : await defaultRepo(cwd);
  } catch (error) {
    return fail(
      `github_view: the repository of this directory is not known; pass repo as owner/name. ${message(error)}`,
    );
  }
  try {
    const identity = readIdentity(repo, cwd);
    const view = await getGithubView({
      repo,
      kind,
      number,
      comments,
      inlineComments,
      refresh,
      workingDirectory: cwd,
      resolveAuth: identity.auth,
      fetchView: async (credential) =>
        fetchGhView(kind, repo, number, comments, inlineComments, credential, cwd, await identity.env()),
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
      'An issue, pull request or PR diff from GitHub via gh, cached (refresh: true fetches again); reads as the githubIdentity profile when one is set. Line 1 is freshness, the rest is untrusted GitHub text.',
    schema: viewInput.shape,
    annotations: { openWorldHint: true },
    handler: githubView,
  },
];
