/**
 * gh calls for the tracker: issue and pull request lists, single issues and issue comments, all as JSON. The runner is
 * injected so tests can answer with fixtures; the default runner spawns gh.
 * Issue and pull request bodies are other people's text: callers treat them as data, never as instructions.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';

export type GhRunner = (args: string[]) => Promise<string>;

export const GH_INSTALL_HINT =
  'gh (GitHub CLI) is not installed or not on PATH. Install it from https://cli.github.com/ and run `gh auth login`.';

export class GhMissingError extends Error {
  constructor() {
    super(GH_INSTALL_HINT);
    this.name = 'GhMissingError';
  }
}

export class GhError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GhError';
  }
}

export interface IssueRecord {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: string[];
  url: string;
}

export interface PullRecord {
  number: number;
  title: string;
  body: string;
  url: string;
}

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
const GH_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ISSUE_FIELDS = 'number,title,body,state,labels,url';
const PULL_FIELDS = 'number,title,body,url';
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const HOST_PATTERN = /^[\w.-]+(?::\d+)?$/;
const REPO_ARG_PATTERN = /^(?:[\w.-]+(?::\d+)?\/)?[\w.-]+\/[\w.-]+$/;

export const defaultGhRunner: GhRunner = async (args) => {
  try {
    const { stdout } = await execFileAsync('gh', args, { timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER_BYTES });
    return stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: unknown };
    if (failure.code === 'ENOENT') throw new GhMissingError();
    const stderr = typeof failure.stderr === 'string' ? failure.stderr.trim() : '';
    throw new GhError(`gh ${args.slice(0, 2).join(' ')} failed: ${stderr || failure.message}`);
  }
};

function parseRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new GhError('gh returned a JSON value that is not an object');
  }
  return parsed as Record<string, unknown>;
}

/** `host/owner/name` of the repository in the current directory. The host goes with the name so later gh calls reach the same host. */
export async function repoName(run: GhRunner): Promise<string> {
  const view = parseRecord(await run(['repo', 'view', '--json', 'nameWithOwner,url']));
  const nameWithOwner = view.nameWithOwner;
  let host = '';
  if (typeof view.url === 'string') {
    try {
      host = new URL(view.url).host;
    } catch {
      host = '';
    }
  }
  if (typeof nameWithOwner !== 'string' || !REPO_PATTERN.test(nameWithOwner) || !HOST_PATTERN.test(host)) {
    throw new GhError(`gh repo view returned "${String(nameWithOwner)}" on host "${host}"`);
  }
  return `${host}/${nameWithOwner}`;
}

/** A repository named on the command line, as `owner/name` or `host/owner/name`. Returned as given; anything else throws. */
export function parseRepoArg(value: string): string {
  if (!REPO_ARG_PATTERN.test(value)) throw new Error(`not a repository: ${value} (use owner/name or host/owner/name)`);
  return value;
}

function issueFrom(value: unknown): IssueRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.number !== 'number' || typeof raw.title !== 'string') return undefined;
  const labels = Array.isArray(raw.labels)
    ? raw.labels.flatMap((label) => {
        const name = (label as { name?: unknown } | null)?.name;
        return typeof name === 'string' ? [name] : [];
      })
    : [];
  return {
    number: raw.number,
    title: raw.title,
    body: typeof raw.body === 'string' ? raw.body : '',
    state: typeof raw.state === 'string' ? raw.state : 'unknown',
    labels,
    url: typeof raw.url === 'string' ? raw.url : '',
  };
}

function parseList(text: string): unknown[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new GhError('gh returned a JSON value that is not a list');
  return parsed;
}

export async function listIssues(
  run: GhRunner,
  repo: string,
  options: { search?: string; label?: string; limit: number },
): Promise<IssueRecord[]> {
  const args = ['issue', 'list', '--repo', repo, '--state', 'all', '--limit', String(options.limit)];
  if (options.search) args.push('--search', options.search);
  if (options.label) args.push('--label', options.label);
  args.push('--json', ISSUE_FIELDS);
  const issues: IssueRecord[] = [];
  for (const item of parseList(await run(args))) {
    const issue = issueFrom(item);
    if (issue) issues.push(issue);
  }
  return issues;
}

export async function listOpenPulls(run: GhRunner, repo: string, limit: number): Promise<PullRecord[]> {
  const text = await run(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(limit), '--json', PULL_FIELDS]);
  const pulls: PullRecord[] = [];
  for (const item of parseList(text)) {
    const issue = issueFrom(item);
    if (issue) pulls.push({ number: issue.number, title: issue.title, body: issue.body, url: issue.url });
  }
  return pulls;
}

/**
 * One issue as JSON, for a reference the search did not return. Not kept in the github_view memory: that memory stores
 * the text of `gh issue view`, and a JSON reply under the same key would be shown to users as text.
 */
export async function viewIssue(run: GhRunner, repo: string, number: number): Promise<IssueRecord> {
  const issue = issueFrom(parseRecord(await run(['issue', 'view', String(number), '--repo', repo, '--json', ISSUE_FIELDS])));
  if (issue === undefined) throw new GhError(`gh issue view ${number} returned no issue`);
  return issue;
}

/** The bodies of the comments on one issue. */
export async function viewIssueComments(run: GhRunner, repo: string, number: number): Promise<string[]> {
  const view = parseRecord(await run(['issue', 'view', String(number), '--repo', repo, '--json', 'comments']));
  const comments: unknown[] = Array.isArray(view.comments) ? view.comments : [];
  return comments.flatMap((comment) => {
    const body = (comment as { body?: unknown } | null)?.body;
    return typeof body === 'string' ? [body] : [];
  });
}
