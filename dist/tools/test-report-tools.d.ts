/**
 * Test report explorer tools (the testreport group, OMC_ENABLE_TOOLS=testreport): test_report_import stores a Vitest
 * JSON report of the project as an immutable snapshot in test-reports under the OMC state root, and test_report_query reads that snapshot
 * in bounded pages. Queries never read the source file again.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
export declare const testReportTools: ToolDef[];
