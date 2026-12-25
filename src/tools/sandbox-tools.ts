/**
 * Sandbox tools (OMC_ENABLE_TOOLS=sandbox): list the snapshots and branches of this repository, and destroy a forked branch.
 * Snapshot, fork and release are `omc sandbox` commands (OMC_SANDBOX=1); they call the same provider.
 *
 * Thin adapters over src/features/sandbox (local_worktree). Registered through buildOptInTools (opt-in-tools.ts).
 */

import { z } from 'zod';
import { createLocalWorktreeProvider } from '../features/sandbox/local-worktree.js';
import { SandboxError } from '../features/sandbox/spi.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const BRANCH_ID = /^[0-9a-f]{12}$/;

const BranchArgs = z.object({
  branch_id: z.string().regex(BRANCH_ID).describe('Branch id printed by `omc sandbox fork`'),
});

/** Parses the arguments inside the handler: the standalone server passes them through without checking. Throws on bad input; `run` turns that into an error result. */
function parseWith<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.') || '(args)'}: ${issue.message}`).join('; '));
  }
  return parsed.data;
}

/** Runs one action; a SandboxError becomes an error result that names its code. */
function run(action: () => string): ToolResult {
  try {
    return { content: [{ type: 'text', text: action() }] };
  } catch (error) {
    const text = error instanceof SandboxError
      ? `${error.code}: ${error.message}`
      : error instanceof Error ? error.message : String(error);
    return { content: [{ type: 'text', text }], isError: true };
  }
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const REMOVES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

export const sandboxDestroyTool = {
  name: 'sandbox_destroy',
  description: 'Remove a forked branch worktree and release its hold on the snapshot. Repeating it is a no-op.',
  annotations: REMOVES,
  schema: BranchArgs.shape,
  handler: async (args: unknown): Promise<ToolResult> => run(() => {
    const { branch_id } = parseWith(BranchArgs, args);
    const removed = createLocalWorktreeProvider(process.cwd()).destroy(branch_id);
    return removed ? `Branch ${branch_id} destroyed.` : `Branch ${branch_id} not found: nothing destroyed.`;
  }),
};

export const sandboxListTool = {
  name: 'sandbox_list',
  description: 'List sandbox snapshots and forked branches of this repository.',
  annotations: READ_ONLY,
  schema: {},
  handler: async (): Promise<ToolResult> => run(() => {
    const { snapshots, branches } = createLocalWorktreeProvider(process.cwd()).list();
    if (snapshots.length === 0 && branches.length === 0) return 'No sandbox snapshots or branches.';
    const lines = snapshots.map((snapshot) => `snapshot ${snapshot.snapshot_id} ${snapshot.fidelity_tier}`);
    lines.push(...branches.map((branch) => `branch ${branch.branch_isolation_id} from ${branch.snapshot_id} ${branch.location}`));
    return lines.join('\n');
  }),
};

export const sandboxTools = [
  sandboxDestroyTool,
  sandboxListTool,
];
