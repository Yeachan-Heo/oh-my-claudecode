/**
 * Tools of the patch group (OMC_ENABLE_TOOLS=patch): apply_patch edits several project files in one call, and
 * apply_patch_undo puts them back. The grammar follows letta-code's ApplyPatch description (Apache-2.0) and the
 * apply_patch prompt of oh-my-pi (MIT); see patch/parser.ts.
 */

import { z } from 'zod';
import { createHash } from 'crypto';
import { realpathSync } from 'fs';
import { join, relative } from 'path';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { applyPatch, type AppliedPatch } from './patch/apply.js';
import { resolvePatchTarget } from './patch/paths.js';
import { undoPatch } from './patch/undo.js';

const APPLY_DESCRIPTION = `Edit project files with one patch: add, delete, update and move several files in a single call. Pass the whole patch as input:

*** Begin Patch
*** Add File: path          every following line starts with + (the file must not exist)
*** Delete File: path
*** Update File: path       optional next line: *** Move to: new/path (must not exist)
@@ optional line that comes before the hunk
 context line (leading space)
-removed line
+added line
*** End of File             optional: the hunk ends the file
*** End Patch

Context must match the file; trailing spaces and typographic punctuation are ignored. When the context occurs more than once, add an @@ line before it. Paths are relative to the project root; paths outside it and paths in .git are refused. Nothing is written unless every operation applies. The result gives an id for apply_patch_undo.`;

const UNDO_DESCRIPTION =
  'Restore the files of an apply_patch result: changed files get their bytes from before the patch, added files are removed. Pass the id that apply_patch returned. Use it for patch changes, which /rewind does not track.';

/**
 * Paths of the patch are relative to the project root, and the undo records live under the omc state directory. Records
 * of each canonical project root have their own directory, so repositories that share an `.omc` workspace never see or
 * undo each other's patches.
 */
function patchLocation(): { root: string; undoDir: string } {
  const root = realpathSync(validateWorkingDirectory());
  const project = createHash('sha256').update(root).digest('hex');
  return { root, undoDir: join(getOmcRoot(root), 'state', 'patch-undo', project) };
}

function formatApplied(applied: AppliedPatch, root: string): string {
  const lines = [
    `Applied patch ${applied.id ?? '(no change)'}: ${applied.operations} operation(s), ${applied.changes.length} file(s) changed.`,
  ];
  for (const change of applied.changes) {
    const action = change.before === null ? 'added' : change.after === null ? 'deleted' : 'updated';
    lines.push(`  ${action} ${relative(root, change.path)}`);
  }
  if (applied.id !== null) lines.push(`Undo with apply_patch_undo, id ${applied.id}.`);
  return lines.join('\n');
}

/** What a tool returns: one text part, and isError for a failed call. */
interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function failure(error: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

export const applyPatchTool = {
  name: 'apply_patch',
  description: APPLY_DESCRIPTION,
  schema: {
    input: z.string().describe('The patch text, from *** Begin Patch to *** End Patch'),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  handler: async ({ input }: { input: string }): Promise<ToolResult> => {
    try {
      const { root, undoDir } = patchLocation();
      const applied = applyPatch(input, { root, undoDir, resolve: resolvePatchTarget });
      return { content: [{ type: 'text' as const, text: formatApplied(applied, root) }] };
    } catch (error) {
      return failure(error);
    }
  },
};

export const applyPatchUndoTool = {
  name: 'apply_patch_undo',
  description: UNDO_DESCRIPTION,
  schema: {
    id: z.string().describe('Id returned by apply_patch'),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  handler: async ({ id }: { id: string }): Promise<ToolResult> => {
    try {
      const { undoDir } = patchLocation();
      const restored = undoPatch(undoDir, id, resolvePatchTarget);
      return {
        content: [{ type: 'text' as const, text: `Restored ${restored.length} file(s) from patch ${id}: ${restored.join(', ')}` }],
      };
    } catch (error) {
      return failure(error);
    }
  },
};

export const patchTools = [applyPatchTool, applyPatchUndoTool];
