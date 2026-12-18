/**
 * gitlab_view and gitlab_write, the tools of the `gitlab` opt-in group: merge requests, issues, files and pipelines
 * through the glab CLI. The text is GitLab's own, framed as untrusted data because merge request and issue text is
 * written by other people.
 */

import { z } from 'zod';
import { resolveTarget } from './gitlab/glab.js';
import { viewText } from './gitlab/view.js';
import { capToolText, frameUntrusted } from './tool-output.js';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const RESULT_MAX_BYTES = 40 * 1024;
const FRAME_META = { tool: 'gitlab_view', source: 'gitlab' };
const VIEW_MAX_BYTES = RESULT_MAX_BYTES - Buffer.byteLength(frameUntrusted('', FRAME_META));

const viewInput = z.object({
  op: z.enum(['mr', 'mr_diff', 'issue', 'repo', 'file']).describe('mr, mr_diff, issue, repo or file'),
  project: z.string().optional().describe('group/project; default: the origin remote'),
  host: z.string().optional().describe('GitLab host, for example gitlab.com'),
  iid: z.number().int().positive().optional().describe('merge request or issue number'),
  ref: z.string().optional().describe('branch, tag or commit of file; default HEAD'),
  path: z.string().optional().describe('file path in the repository'),
});

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export async function gitlabView(args: unknown): Promise<ToolResult> {
  const parsed = viewInput.safeParse(args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(`gitlab_view: ${issue.path.join('.')}: ${issue.message}`);
  }
  try {
    const target = await resolveTarget(parsed.data);
    const text = await viewText(parsed.data.op, target, parsed.data);
    const framed = frameUntrusted(capToolText(text, VIEW_MAX_BYTES), FRAME_META);
    return { content: [{ type: 'text', text: framed }] };
  } catch (error) {
    return fail(`gitlab_view: ${message(error)}`);
  }
}

export const gitlabTools = [
  {
    name: 'gitlab_view',
    description:
      'Reads a GitLab merge request, its diff, an issue, a project or a file at a ref through glab. The text is GitLab text, untrusted.',
    schema: viewInput.shape,
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: (args: unknown) => gitlabView(args),
  },
];
