import { z } from 'zod';
import {
  searchSessionHistory,
  type SessionHistorySearchOptions,
} from '../features/session-history-search/index.js';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { ToolDefinition } from './types.js';

function buildToolJson(report: Awaited<ReturnType<typeof searchSessionHistory>>): string {
  return JSON.stringify(report, null, 2);
}

export const sessionSearchTool: ToolDefinition<{
  query: z.ZodString;
  limit: z.ZodOptional<z.ZodNumber>;
  sessionId: z.ZodOptional<z.ZodString>;
  since: z.ZodOptional<z.ZodString>;
  project: z.ZodOptional<z.ZodString>;
  caseSensitive: z.ZodOptional<z.ZodBoolean>;
  contextChars: z.ZodOptional<z.ZodNumber>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'session_search',
  description: 'Search prior local session history and transcript artifacts. Returns structured JSON with session ids, timestamps, source paths, and matching excerpts.',
  schema: {
    query: z.string().min(1).describe('Text query to search for in prior session history'),
    limit: z.number().int().positive().optional().describe('Maximum number of matches to return (default: 10)'),
    sessionId: z.string().optional().describe('Restrict search to a specific session id'),
    since: z.string().optional().describe('Only include matches since a relative duration (e.g. 7d, 24h) or absolute date'),
    project: z.string().optional().describe('Project filter. Defaults to current project. Use "all" to search across all local Claude projects.'),
    caseSensitive: z.boolean().optional().describe('Whether to match case-sensitively (default: false)'),
    contextChars: z.number().int().positive().optional().describe('Approximate snippet context on each side of a match (default: 120)'),
    workingDirectory: z.string().optional().describe('Working directory used to determine the current project scope'),
  },
  handler: async (args) => {
    try {
      const report = await searchSessionHistory(args as SessionHistorySearchOptions);
      return {
        content: [{
          type: 'text' as const,
          text: buildToolJson(report),
        }],
      };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error searching session history: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

export const sessionHistoryTools = [sessionSearchTool];

const sessionResumeSchema = {
  session_id: z.string().min(1).max(200).describe('The session whose journal to read: the session_id named in a pointer of the work-state block'),
  agent_id: z.string().min(1).max(200).optional().describe('The agent of the session, when the pointer names one (default: the main thread)'),
  seq: z.number().int().min(1).optional().describe('The row to read whole, the number in a pointer; without it, the work-state block of the session'),
};

/**
 * session_resume: reads the session journal (scripts/lib/session-journal.mjs) of this project. Registered in the standalone registry
 * (tool-registry.ts) only when OMC_COMPACT_STATE=1 is set when the server starts, so it is not part of sessionHistoryTools.
 */
export const sessionResumeTool = {
  name: 'session_resume',
  description: 'Read the work state of a session from its journal, kept across a compaction: the block without seq, or one whole masked row with seq (a pointer in the block names it).',
  schema: sessionResumeSchema,
  handler: async (args: unknown) => {
    const parsed = z.object(sessionResumeSchema).safeParse(args ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ');
      return { content: [{ type: 'text' as const, text: `session_resume: ${issues}` }], isError: true };
    }
    try {
      // Loaded here, not at import: with OMC_COMPACT_STATE unset the journal module is never read.
      const { sessionResume } = await import('../../scripts/lib/session-journal.mjs');
      const text = sessionResume(
        getOmcRoot(validateWorkingDirectory()),
        parsed.data.session_id,
        parsed.data.seq,
        parsed.data.agent_id ?? null,
      );
      return { content: [{ type: 'text' as const, text }] };
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: `session_resume: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  },
};
