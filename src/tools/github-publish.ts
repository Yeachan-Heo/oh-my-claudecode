/**
 * github_publish and github_identity_status, the tools of the `github` opt-in group that write to GitHub. They act as the
 * configured githubIdentity profile (github-identity/profile.ts) on the repository of the working directory's `origin`
 * remote; the input has no repository field. A pull request write first checks that the head commit is the one the
 * caller expects, so a push made after the agent read the pull request is not merged or assigned over.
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
import { secretsEnvironment } from '../notifications/secrets-helper.js';
import { parseRemoteFromCwd } from '../providers/index.js';
import { capToolText, frameUntrusted } from './tool-output.js';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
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
  action: z.enum(ACTIONS).describe('What to do; each action needs only the fields of its own kind'),
  issueNumber: number.optional().describe('create_comment: the issue or pull request number'),
  prNumber: number.optional().describe('add_assignee, ready, merge, request_review, inspect_pr: the pull request number'),
  number: number.optional().describe('edit, close: the issue or pull request number'),
  kind: kind.optional().describe('edit, close: issue or pr'),
  title: z.string().optional().describe('create_issue, edit: the title'),
  body: z.string().optional().describe('create_issue, create_comment, edit: the text'),
  expectedHeadCommit: z
    .string()
    .optional()
    .describe('add_assignee, merge: the head commit id the pull request must still have'),
  assignees: z.array(z.string()).optional().describe('add_assignee: logins to add; existing assignees are kept'),
  reviewers: z.array(z.string()).optional().describe('request_review: logins to ask for a review'),
  method: mergeMethod.optional().describe('merge: merge, squash or rebase'),
};

/** One gh call. Its stderr is the error detail; the token is never in argv, so it cannot appear here. */
async function gh(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync('gh', args, { env, timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER_BYTES });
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

/** owner/name of the origin remote of the working directory. */
function repositoryOfWorkingDirectory(): string {
  const remote = parseRemoteFromCwd();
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

async function githubPublish(args: unknown): Promise<ToolResult> {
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
    const repo = repositoryOfWorkingDirectory();
    const env = identityProcessEnv({ ...identityEnv(profile), GH_REPO: repo });
    const output = await runAction(input, env);
    return { content: [{ type: 'text', text: frameUntrusted(capToolText(output, RESULT_MAX_BYTES), FRAME_META) }] };
  } catch (error) {
    return fail(`github_publish: ${message(error)}`);
  }
}

async function githubIdentityStatus(): Promise<ToolResult> {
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
      lines.push(`bot token: ${secretsEnvironment().OMC_GITHUB_BOT_TOKEN ? 'set' : 'not set'}`);
    }
    if (profile.kind === 'app-installation') {
      lines.push(
        `app: ${profile.appId}, installation ${profile.installationId}`,
        `permissions: ${JSON.stringify(profile.permissions)}`,
        'writes: refused, the app profile reads only',
      );
    }
  }
  const remote = parseRemoteFromCwd();
  lines.push(
    `repository: ${remote?.provider === 'github' ? `${remote.owner}/${remote.repo}` : 'none (origin is not a GitHub remote)'}`,
  );
  return { content: [{ type: 'text', text: lines.join('\n') }] };
}

export const githubPublishTools = [
  {
    name: 'github_publish',
    description:
      'Writes to GitHub as the configured githubIdentity profile, on the repository of the working directory: create an issue, comment, add an assignee, edit, mark ready, merge, close, request review, or inspect a pull request. A pull request write first checks the head commit given as expectedHeadCommit. Needs a pat or oauth profile; a GitHub App profile only reads.',
    schema: publishShape,
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: githubPublish,
  },
  {
    name: 'github_identity_status',
    description:
      'The GitHub identity the github tools act as: the profile, its kind, its gh configuration directory, the repository of the working directory. It never shows a token.',
    schema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
    handler: githubIdentityStatus,
  },
];
