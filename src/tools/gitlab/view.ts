/**
 * The read operations of gitlab_view: merge requests, their diffs and discussions, issues, the project, files at a ref,
 * pipelines with a watch that waits for them, job traces, and search. Each one returns plain text built from the GitLab
 * API reply; the caller caps and frames it.
 */

import { redactTokens } from '../../notifications/redact.js';
import { glabApi, glabJson, glabPages, listIncomplete, projectEndpoint, type GitlabTarget } from './glab.js';
import { keepTail, saveJobTrace } from './trace.js';

export type ViewOp =
  | 'mr'
  | 'mr_diff'
  | 'issue'
  | 'repo'
  | 'file'
  | 'mr_discussions'
  | 'pipeline_list'
  | 'pipeline_view'
  | 'pipeline_watch'
  | 'job_log'
  | 'search_mrs'
  | 'search_issues'
  | 'search_code'
  | 'search_commits'
  | 'search_projects';

export interface ViewInput {
  iid?: number;
  path?: string;
  ref?: string;
  pipeline_id?: number;
  job_id?: number;
  query?: string;
  timeout_s?: number;
  include_system?: boolean;
}

/** The time the watch reads and waits on; the tests put a fake one in place. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** pipeline_watch waits this long when timeout_s is not given, then answers with done:false if the pipeline runs on. */
export const DEFAULT_WATCH_SEC = 100;
const WATCH_POLL_MS = 10_000;
// A pipeline that stops in one of these states is done; manual waits for a person, so it is not polled further.
const DONE_STATUSES = new Set(['success', 'failed', 'canceled', 'skipped', 'manual']);
/** The most bytes of a job log answer, the frame included. */
export const JOB_LOG_MAX_BYTES = 24 * 1024;
/** Room for the path line of a saved trace and for the untrusted frame around the answer. */
const TRACE_FRAME_RESERVE_BYTES = 512;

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

interface Pipeline {
  id: number;
  status?: string;
  ref?: string;
  sha?: string;
  created_at?: string;
}

interface Job {
  id?: number;
  name?: string;
  stage?: string;
  status?: string;
}

/** A trigger job: `downstream_pipeline` is the pipeline it started, or null when it started none. */
interface Bridge extends Job {
  downstream_pipeline?: { id?: number; project_id?: number; status?: string } | null;
}

interface Note {
  body?: string | null;
  system?: boolean;
  author?: { username?: string };
}

interface Discussion {
  id: string;
  notes?: Note[];
  position?: { new_path?: string; new_line?: number | null; old_line?: number | null };
}

interface SearchItem {
  iid?: number;
  title?: string;
  state?: string;
  path?: string;
  startline?: number;
  data?: string;
  short_id?: string;
  author_name?: string;
  path_with_namespace?: string;
  web_url?: string;
}

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value));
/** A text in one line: the line breaks of a note or a snippet become spaces. */
const oneLine = (value: unknown): string => text(value).replace(/\s*\n\s*/g, ' ');

/** The text of a list, with a line saying so when the list limit cut it short. */
const withListNote = (body: string, complete: boolean, what: string): string =>
  complete ? body : [listIncomplete(what), body].filter((part) => part !== '').join('\n');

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

interface Change {
  old_path?: string;
  new_path?: string;
  diff?: string;
  too_large?: boolean;
  collapsed?: boolean;
}

/** The changes of a merge request. A file that GitLab leaves out (too large, or collapsed) is named without its text. */
export async function fetchMergeRequestDiff(target: GitlabTarget, iid: number): Promise<string> {
  const reply = await glabJson<{ overflow?: boolean; changes?: Change[] }>(
    target,
    `${projectEndpoint(target.project)}/merge_requests/${iid}/changes`,
  );
  const changes = reply.changes ?? [];
  // The warnings and the names of the files GitLab leaves out come first: the cap of the caller keeps the start of the answer.
  const omitted = changes.filter((change) => change.too_large === true || change.collapsed === true).map((change) => text(change.new_path));
  const notes = [
    ...(reply.overflow === true
      ? ['diff incomplete: GitLab diff limits were reached, so these changes may not be all of them']
      : []),
    ...(omitted.length > 0 ? [`diff not shown for ${omitted.length} file(s): ${omitted.join(', ')}`] : []),
  ];
  const sections = changes.map((change) => {
    const header = `--- a/${text(change.old_path)}\n+++ b/${text(change.new_path)}`;
    if (change.too_large === true) return `${header}\n[diff not shown: too large for GitLab]`;
    if (change.collapsed === true) return `${header}\n[diff not shown: collapsed by GitLab]`;
    return `${header}\n${text(change.diff)}`;
  });
  return [...notes, ...sections].join('\n');
}

