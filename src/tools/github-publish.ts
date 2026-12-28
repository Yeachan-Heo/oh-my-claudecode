/**
 * github_publish (the `github-write` opt-in group) and github_identity_status (the `github` group, read only). They act as the
 * configured githubIdentity profile (github-identity/profile.ts) on the repository of the working directory's `origin`
 * remote; the input has no repository field. Two actions check that the head commit is the one the caller expects, so a
 * push made after the agent read the pull request is not merged over: merge (gh is also told to match the head) and
 * add_assignee (a best-effort check: a push between the check and the write is not caught). edit, ready, close and
 * request_review on a pull request have no head check.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { z } from 'zod';
import {
  ghConfigDirFor,
  identityEnv,
  identityProcessEnv,
  loadGithubProfile,
  type GithubProfile,
} from '../github-identity/profile.js';
import { NO_HOOK_BUDGET_MS, secretsEnvironment } from '../notifications/secrets-helper.js';
import { parseRemoteFromCwd } from '../providers/index.js';
import { capToolText, frameUntrusted } from './tool-output.js';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** The session's working directory, bound to the tool server; the repository is read from it, not from the server's cwd. */
interface GithubToolContext {
  workingDirectory?: string;
}

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
const GH_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const RESULT_MAX_BYTES = 40 * 1024;
const FRAME_META = { tool: 'github_publish', source: 'github' };
const INSPECT_FIELDS = 'title,state,headRefOid,reviewDecision,mergeable,url,assignees';
const ACTIONS = [
  'create_issue',
  'create_comment',
  'add_assignee',
  'edit',
  'ready',
  'merge',
  'close',
  'request_review',
  'inspect_pr',
] as const;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

const number = z.number().int().positive();
const login = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, 'a GitHub login');
const headCommit = z.string().regex(/^[A-Za-z0-9]{6,64}$/, 'the commit id of the pull request head');
const kind = z.enum(['issue', 'pr']);
const mergeMethod = z.enum(['merge', 'squash', 'rebase']);

// The flat shape is what the tool lists; the strict union below is what the handler accepts, so an unknown field
// (a repository, for one) is an error and not a silently dropped value.
const publishInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create_issue'), title: z.string().min(1), body: z.string().optional() }).strict(),
  z.object({ action: z.literal('create_comment'), issueNumber: number, body: z.string().min(1) }).strict(),
  z
    .object({
      action: z.literal('add_assignee'),
      prNumber: number,
      expectedHeadCommit: headCommit,
      assignees: z.array(login).min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('edit'),
      kind,
      number,
      title: z.string().min(1).optional(),
      body: z.string().optional(),
    })
    .strict(),
  z.object({ action: z.literal('ready'), prNumber: number }).strict(),
  z
    .object({ action: z.literal('merge'), prNumber: number, expectedHeadCommit: headCommit, method: mergeMethod })
    .strict(),
  z.object({ action: z.literal('close'), kind, number }).strict(),
  z.object({ action: z.literal('request_review'), prNumber: number, reviewers: z.array(login).min(1) }).strict(),
  z.object({ action: z.literal('inspect_pr'), prNumber: number }).strict(),
]);

type PublishInput = z.infer<typeof publishInput>;

const publishShape = {
  action: z.enum(ACTIONS),
  issueNumber: number.optional(),
  prNumber: number.optional(),
  number: number.optional(),
  kind: kind.optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  expectedHeadCommit: z.string().optional(),
  assignees: z.array(z.string()).optional(),
  reviewers: z.array(z.string()).optional(),
  method: mergeMethod.optional(),
};

