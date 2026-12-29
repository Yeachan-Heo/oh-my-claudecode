/**
 * Test report explorer tools (the testreport group, OMC_ENABLE_TOOLS=testreport): test_report_import stores a Vitest
 * JSON report of the project as an immutable snapshot in test-reports under the OMC state root, and test_report_query reads that snapshot
 * in bounded pages. Queries never read the source file again.
 */
import { z } from 'zod';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { ExplorerError, testStatusSchema } from './test-report/contracts.js';
import { TestReportStore } from './test-report/report-store.js';
import { importResult, queryReport } from './test-report/report-query.js';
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
async function openStore() {
    return TestReportStore.create(validateWorkingDirectory());
}
function text(value) {
    return { content: [{ type: 'text', text: value }] };
}
function failure(error) {
    if (error instanceof ExplorerError) {
        return { content: [{ type: 'text', text: `${error.code}: ${error.message}` }], isError: true };
    }
    throw error;
}
const importHandler = async (args) => {
    const input = (args ?? {});
    try {
        const store = await openStore();
        return text(importResult(await store.importReport(input.relativePath)));
    }
    catch (error) {
        return failure(error);
    }
};
const queryHandler = async (args) => {
    const input = (args ?? {});
    try {
        const store = await openStore();
        const snapshot = await store.load(typeof input.reportId === 'string' ? input.reportId : '');
        return text(queryReport(snapshot, input.query));
    }
    catch (error) {
        return failure(error);
    }
};
export const testReportTools = [
    {
        name: 'test_report_import',
        description: 'Import a Vitest JSON report of this project as an immutable snapshot. Returns reportId, summary and first failures. ' +
            'Make the file with --reporter=json --outputFile.json=<path>.',
        schema: importSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        handler: importHandler,
    },
    {
        name: 'test_report_query',
        description: 'Query an imported test report by reportId: summary, list (failures, assertions, file-errors; text, status, offset, limit) ' +
            'or detail (one item in fragments; follow nextOffset).',
        schema: querySchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        handler: queryHandler,
    },
];