/** The discussions of a merge request. System notes (changes made by GitLab) are left out unless asked for. */
export async function fetchMergeRequestDiscussions(
  target: GitlabTarget,
  iid: number,
  includeSystem: boolean,
): Promise<string> {
  const discussions = await glabPages<Discussion>(target, `${projectEndpoint(target.project)}/merge_requests/${iid}/discussions`);
  const lines: string[] = [];
  for (const discussion of discussions.items) {
    const notes = (discussion.notes ?? []).filter((note) => includeSystem || note.system !== true);
    if (notes.length === 0) continue;
    const where = discussion.position ? ` ${text(discussion.position.new_path)}:${text(discussion.position.new_line ?? discussion.position.old_line)}` : '';
    lines.push(`[${discussion.id.slice(0, 8)}]${where}`);
    for (const note of notes) lines.push(`  ${text(note.author?.username)}: ${oneLine(note.body)}`);
  }
  return withListNote(lines.join('\n'), discussions.complete, 'discussions');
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

function pipelineLine(pipeline: Pipeline): string {
  return `#${pipeline.id} [${text(pipeline.status)}] ${text(pipeline.ref)} ${text(pipeline.sha).slice(0, 8)} ${text(pipeline.created_at)}`;
}

/** A job line. The job_id is printed, because job_log reads a job by it; a job without an id is printed without one. */
function jobLine(job: Job): string {
  const id = job.id === undefined ? '' : ` (job_id ${job.id})`;
  return `  ${text(job.stage)}/${text(job.name)} ${text(job.status)}${id}`;
}

/**
 * A trigger job line. Its own job_id is left out, because job_log cannot read it; the pipeline it started is printed with
 * the pipeline_id, the project and the host that pipeline_view takes. The project number and the pipeline id belong to the
 * GitLab server of the request, so the host is the host of the request.
 */
function bridgeLine(bridge: Bridge, host: string): string {
  const head = `  ${text(bridge.stage)}/${text(bridge.name)} ${text(bridge.status)}`;
  const downstream = bridge.downstream_pipeline;
  if (downstream?.id === undefined) return `${head} (no downstream pipeline)`;
  const parts = [`downstream pipeline_id ${downstream.id}`];
  if (downstream.project_id !== undefined) parts.push(`project ${downstream.project_id}`);
  parts.push(`host ${host}`);
  if (downstream.status !== undefined) parts.push(downstream.status);
  return `${head} (${parts.join(', ')})`;
}

export async function fetchPipelineList(target: GitlabTarget): Promise<string> {
  const pipelines = await glabJson<Pipeline[]>(target, `${projectEndpoint(target.project)}/pipelines?per_page=20`);
  return pipelines.map(pipelineLine).join('\n');
}

/** The pipeline of a merge request: its newest one, unless a pipeline id is named. */
async function pipelineId(target: GitlabTarget, input: ViewInput): Promise<number> {
  if (input.pipeline_id !== undefined) return input.pipeline_id;
  if (input.iid === undefined) throw new Error('pipeline_id, or iid of the merge request, is required');
  const pipelines = await glabJson<Array<{ id: number }>>(
    target,
    `${projectEndpoint(target.project)}/merge_requests/${input.iid}/pipelines?per_page=1`,
  );
  if (pipelines.length === 0) throw new Error(`merge request ${input.iid} has no pipeline`);
  return pipelines[0].id;
}

/** A job line; a job with an id names it, the id that job_log takes. */
function jobLine(job: Job): string {
  const line = `  ${text(job.stage)}/${text(job.name)} ${text(job.status)}`;
  return typeof job.id === 'number' ? `${line} (job_id ${job.id})` : line;
}

/** A trigger job line: its downstream pipeline's id and project, which pipeline_view takes. No job_id: job_log does not take it. */
function bridgeLine(bridge: Bridge): string {
  const line = `  ${text(bridge.stage)}/${text(bridge.name)} ${text(bridge.status)}`;
  const downstream = bridge.downstream_pipeline;
  if (!downstream) return `${line} (no downstream pipeline)`;
  const parts = [
    typeof downstream.id === 'number' ? `downstream pipeline_id ${downstream.id}` : 'downstream pipeline',
  ];
  if (typeof downstream.project_id === 'number') parts.push(`project ${downstream.project_id}`);
  if (downstream.status) parts.push(downstream.status);
  return `${line} (${parts.join(', ')})`;
}

/** The status and the text of a pipeline: its jobs and its trigger (bridge) jobs, every job whatever its allow_failure. */
async function pipelineState(target: GitlabTarget, id: number): Promise<{ status: string; text: string }> {
  const base = `${projectEndpoint(target.project)}/pipelines/${id}`;
  const pipeline = await glabJson<Pipeline>(target, base);
  const jobs = await glabPages<Job>(target, `${base}/jobs`);
  const bridges = await glabPages<Bridge>(target, `${base}/bridges`);
  const status = text(pipeline.status);
  const warnings = jobs.complete && bridges.complete ? [] : [listIncomplete('jobs and bridges')];
  const lines = [...warnings, pipelineLine(pipeline)];
  for (const job of jobs.items) lines.push(jobLine(job));
  for (const bridge of bridges.items) lines.push(bridgeLine(bridge, target.host));
  return { status, text: lines.join('\n') };
}

export async function fetchPipelineView(target: GitlabTarget, input: ViewInput): Promise<string> {
  const id = await pipelineId(target, input);
  return (await pipelineState(target, id)).text;
}

/**
 * Waits for the pipeline until it is done or the timeout passes. The answer starts with `done:true` or `done:false`;
 * with done:false the pipeline still runs at the timeout, and the caller may watch it again.
 */
export async function watchPipeline(target: GitlabTarget, input: ViewInput, clock: Clock): Promise<string> {
  const id = await pipelineId(target, input);
  const deadline = clock.now() + (input.timeout_s ?? DEFAULT_WATCH_SEC) * 1000;
  for (;;) {
    const state = await pipelineState(target, id);
    if (DONE_STATUSES.has(state.status)) return `done:true\n${state.text}`;
    const remaining = deadline - clock.now();
    if (remaining <= 0) return `done:false (the pipeline is still ${state.status} at the timeout)\n${state.text}`;
    await clock.sleep(Math.min(WATCH_POLL_MS, remaining));
  }
}

/**
 * The end of a job trace, redacted. The whole trace is kept in a file, whose path is the first line of the answer; the
 * answer itself stays within JOB_LOG_MAX_BYTES with the frame the caller adds.
 */
export async function fetchJobLog(target: GitlabTarget, jobId: number): Promise<string> {
  // The trace is plain text, not JSON, so it is read with the raw glab api call.
  const raw = await glabApi(`${projectEndpoint(target.project)}/jobs/${jobId}/trace`, { host: target.host });
  const trace = redactTokens(raw);
  const saved = saveJobTrace(target, jobId, trace);
  return `full trace: ${saved}\n${keepTail(trace, JOB_LOG_MAX_BYTES - TRACE_FRAME_RESERVE_BYTES)}`;
}

const SEARCH_SCOPES = {
  search_mrs: 'merge_requests',
  search_issues: 'issues',
  search_code: 'blobs',
  search_commits: 'commits',
} as const;

function searchLine(scope: string, item: SearchItem): string {
  switch (scope) {
    case 'merge_requests':
      return `!${text(item.iid)} [${text(item.state)}] ${oneLine(item.title)}`;
    case 'issues':
      return `#${text(item.iid)} [${text(item.state)}] ${oneLine(item.title)}`;
    case 'blobs':
      return `${text(item.path)}:${text(item.startline)} ${oneLine(item.data)}`;
    case 'commits':
      return `${text(item.short_id)} ${text(item.author_name)}: ${oneLine(item.title)}`;
    default:
      return `${text(item.path_with_namespace)} ${text(item.web_url)}`;
  }
}

/** A search over the project (the merge requests, issues, code or commits of it) or, for search_projects, over all projects. */
export async function fetchSearch(op: keyof typeof SEARCH_SCOPES | 'search_projects', target: GitlabTarget, query: string): Promise<string> {
  const q = encodeURIComponent(query);
  if (op === 'search_projects') {
    const projects = await glabPages<SearchItem>(target, `projects?search=${q}&simple=true`);
    return withListNote(projects.items.map((project) => searchLine('projects', project)).join('\n'), projects.complete, 'projects');
  }
  const scope = SEARCH_SCOPES[op];
  const items = await glabPages<SearchItem>(target, `${projectEndpoint(target.project)}/search?scope=${scope}&search=${q}`);
  return withListNote(items.items.map((item) => searchLine(scope, item)).join('\n'), items.complete, 'search results');
}

/** The text of one read operation. The operations that need a number, a path or a query refuse a request without it. */
export async function viewText(op: ViewOp, target: GitlabTarget, input: ViewInput, clock: Clock = SYSTEM_CLOCK): Promise<string> {
  switch (op) {
    case 'mr':
      return fetchMergeRequest(target, requireIid(input.iid, op));
    case 'mr_diff':
      return fetchMergeRequestDiff(target, requireIid(input.iid, op));
    case 'mr_discussions':
      return fetchMergeRequestDiscussions(target, requireIid(input.iid, op), input.include_system === true);
    case 'issue':
      return fetchIssue(target, requireIid(input.iid, op));
    case 'repo':
      return fetchProject(target);
    case 'file':
      if (input.path === undefined) throw new Error('path is required for file');
      return fetchFile(target, input.path, input.ref ?? 'HEAD');
    case 'pipeline_list':
      return fetchPipelineList(target);
    case 'pipeline_view':
      return fetchPipelineView(target, input);
    case 'pipeline_watch':
      return watchPipeline(target, input, clock);
    case 'job_log':
      if (input.job_id === undefined) throw new Error('job_id is required for job_log');
      return fetchJobLog(target, input.job_id);
    default:
      if (input.query === undefined) throw new Error(`query is required for ${op}`);
      return fetchSearch(op, target, input.query);
  }
}