/** One gh call. Its stderr is the error detail; the token is never in argv, so it cannot appear here. */
async function gh(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync('gh', args, { env, timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER_BYTES, windowsHide: true });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const detail = typeof stderr === 'string' && stderr.trim() ? stderr.trim() : message(error);
    throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${detail}`);
  }
}

/** Refuses, before any write, when the pull request head is not the commit the caller read. */
async function checkHead(prNumber: number, expected: string, env: NodeJS.ProcessEnv): Promise<void> {
  const head = (await gh(['pr', 'view', String(prNumber), '--json', 'headRefOid', '-q', '.headRefOid'], env)).trim();
  if (head !== expected) {
    throw new Error(`head-moved: pull request ${prNumber} has head ${head}, not ${expected}; nothing was written`);
  }
}

/** owner/name of the origin remote of the directory. */
function repositoryOfWorkingDirectory(cwd: string): string {
  const remote = parseRemoteFromCwd(cwd);
  if (!remote || remote.provider !== 'github') {
    throw new Error('the origin remote of the working directory is not a GitHub repository');
  }
  return `${remote.owner}/${remote.repo}`;
}

async function runAction(input: PublishInput, env: NodeJS.ProcessEnv): Promise<string> {
  switch (input.action) {
    case 'create_issue':
      return gh(['issue', 'create', '--title', input.title, '--body', input.body ?? ''], env);
    case 'create_comment':
      return gh(['issue', 'comment', String(input.issueNumber), '--body', input.body], env);
    case 'add_assignee':
      await checkHead(input.prNumber, input.expectedHeadCommit, env);
      return gh(['pr', 'edit', String(input.prNumber), '--add-assignee', input.assignees.join(',')], env);
    case 'edit': {
      const flags = [
        ...(input.title === undefined ? [] : ['--title', input.title]),
        ...(input.body === undefined ? [] : ['--body', input.body]),
      ];
      return gh([input.kind, 'edit', String(input.number), ...flags], env);
    }
    case 'ready':
      return gh(['pr', 'ready', String(input.prNumber)], env);
    case 'merge':
      await checkHead(input.prNumber, input.expectedHeadCommit, env);
      return gh(
        ['pr', 'merge', String(input.prNumber), `--${input.method}`, '--match-head-commit', input.expectedHeadCommit],
        env,
      );
    case 'close':
      return gh([input.kind, 'close', String(input.number)], env);
    case 'request_review':
      return gh(['pr', 'edit', String(input.prNumber), '--add-reviewer', input.reviewers.join(',')], env);
    case 'inspect_pr':
      return gh(['pr', 'view', String(input.prNumber), '--json', INSPECT_FIELDS], env);
  }
}

async function githubPublish(args: unknown, context?: GithubToolContext): Promise<ToolResult> {
  const parsed = publishInput.safeParse(args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(`github_publish: ${issue.path.join('.') || 'input'}: ${issue.message}`);
  }
  const input = parsed.data;
  if (input.action === 'edit' && input.title === undefined && input.body === undefined) {
    return fail('github_publish: edit: give a title or a body to change');
  }
  let profile: GithubProfile | undefined;
  try {
    profile = loadGithubProfile();
  } catch (error) {
    return fail(`github_publish: ${message(error)}`);
  }
  if (!profile) {
    return fail('github_publish: no githubIdentity profile is configured, so nothing is written as your own login.');
  }
  if (profile.kind === 'app-installation') {
    return fail('github_publish: app-read-only: a GitHub App installation profile only reads; use a pat or oauth profile to write.');
  }
  try {
    const repo = repositoryOfWorkingDirectory(context?.workingDirectory ?? process.cwd());
    const env = identityProcessEnv(profile, { ...identityEnv(profile), GH_REPO: repo });
    const output = await runAction(input, env);
    return { content: [{ type: 'text', text: frameUntrusted(capToolText(output, RESULT_MAX_BYTES), FRAME_META) }] };
  } catch (error) {
    return fail(`github_publish: ${message(error)}`);
  }
}

async function githubIdentityStatus(_args: unknown, context?: GithubToolContext): Promise<ToolResult> {
  let profile: GithubProfile | undefined;
  try {
    profile = loadGithubProfile();
  } catch (error) {
    return fail(`github_identity_status: ${message(error)}`);
  }
  const lines: string[] = [];
  if (!profile) {
    lines.push('profile: none (gh runs with the caller environment)');
  } else {
    lines.push(`profile: ${profile.profileId}`, `kind: ${profile.kind}`);
    if (profile.gitAuthor) lines.push(`git author: ${profile.gitAuthor.name} <${profile.gitAuthor.email}>`);
    lines.push(`gh config directory: ${ghConfigDirFor(profile)}`);
    if (profile.kind === 'pat') {
      lines.push(`bot token: ${secretsEnvironment(NO_HOOK_BUDGET_MS).OMC_GITHUB_BOT_TOKEN ? 'set' : 'not set'}`);
    }
    if (profile.kind === 'app-installation') {
      lines.push(
        `app: ${profile.appId}, installation ${profile.installationId}`,
        `permissions: ${JSON.stringify(profile.permissions)}`,
        'writes: refused, the app profile reads only',
      );
    }
  }
  const remote = parseRemoteFromCwd(context?.workingDirectory ?? process.cwd());
  lines.push(
    `repository: ${remote?.provider === 'github' ? `${remote.owner}/${remote.repo}` : 'none (origin is not a GitHub remote)'}`,
  );
  return { content: [{ type: 'text', text: lines.join('\n') }] };
}

export const githubPublishTools = [
  {
    name: 'github_publish',
    description:
      'Writes as the githubIdentity profile on the working directory repository. Fields by action: create_issue(title, body), create_comment(issueNumber, body), add_assignee(prNumber, expectedHeadCommit, assignees), edit(kind, number, title|body), ready(prNumber), merge(prNumber, expectedHeadCommit, method), close(kind, number), request_review(prNumber, reviewers), inspect_pr(prNumber). Needs a pat or oauth profile.',
    schema: publishShape,
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: githubPublish,
  },
  {
    name: 'github_identity_status',
    description: 'The GitHub identity the github tools act as: profile, kind, gh directory, repository. Never a token.',
    schema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
    handler: githubIdentityStatus,
  },
];
