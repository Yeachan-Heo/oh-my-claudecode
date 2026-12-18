/**
 * Test report explorer tools (the testreport group, OMC_ENABLE_TOOLS=testreport): test_report_import stores a Vitest
 * JSON report of the project as an immutable snapshot under .omc/test-reports/, and test_report_query reads that snapshot
 * in bounded pages. Queries never read the source file again.
 */

import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { ExplorerError } from './test-report/contracts.js';
import { TestReportStore } from './test-report/report-store.js';
import { importResult } from './test-report/report-query.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const importSchema = {
  relativePath: z
    .string()
    .min(1)
    .max(1024)
    .describe('Project-relative path of a Vitest JSON report, for example reports/vitest.json'),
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
];
