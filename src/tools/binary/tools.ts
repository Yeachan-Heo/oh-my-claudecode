/**
 * The binary analysis tools (OMC_ENABLE_TOOLS=binary): binary_open analyzes a file with Ghidra and makes it the current binary.
 * Every text they return comes from the binary, so it is framed as untrusted data and capped to BINARY_OUTPUT_MAX bytes.
 */

import { existsSync, statSync } from 'fs';
import { z } from 'zod';
import { capToolText, frameUntrusted, resolveToolFile } from '../tool-output.js';
import { GhidraWorker } from './worker.js';
import { projectOf, setCurrentProject, type BinaryProject } from './project.js';

/** The bytes of one tool answer, the untrusted frame included. */
export const BINARY_OUTPUT_MAX = 8000;
/** Analysis of a large binary can take minutes. */
const OPEN_TIMEOUT_MS = 600_000;

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);

/** Text that comes from the binary: framed as untrusted data, and cut so the whole frame fits BINARY_OUTPUT_MAX. */
function binaryText(text: string, tool: string): string {
  const meta = { tool, source: 'ghidra' };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, BINARY_OUTPUT_MAX - overhead), meta);
}

/** The worker fields that name a project: the binary, its project location and its project name. */
const projectFields = (project: BinaryProject) => ({
  binary: project.binary,
  projectLocation: project.projectLocation,
  projectName: project.projectName,
});

interface OpenValue {
  program: string;
  functions: number;
}

export function createBinaryTools(worker: GhidraWorker) {
  const binaryOpen = {
    name: 'binary_open',
    description: 'Analyze a binary file with Ghidra and make it the current binary. Needs Ghidra (GHIDRA_INSTALL_DIR) and a JDK.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
      path: z.string().min(1).max(4096).describe('Binary file to analyze'),
    },
    handler: async (args: unknown): Promise<ToolResult> => {
      const { path } = args as { path: string };
      try {
        const binary = resolveToolFile(path, { insideProject: false });
        if (!existsSync(binary) || !statSync(binary).isFile()) return fail(`Binary not found: ${path}`);
        const project = projectOf(binary);
        const value = (await worker.request('open', projectFields(project), OPEN_TIMEOUT_MS)) as OpenValue;
        await setCurrentProject(project);
        return ok(binaryText(`Opened ${value.program}: ${value.functions} functions (project ${project.id}).`, 'binary_open'));
      } catch (error) {
        return fail(errorText(error));
      }
    },
  };
  return [binaryOpen];
}

/** The binary tools on the default worker: the Ghidra install from GHIDRA_INSTALL_DIR, the worker script of this package. */
export const binaryTools = createBinaryTools(new GhidraWorker());
