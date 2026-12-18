/**
 * The read operations of gitlab_view: a merge request, its diff, an issue, the project, and a file at a ref. Each one
 * returns plain text built from the GitLab API reply; the caller caps and frames it.
 */

import { glabJson, projectEndpoint, type GitlabTarget } from './glab.js';

interface MergeRequest {
  iid?: number;
  title?: string;
  state?: string;
  source_branch?: string;
  target_branch?: string;
  web_url?: string;
  author?: { username?: string };
  description?: string | null;
}

interface Issue {
  iid?: number;
  title?: string;
  state?: string;
  web_url?: string;
  description?: string | null;
}

interface Project {
  path_with_namespace?: string;
  default_branch?: string;
  visibility?: string;
  web_url?: string;
  description?: string | null;
}

interface RepositoryFile {
  encoding?: string;
  content?: string;
}

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

function requireIid(iid: number | undefined, op: string): number {
  if (iid === undefined) throw new Error(`iid is required for ${op}`);
  return iid;
}

export async function fetchMergeRequest(target: GitlabTarget, iid: number): Promise<string> {
  const mr = await glabJson<MergeRequest>(target, `${projectEndpoint(target.project)}/merge_requests/${iid}`);
  return [
    `!${text(mr.iid)} ${text(mr.title)} [${text(mr.state)}]`,
    `${text(mr.source_branch)} -> ${text(mr.target_branch)}`,
    `author: ${text(mr.author?.username)}`,
    `url: ${text(mr.web_url)}`,
    '',
    text(mr.description),
  ].join('\n');
}

export async function fetchMergeRequestDiff(target: GitlabTarget, iid: number): Promise<string> {
  const reply = await glabJson<{ changes?: Array<{ old_path?: string; new_path?: string; diff?: string }> }>(
    target,
    `${projectEndpoint(target.project)}/merge_requests/${iid}/changes`,
  );
  return (reply.changes ?? [])
    .map((change) => `--- a/${text(change.old_path)}\n+++ b/${text(change.new_path)}\n${text(change.diff)}`)
    .join('\n');
}

export async function fetchIssue(target: GitlabTarget, iid: number): Promise<string> {
  const issue = await glabJson<Issue>(target, `${projectEndpoint(target.project)}/issues/${iid}`);
  return [
    `#${text(issue.iid)} ${text(issue.title)} [${text(issue.state)}]`,
    `url: ${text(issue.web_url)}`,
    '',
    text(issue.description),
  ].join('\n');
}

export async function fetchProject(target: GitlabTarget): Promise<string> {
  const project = await glabJson<Project>(target, projectEndpoint(target.project));
  return [
    text(project.path_with_namespace),
    `default branch: ${text(project.default_branch)}`,
    `visibility: ${text(project.visibility)}`,
    `url: ${text(project.web_url)}`,
    '',
    text(project.description),
  ].join('\n');
}

/** A file at a ref (HEAD by default). GitLab returns the content base64-encoded. */
export async function fetchFile(target: GitlabTarget, path: string, ref: string): Promise<string> {
  const file = await glabJson<RepositoryFile>(
    target,
    `${projectEndpoint(target.project)}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`,
  );
  const content = text(file.content);
  return file.encoding === 'base64' ? Buffer.from(content, 'base64').toString('utf8') : content;
}

/** The text of one read operation. The operations that need a number or a path refuse a request without it. */
export async function viewText(
  op: 'mr' | 'mr_diff' | 'issue' | 'repo' | 'file',
  target: GitlabTarget,
  input: { iid?: number; path?: string; ref?: string },
): Promise<string> {
  switch (op) {
    case 'mr':
      return fetchMergeRequest(target, requireIid(input.iid, op));
    case 'mr_diff':
      return fetchMergeRequestDiff(target, requireIid(input.iid, op));
    case 'issue':
      return fetchIssue(target, requireIid(input.iid, op));
    case 'repo':
      return fetchProject(target);
    case 'file':
      if (input.path === undefined) throw new Error('path is required for file');
      return fetchFile(target, input.path, input.ref ?? 'HEAD');
  }
}
