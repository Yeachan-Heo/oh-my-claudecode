/**
 * The media memory tool (OMC_MEDIA_MEMORY=1): media_memory_recall returns what the session media memory holds for one
 * handle (media:<8 hex>) that a Read of the media file issued in this session. It takes no path. OCR and transcript text
 * comes from outside the session, so it is framed as untrusted data.
 */

import { z } from 'zod';
import { mediaStoreDir, recallMedia } from '../../scripts/lib/media-memory.mjs';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { capToolText, frameUntrusted } from './tool-output.js';
import type { ToolDefinition } from './types.js';

const RECALL_BYTES = 16_384;
const FRAME_RESERVE = 256;
const SOURCE = 'media-memory';

const recallSchema = {
  handle: z.string().regex(/^media:[0-9a-f]{8}$/, 'handle must be media:<8 lowercase hex characters>')
    .describe('Handle from the Read answer: media:<8 hex>'),
  includeHistory: z.boolean().optional()
    .describe('Also return the earlier versions of the file; default is the current version only'),
};

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export const mediaMemoryRecallTool: ToolDefinition<typeof recallSchema> = {
  name: 'media_memory_recall',
  description: 'Recall the session media memory for a media handle (media:<8 hex>) from an earlier Read: the type, size, OCR and transcript text of the file, current version by default. Takes no path.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  schema: recallSchema,
  handler: async (args) => {
    const parsed = z.object(recallSchema).strict().safeParse(args);
    if (!parsed.success) return fail(`media_memory_recall: ${parsed.error.issues[0]?.message ?? 'invalid arguments'}`);
    const sessionId = process.env.OMC_SESSION_ID?.trim();
    if (!sessionId) return fail('media_memory_recall: OMC_SESSION_ID is not set, so there is no session to recall from');
    try {
      const dir = mediaStoreDir(getOmcRoot(validateWorkingDirectory()), sessionId);
      const result = recallMedia({ dir, handle: parsed.data.handle, includeHistory: parsed.data.includeHistory ?? false });
      if (!result.ok) return fail(`media_memory_recall: ${result.error}`);
      const bounded = capToolText(result.text, RECALL_BYTES - FRAME_RESERVE);
      return { content: [{ type: 'text', text: frameUntrusted(bounded, { tool: 'media_memory_recall', source: SOURCE }) }] };
    } catch (error) {
      return fail(`media_memory_recall: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};

export const mediaMemoryTools = [mediaMemoryRecallTool];
