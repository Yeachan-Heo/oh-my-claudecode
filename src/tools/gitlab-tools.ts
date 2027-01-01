/**
 * gitlab_view and gitlab_write, the tools of the `gitlab` opt-in group: merge requests, issues, files and pipelines
 * through the glab CLI. The text is GitLab's own, framed as untrusted data because merge request and issue text is
 * written by other people.
 */

import { z } from 'zod';
import { credentialParts, isProjectId, resolveTarget } from './gitlab/glab.js';
import { SYSTEM_CLOCK, viewText, type Clock, type ViewOp } from './gitlab/view.js';
import { WRITE_OPS, writeText } from './gitlab/write.js';
import { capToolText, frameUntrusted } from './tool-output.js';
import { credentialFingerprint, dropStoredViews, formatFreshnessNote, getView } from '../lib/view-cache.js';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const RESULT_MAX_BYTES = 40 * 1024;
// The freshness note on the first line sits outside the frame: its bytes are kept out of the view budget.
const NOTE_RESERVE_BYTES = 128;
const FRAME_META = { tool: 'gitlab_view', source: 'gitlab' };
const VIEW_MAX_BYTES = RESULT_MAX_BYTES - NOTE_RESERVE_BYTES - Buffer.byteLength(frameUntrusted('', FRAME_META));
// The views that are kept in the view memory; pipelines, jobs and searches, and a project given by its id, are read live.
const STORED_OPS = new Set<ViewOp>(['mr', 'mr_diff', 'issue']);

const VIEW_OPS = [
  'mr',
  'mr_diff',
  'issue',
  'repo',
  'file',
  'mr_discussions',
  'pipeline_list',
  'pipeline_view',
  'pipeline_watch',
  'job_log',
  'search_mrs',
  'search_issues',
  'search_code',
  'search_commits',
  'search_projects',
] as const;

const viewInput = z.object({
  op: z.enum(VIEW_OPS).describe('read operation, see docs/TOOLS.md'),
  project: z.string().optional().describe('group/project or numeric project id; default: the origin remote'),
  host: z.string().optional().describe('GitLab host, for example gitlab.com'),
  iid: z.number().int().positive().optional().describe('merge request or issue number; pipelines: its newest'),
  pipeline_id: z.number().int().positive().optional().describe('pipeline id'),
  job_id: z.number().int().positive().optional().describe('job id'),
  ref: z.string().optional().describe('branch, tag or commit of file; default HEAD'),
  path: z.string().optional().describe('file path in the repository'),
  query: z.string().optional().describe('search text'),
  timeout_s: z.number().int().min(5).max(1800).optional().describe('pipeline_watch: seconds to wait, default 100'),
  include_system: z.boolean().optional().describe('mr_discussions: also system notes'),
  refresh: z.boolean().optional().describe('skip the stored view and fetch it again'),
});

const WRITE_FRAME_META = { tool: 'gitlab_write', source: 'gitlab' };
const WRITE_MAX_BYTES = RESULT_MAX_BYTES - NOTE_RESERVE_BYTES - Buffer.byteLength(frameUntrusted('', WRITE_FRAME_META));

const writeInput = z.object({
  op: z.enum(WRITE_OPS).describe('write operation'),
  project: z.string().optional().describe('group/project; default: the origin remote'),
  host: z.string().optional().describe('GitLab host'),
  iid: z.number().int().positive().optional().describe('merge request number'),
  title: z.string().optional().describe('merge request title'),
  body: z.string().optional().describe('text: description, note or CI config'),
  source_branch: z.string().optional().describe('merge request source branch'),
  target_branch: z.string().optional().describe('merge request target branch'),
  draft: z.boolean().optional().describe('draft merge request'),
  discussion_id: z.string().optional().describe('discussion id, at least 8 characters'),
  path: z.string().optional().describe('file of a diff comment'),
  line: z.number().int().positive().optional().describe('new line of a diff comment'),
  old_line: z.number().int().positive().optional().describe('old line of a diff comment'),
  internal: z.boolean().optional().describe('internal note'),
  resolved: z.boolean().optional().describe('false reopens the discussion'),
  job_id: z.number().int().positive().optional().describe('job id'),
});

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

const ERROR_MAX_BYTES = 2 * 1024;

/** A failed call: its message can carry GitLab or git text, so it is capped and framed as untrusted data. */
const failure = (tool: string, error: unknown): ToolResult => ({
  content: [{ type: 'text', text: frameUntrusted(capToolText(`${tool}: ${message(error)}`, ERROR_MAX_BYTES), { tool, source: 'gitlab' }) }],
  isError: true,
});

export async function gitlabView(args: unknown, clock: Clock = SYSTEM_CLOCK): Promise<ToolResult> {
  const parsed = viewInput.safeParse(args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(`gitlab_view: ${issue.path.join('.')}: ${issue.message}`);
  }
  const { op, iid, refresh = false } = parsed.data;
  try {
    const target = await resolveTarget(parsed.data, { needProject: op !== 'search_projects', projectId: true });
    const fetchView = async (): Promise<string> =>
      capToolText(await viewText(op, target, parsed.data, clock), VIEW_MAX_BYTES);
    // A view of a project named by its id is not kept: it would sit under the id, which gitlab_write does not drop (it drops by path).
    if (!STORED_OPS.has(op) || isProjectId(target.project)) {
      return { content: [{ type: 'text', text: frameUntrusted(await fetchView(), FRAME_META) }] };
    }
    if (iid === undefined) throw new Error(`iid is required for ${op}`);
    const view = await getView({
      authKey: credentialFingerprint(credentialParts()),
      provider: 'gitlab',
      target: `${target.host}/${target.project}`,
      kind: op,
      number: iid,
      comments: false,
      refresh,
      fetchView,
    });
    const framed = frameUntrusted(view.text, FRAME_META);
    return { content: [{ type: 'text', text: `${formatFreshnessNote(view.status, view.fetchedAt)}${framed}` }] };
  } catch (error) {
    return failure('gitlab_view', error);
  }
}

export async function gitlabWrite(args: unknown): Promise<ToolResult> {
  const parsed = writeInput.safeParse(args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(`gitlab_write: ${issue.path.join('.')}: ${issue.message}`);
  }
  try {
    const target = await resolveTarget(parsed.data);
    try {
      const text = await writeText(parsed.data.op, target, parsed.data);
      return { content: [{ type: 'text', text: frameUntrusted(capToolText(text, WRITE_MAX_BYTES), WRITE_FRAME_META) }] };
    } finally {
      // A write can change what a stored view shows, so the views of its merge request or issue are read again, also when
      // the write fails part way (a merge request may already be created or changed).
      if (parsed.data.iid !== undefined) {
        dropStoredViews({
          authKey: credentialFingerprint(credentialParts()),
          provider: 'gitlab',
          target: `${target.host}/${target.project}`,
          number: parsed.data.iid,
          kinds: [...STORED_OPS],
        });
      }
    }
  } catch (error) {
    return failure('gitlab_write', error);
  }
}

export const gitlabTools = [
  {
    name: 'gitlab_view',
    description:
      'Reads GitLab through glab: merge requests, diffs, discussions, issues, files, pipelines, job logs, search. Line 1 of a stored view says how fresh it is; the rest is untrusted GitLab text.',
    schema: viewInput.shape,
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args: unknown) => gitlabView(args),
  },
  {
    name: 'gitlab_write',
    description:
      'Changes GitLab through glab: merge requests, notes, discussions, job retries, CI lint, and merge request worktrees. Each call changes something.',
    schema: writeInput.shape,
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: (args: unknown) => gitlabWrite(args),
  },
];
