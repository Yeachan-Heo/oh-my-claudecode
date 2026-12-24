/**
 * The write operations of gitlab_write: merge requests, their notes and discussions, jobs, the CI lint, and the worktrees
 * of merge requests. Bodies go to glab on stdin, never into an argument list. Merge request creation passes --push=false
 * and --yes, as the GitLab tool documented in oh-my-pi does (docs/tools/gitlab.md, MIT); the code is written here.
 */

import { glabJson, projectEndpoint, runProcess, type GitlabTarget } from './glab.js';
import { checkoutMergeRequest, pushMergeRequest } from './worktree.js';

export const WRITE_OPS = [
  'mr_create',
  'mr_update',
  'mr_note',
  'mr_discussion_resolve',
  'job_retry',
  'ci_lint',
  'mr_checkout',
  'mr_push',
] as const;

export type WriteOp = (typeof WRITE_OPS)[number];

export interface WriteInput {
  iid?: number;
  title?: string;
  body?: string;
  source_branch?: string;
  target_branch?: string;
  draft?: boolean;
  discussion_id?: string;
  path?: string;
  line?: number;
  old_line?: number;
  internal?: boolean;
  resolved?: boolean;
  job_id?: number;
}

/** A discussion is named by the first characters of its id, at least this many. */
const DISCUSSION_PREFIX_MIN = 8;

