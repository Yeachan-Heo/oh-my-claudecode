/**
 * The edit_file tool (OMC_ENABLE_TOOLS=edit): hashline and find edits of project files in one call.
 *
 * Every section is read, checked and applied in memory before any file is written; a call that fails validation writes
 * nothing. An I/O error while the files are written, or a file or MV target that changes after the check, can leave the sections
 * written before it. The formats live in scripts/lib/edit-apply.mjs (ported from oh-my-pi, MIT).
 */
import { z } from 'zod';
/** The result of one tool call, in the shape the other tools return. */
export interface EditResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
export interface EditToolDef {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        input: z.ZodString;
        dry_run: z.ZodOptional<z.ZodBoolean>;
    };
    handler: (args: {
        input: string;
        dry_run?: boolean;
    }) => Promise<EditResult>;
}
export declare const editTools: EditToolDef[];
