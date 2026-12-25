/**
 * document_read: reads the text of a document file without unpacking it to disk, one page at a time. The tool is in the
 * group `document`, on by default (OMC_DISABLE_TOOLS=document turns it off). The read runs in the tool worker, with a
 * time limit: a conversion by LibreOffice has its own limit inside it. A file that a Read rule of the settings may cover
 * is refused, as the Read tool refuses it.
 */

import { z } from 'zod';
import { singleErrorBlock } from '../agents/prompt-helpers.js';
import { readRuleRefusal } from '../../scripts/lib/read-rule-guard.mjs';
import { probeGitTopLevel, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { DOCUMENT_EXTENSIONS, documentKindOf } from './document/extract.js';
import { withoutControls } from './document/units.js';
import { runInWorker } from './run-in-worker.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';
import type { ToolDefinition } from './types.js';

/** The time one read may take in the worker: the parts are inflated and parsed, and a legacy file is converted first. */
const DOCUMENT_TIMEOUT_MS = 180_000;
/** The most of an error message that is returned. A message can carry text of the document, such as a sheet name. */
const MAX_ERROR_BYTES = 1024;
/** The binary Office formats: reading one runs LibreOffice, so it needs OMC_ENABLE_LEGACY_OFFICE=1. */
const LEGACY_KINDS: readonly string[] = ['doc', 'xls', 'ppt'];

/**
 * The working directory for the Read rules of the settings. Only a missing git executable falls back to the process
 * directory: the file is read without git and the rules still apply. Any other git probe failure refuses, as before.
 */
function ruleCwd(): string {
  if (probeGitTopLevel(process.cwd()).status === 'git_missing') return process.cwd();
  return validateWorkingDirectory();
}

/** An error of document_read, cut and framed like the text of a read: the message can carry text of the document or of a rule file. */
function framedErrorBlock(message: string, path: string) {
  const framed = frameUntrusted(capToolText(withoutControls(message), MAX_ERROR_BYTES), {
    tool: 'document_read',
    source: path,
  });
  return singleErrorBlock(framed);
}

export const documentReadTool: ToolDefinition<{
  path: z.ZodString;
  offset: z.ZodOptional<z.ZodNumber>;
  limit: z.ZodOptional<z.ZodNumber>;
}> = {
  name: 'document_read',
  description:
    'Reads docx, xlsx, pptx, odt, ods, odp, epub or rtf files as Markdown. doc, xls and ppt need soffice on PATH and OMC_ENABLE_LEGACY_OFFICE=1. 40 KB pages: offset, limit, next_offset.',
  annotations: { readOnlyHint: true },
  schema: {
    path: z.string().describe('Document file path'),
    offset: z.number().int().min(0).optional().describe('First unit (0-based)'),
    limit: z.number().int().min(1).optional().describe('Most units to read'),
  },
  handler: async (args) => {
    try {
      const kind = documentKindOf(args.path);
      if (!kind) {
        return singleErrorBlock(`Unsupported document format: ${args.path} (supported: ${DOCUMENT_EXTENSIONS}).`);
      }
      if (LEGACY_KINDS.includes(kind) && process.env.OMC_ENABLE_LEGACY_OFFICE !== '1') {
        return singleErrorBlock(`${args.path} is a legacy Office file: reading it runs LibreOffice, so it needs OMC_ENABLE_LEGACY_OFFICE=1.`);
      }
      const file = resolveToolFile(args.path, { insideProject: false });
      const refusal = readRuleRefusal(file, ruleCwd(), getClaudeConfigDir());
      if (refusal !== null) {
        return framedErrorBlock(`document_read refuses ${args.path}: ${refusal}.`, args.path);
      }
      const text = (await runInWorker(
        'document',
        {
          path: file,
          kind,
          offset: args.offset ?? 0,
          limit: args.limit,
        },
        DOCUMENT_TIMEOUT_MS,
      )) as string;
      const framed = frameUntrusted(text, { tool: 'document_read', source: args.path });
      return { content: [{ type: 'text' as const, text: framed }] };
    } catch (error) {
      return framedErrorBlock(error instanceof Error ? error.message : String(error), args.path);
    }
  },
};

export const documentTools = [documentReadTool];