function required<T>(value: T | undefined, name: string, op: string): T {
  if (value === undefined) throw new Error(`${name} is required for ${op}`);
  return value;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The project as glab takes it with --repo: host-qualified, so glab uses the host of the request. */
function repoArg(target: GitlabTarget): string {
  return `${target.host}/${target.project}`;
}

/** The id of a discussion of a merge request, found by the prefix the caller gives; the prefix must match only one. */
async function discussionId(target: GitlabTarget, iid: number, prefix: string): Promise<string> {
  if (prefix.length < DISCUSSION_PREFIX_MIN) {
    throw new Error(`discussion_id must have at least ${DISCUSSION_PREFIX_MIN} characters`);
  }
  // The discussions come 100 to a page; a page shorter than that is the last one.
  const ids: string[] = [];
  for (let page = 1; ; page++) {
    const discussions = await glabJson<Array<{ id: string }>>(
      target,
      `${projectEndpoint(target.project)}/merge_requests/${iid}/discussions?per_page=100&page=${page}`,
    );
    ids.push(...discussions.map((discussion) => discussion.id));
    if (discussions.length < 100) break;
  }
  const matches = ids.filter((id) => id.startsWith(prefix));
  if (matches.length === 0) throw new Error(`no discussion of merge request ${iid} starts with ${prefix}`);
  if (matches.length > 1) throw new Error(`more than one discussion starts with ${prefix}; give more characters`);
  return matches[0];
}

/** Sets the description of a merge request through the API; the text goes to stdin as JSON. */
async function setDescription(target: GitlabTarget, iid: number, description: string): Promise<void> {
  await glabJson(target, `${projectEndpoint(target.project)}/merge_requests/${iid}`, { method: 'PUT', body: { description } });
}

/**
 * The number of the merge request that glab created: the last merge request URL in its output, which must be in the target
 * project. Anything else is refused, so that the description never goes to another merge request.
 */
function createdIid(output: string, target: GitlabTarget): number {
  const urls = Array.from(output.matchAll(/https?:\/\/[^\s/]+\/(\S+?)\/-\/merge_requests\/(\d+)/g));
  const last = urls[urls.length - 1];
  if (last === undefined) {
    throw new Error(`${output}\nmerge request created, but its description is not set: glab printed no merge request URL; do not create it again`);
  }
  if (last[1].toLowerCase() !== target.project.toLowerCase()) {
    throw new Error(
      `${output}\nmerge request !${last[2]} (${last[0]}) was created, but its description is not set: its URL is not in ${target.project}; do not create it again`,
    );
  }
  return Number(last[2]);
}

/**
 * Creates the merge request with glab, then sets its description through the API: glab releases before 1.115.0 have no
 * --description-file flag. When the description cannot be set, the error names the merge request and its URL, so that the
 * caller finishes it with mr_update instead of creating it again.
 */
async function createMergeRequest(target: GitlabTarget, input: WriteInput): Promise<string> {
  const args = ['mr', 'create', '--push=false', '--yes', '--repo', repoArg(target)];
  args.push('--title', required(input.title, 'title', 'mr_create'));
  if (input.source_branch !== undefined) args.push('--source-branch', input.source_branch);
  if (input.target_branch !== undefined) args.push('--target-branch', input.target_branch);
  if (input.draft === true) args.push('--draft');
  const output = (await runProcess('glab', args)).trim();
  if (input.body === undefined) return output;
  const iid = createdIid(output, target);
  try {
    await setDescription(target, iid, input.body);
  } catch (error) {
    throw new Error(
      `${output}\nmerge request ${iid} was created, but its description is not set: ${message(error)}; set it with mr_update (iid ${iid}, body) and do not create it again`,
    );
  }
  return output;
}

async function updateMergeRequest(target: GitlabTarget, input: WriteInput): Promise<string> {
  const iid = required(input.iid, 'iid', 'mr_update');
  const flags: string[] = [];
  if (input.title !== undefined) flags.push('--title', input.title);
  if (input.target_branch !== undefined) flags.push('--target-branch', input.target_branch);
  if (input.draft === true) flags.push('--draft');
  else if (input.draft === false) flags.push('--ready');
  if (flags.length === 0 && input.body === undefined) {
    throw new Error('nothing to update: give title, target_branch, draft or body');
  }
  const output =
    flags.length === 0
      ? ''
      : (await runProcess('glab', ['mr', 'update', String(iid), '--yes', '--repo', repoArg(target), ...flags])).trim();
  if (input.body !== undefined) {
    try {
      await setDescription(target, iid, input.body);
    } catch (error) {
      const others = flags.length > 0 ? 'its other fields are already updated, ' : '';
      throw new Error(`merge request ${iid}: ${others}the description is not set: ${message(error)}`);
    }
  }
  return output || `merge request ${iid} updated`;
}

/**
 * A note: a reply to a discussion (by its id prefix), a comment on a line of the diff (path with line or old_line), or a
 * general note. `internal` marks a general note as internal.
 */
async function addNote(target: GitlabTarget, input: WriteInput): Promise<string> {
  const iid = required(input.iid, 'iid', 'mr_note');
  const body = required(input.body, 'body', 'mr_note');
  if (input.path === undefined && (input.line !== undefined || input.old_line !== undefined)) {
    throw new Error('line and old_line name a line of a file: give the path too, or drop them for a general note');
  }
  if (input.path !== undefined && input.discussion_id !== undefined) {
    throw new Error('path cannot be set on a reply to a discussion: a reply has no position in the diff');
  }
  const base = `${projectEndpoint(target.project)}/merge_requests/${iid}`;
  if (input.discussion_id !== undefined) {
    // The reply endpoint takes no internal flag, so GitLab would publish the reply: it is refused before anything is sent.
    if (input.internal === true) {
      throw new Error('internal cannot be set on a reply to a discussion: GitLab would publish it; post a general note with internal instead');
    }
    const id = await discussionId(target, iid, input.discussion_id);
    const reply = await glabJson<{ id: number }>(target, `${base}/discussions/${id}/notes`, {
      method: 'POST',
      body: { body },
    });
    return `note ${reply.id} added to discussion ${id.slice(0, 8)}`;
  }
  if (input.path !== undefined) {
    if (input.line === undefined && input.old_line === undefined) {
      throw new Error('line or old_line is required for a comment on a diff');
    }
    if (input.internal === true) throw new Error('internal applies only to general notes, not to diff comments');
    const mr = await glabJson<{ diff_refs?: { base_sha: string; start_sha: string; head_sha: string } }>(target, base);
    if (mr.diff_refs === undefined) throw new Error('the merge request has no diff refs yet');
    const position = {
      position_type: 'text',
      base_sha: mr.diff_refs.base_sha,
      start_sha: mr.diff_refs.start_sha,
      head_sha: mr.diff_refs.head_sha,
      old_path: input.path,
      new_path: input.path,
      ...(input.line !== undefined ? { new_line: input.line } : {}),
      ...(input.old_line !== undefined ? { old_line: input.old_line } : {}),
    };
    const discussion = await glabJson<{ id: string }>(target, `${base}/discussions`, { method: 'POST', body: { body, position } });
    return `discussion ${discussion.id.slice(0, 8)} created on ${input.path}`;
  }
  const note = await glabJson<{ id: number }>(target, `${base}/notes`, {
    method: 'POST',
    body: input.internal === true ? { body, internal: true } : { body },
  });
  return `note ${note.id} created`;
}

async function resolveDiscussion(target: GitlabTarget, input: WriteInput): Promise<string> {
  const iid = required(input.iid, 'iid', 'mr_discussion_resolve');
  const prefix = required(input.discussion_id, 'discussion_id', 'mr_discussion_resolve');
  const id = await discussionId(target, iid, prefix);
  const resolved = input.resolved ?? true;
  await glabJson(target, `${projectEndpoint(target.project)}/merge_requests/${iid}/discussions/${id}`, {
    method: 'PUT',
    body: { resolved },
  });
  return `discussion ${id.slice(0, 8)} ${resolved ? 'resolved' : 'reopened'}`;
}

async function retryJob(target: GitlabTarget, input: WriteInput): Promise<string> {
  const job = required(input.job_id, 'job_id', 'job_retry');
  const reply = await glabJson<{ name?: string; status?: string }>(target, `${projectEndpoint(target.project)}/jobs/${job}/retry`, {
    method: 'POST',
  });
  return `job ${job} ${reply.name ?? ''} is ${reply.status ?? 'queued'}`;
}

/** The CI lint of a configuration: valid or not, with its errors and warnings. */
async function lintCi(target: GitlabTarget, input: WriteInput): Promise<string> {
  const content = required(input.body, 'body', 'ci_lint');
  const reply = await glabJson<{ valid?: boolean; errors?: string[]; warnings?: string[] }>(
    target,
    `${projectEndpoint(target.project)}/ci/lint`,
    { method: 'POST', body: { content } },
  );
  return [`valid: ${reply.valid === true}`, ...(reply.errors ?? []), ...(reply.warnings ?? []).map((w) => `warning: ${w}`)].join('\n');
}

/** The text of one write operation. */
export async function writeText(op: WriteOp, target: GitlabTarget, input: WriteInput): Promise<string> {
  switch (op) {
    case 'mr_create':
      return createMergeRequest(target, input);
    case 'mr_update':
      return updateMergeRequest(target, input);
    case 'mr_note':
      return addNote(target, input);
    case 'mr_discussion_resolve':
      return resolveDiscussion(target, input);
    case 'job_retry':
      return retryJob(target, input);
    case 'ci_lint':
      return lintCi(target, input);
    case 'mr_checkout':
      return checkoutMergeRequest(target, required(input.iid, 'iid', op));
    case 'mr_push':
      return pushMergeRequest(target, required(input.iid, 'iid', op));
  }
}
