/**
 * Sandbox tools (OMC_ENABLE_TOOLS=sandbox): snapshot the working tree, fork it into isolated worktrees, destroy them and release snapshots.
 *
 * Thin adapters over src/features/sandbox (local_worktree). Registered through buildOptInTools (opt-in-tools.ts).
 */

import { z } from 'zod';
import { LOCAL_WORKTREE_HANDLE } from '../features/sandbox/local-worktree.js';
import { SandboxError, createLocalWorktreeProvider } from '../features/sandbox/index.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const SNAPSHOT_ID = /^[0-9a-f]{4,64}$/;
const BRANCH_ID = /^[0-9a-f]{12}$/;

const SnapshotArgs = z.object({
  snapshot_id: z.string().regex(SNAPSHOT_ID).describe('Snapshot id from sandbox_snapshot'),
});
const BranchArgs = z.object({
  branch_id: z.string().regex(BRANCH_ID).describe('Branch id from sandbox_fork'),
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
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const REMOVES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

export const sandboxSnapshotTool = {
  name: 'sandbox_snapshot',
  description: 'Snapshot the working tree (tracked, modified and untracked files). Returns the snapshot id for sandbox_fork.',
  annotations: WRITES,
  schema: {},
  handler: async (): Promise<ToolResult> => run(() => {
    const snapshot = createLocalWorktreeProvider(process.cwd()).snapshot(LOCAL_WORKTREE_HANDLE, {
      target_tier: 'filesystem_only',
    });
    return `Snapshot ${snapshot.snapshot_id} created (${snapshot.byte_size} bytes).`;
  }),
};

export const sandboxForkTool = {
  name: 'sandbox_fork',
  description: 'Fork a snapshot into an isolated detached worktree. The parent tracked files are not changed.',
  annotations: WRITES,
  schema: SnapshotArgs.shape,
  handler: async (args: unknown): Promise<ToolResult> => run(() => {
    const { snapshot_id } = parseWith(SnapshotArgs, args);
    const branch = createLocalWorktreeProvider(process.cwd()).fork(snapshot_id);
    return `Branch ${branch.branch_isolation_id} at ${branch.location}`;
  }),
};

export const sandboxDestroyTool = {
  name: 'sandbox_destroy',
  description: 'Delete a forked branch worktree with its unmerged changes and release its hold on the snapshot. Repeating it is a no-op.',
  annotations: REMOVES,
  schema: BranchArgs.shape,
  handler: async (args: unknown): Promise<ToolResult> => run(() => {
    const { branch_id } = parseWith(BranchArgs, args);
    const removed = createLocalWorktreeProvider(process.cwd()).destroy(branch_id);
    return removed ? `Branch ${branch_id} destroyed.` : `Branch ${branch_id} not found: nothing destroyed.`;
  }),
};

export const sandboxReleaseTool = {
  name: 'sandbox_release',
  description: 'Release the parent hold on a snapshot. The snapshot is removed once no branch holds it. Repeating it is a no-op.',
  annotations: REMOVES,
  schema: SnapshotArgs.shape,
  handler: async (args: unknown): Promise<ToolResult> => run(() => {
    const { snapshot_id } = parseWith(SnapshotArgs, args);
    const released = createLocalWorktreeProvider(process.cwd()).release(snapshot_id);
    return released
      ? `Snapshot ${snapshot_id} released.`
      : `Snapshot ${snapshot_id} not found or not held by the parent: nothing released.`;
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
  sandboxSnapshotTool,
  sandboxForkTool,
  sandboxDestroyTool,
  sandboxReleaseTool,
  sandboxListTool,
];
