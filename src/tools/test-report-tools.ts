/**
 * Tools that read large Vitest reports in parts (the testreport group, OMC_ENABLE_TOOLS=testreport): test_report_import stores a Vitest
 * JSON report of the project as an immutable snapshot in test-reports under the OMC state root, and test_report_query reads that snapshot
 * in bounded pages. Queries never read the source file again.
 */

import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { ExplorerError, testStatusSchema } from './test-report/contracts.js';
import { TestReportStore } from './test-report/report-store.js';
import { importResult, queryReport } from './test-report/report-query.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const importSchema = {
  relativePath: z
    .string()
    .min(1)
    .max(1024)
    .describe('Project-relative path of a Vitest JSON report, for example reports/vitest.json'),
};

const querySchema = {
  reportId: z.string().max(80).describe('reportId from test_report_import'),
  query: z
    .object({
      kind: z.enum(['summary', 'list', 'detail']).describe('summary, list or detail'),
      collection: z.enum(['failures', 'assertions', 'file-errors']).optional().describe('list: failures, assertions or file-errors'),
      text: z.string().max(512).optional().describe('list: literal text to find'),
      status: testStatusSchema.optional().describe('list: status filter'),
      offset: z.number().int().min(0).optional().describe('list, detail: start offset'),
      limit: z.number().int().min(1).optional().describe('list: items per page, at most 50'),
      itemId: z.string().max(40).optional().describe('detail: itemId, for example f0:a1'),
      field: z.enum(['path', 'title', 'diagnostics']).optional().describe('detail: path, title or diagnostics'),
    })
    .describe('kind and its fields'),
};

async function openStore(): Promise<TestReportStore> {
  return TestReportStore.create(validateWorkingDirectory());
}

function text(value: string): ToolResult {
  return { content: [{ type: 'text' as const, text: value }] };
}

function failure(error: unknown): ToolResult {
  if (error instanceof ExplorerError) {
    return { content: [{ type: 'text' as const, text: `${error.code}: ${error.message}` }], isError: true };
  }
  throw error;
}

const importHandler = async (args: unknown): Promise<ToolResult> => {
  const input = (args ?? {}) as { relativePath?: unknown };
  try {
    const store = await openStore();
    return text(importResult(await store.importReport(input.relativePath as string)));
  } catch (error) {
    return failure(error);
  }
};

const queryHandler = async (args: unknown): Promise<ToolResult> => {
  const input = (args ?? {}) as { reportId?: unknown; query?: unknown };
  try {
    const store = await openStore();
    const snapshot = await store.load(typeof input.reportId === 'string' ? input.reportId : '');
    return text(queryReport(snapshot, input.query));
  } catch (error) {
    return failure(error);
  }
};

export const testReportTools: ToolDef[] = [
  {
    name: 'test_report_import',
    description:
      'Import a Vitest JSON report of this project as an immutable snapshot. Returns reportId, summary and first failures. ' +
      'Make the file with --reporter=json --outputFile.json=<path>.',
    schema: importSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: importHandler,
  },
  {
    name: 'test_report_query',
    description:
      'Query an imported test report by reportId: summary, list (failures, assertions, file-errors; text, status, offset, limit) ' +
      'or detail (one item in fragments; follow nextOffset).',
    schema: querySchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: queryHandler,
  },
];
