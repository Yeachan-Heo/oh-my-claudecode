/**
 * render_mermaid: renders a Mermaid diagram to plain text for the terminal (opt-in group `mermaid`). The text comes from
 * beautiful-mermaid, run in the tool worker under a time limit, so a slow render cannot block the MCP server. The full
 * text is saved as an artifact under .omc/artifacts/mermaid/, and the result names that file on its last line. If the file
 * cannot be saved, the diagram is still returned, and the last line says so.
 */

import { createHash } from 'crypto';
import { writeFileSync } from 'fs';
import { z } from 'zod';
import { ensureOmcDir, resolveOmcPath } from '../lib/worktree-paths.js';
import { capToolText } from './tool-output.js';
import { runInEvalWorker, runInWorker, toolWorkerScriptPath } from './run-in-worker.js';
import type { ToolDefinition } from './types.js';

/** Time limit of one render, in milliseconds. */
export const MERMAID_RENDER_TIMEOUT_MS = 15_000;

/** Largest text of the tool result, in bytes. The artifact line counts inside it. */
const RESULT_MAX_BYTES = 16 * 1024;

/** Options passed to beautiful-mermaid. Colors are always off: the result is plain text. */
interface RenderOptions {
  useAscii?: boolean;
  paddingX?: number;
  paddingY?: number;
  boxBorderPadding?: number;
  colorMode: 'none';
}

const renderMermaidShape = {
  mermaid: z.string().max(20_000).describe('Mermaid source; header alone on its line, e.g. graph LR'),
  config: z
    .object({
      useAscii: z.boolean().optional().describe('ASCII instead of box drawing'),
      paddingX: z.number().min(0).max(20).optional().describe('Horizontal spacing'),
      paddingY: z.number().min(0).max(20).optional().describe('Vertical spacing'),
      boxBorderPadding: z.number().min(0).max(20).optional().describe('Box inner padding'),
    })
    .optional(),
};
const renderMermaidInput = z.object(renderMermaidShape);

/**
 * The fallback worker: loads the renderer from the resolved module URL and answers with the worker message protocol of
 * runInWorker, so a slow fallback render is stopped by the same time limit and never blocks the MCP server.
 */
const FALLBACK_WORKER_SOURCE = `
(async () => {
  const { parentPort, workerData } = await import('node:worker_threads');
  try {
    const { renderMermaidASCII } = await import(workerData.rendererUrl);
    parentPort.postMessage({ ok: true, value: await renderMermaidASCII(workerData.mermaid, workerData.options) });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
})();
`;

type RendererResolver = (specifier: string) => string;

/** Resolves a renderer package specifier, or null when the module has no resolver (the CJS bridge bundle). */
function moduleRendererResolver(): RendererResolver | null {
  const resolve = (import.meta as unknown as { resolve?: RendererResolver }).resolve;
  return typeof resolve === 'function' ? resolve : null;
}

/**
 * Renders in the tool worker. Without a worker bundle, or with a bundle built before the mermaid task existed (the
 * sources run without a build), the renderer runs in a fallback worker under the same time limit. The package name is
 * joined at run time, so esbuild does not bundle it into bridge/mcp-server.cjs.
 */
async function renderDiagram(
  mermaid: string,
  options: RenderOptions,
  timeoutMs: number,
  resolveRenderer: RendererResolver | null,
): Promise<string> {
  let workerBuilt = true;
  try {
    toolWorkerScriptPath();
  } catch {
    workerBuilt = false;
  }
  if (workerBuilt) {
    try {
      return (await runInWorker('mermaid', { mermaid, options }, timeoutMs)) as string;
    } catch (error) {
      // A worker bundle built before the mermaid task existed cannot run it: fall back to the isolated worker below.
      if (!(error instanceof Error) || error.message !== 'Unknown tool task: mermaid') throw error;
    }
  }
  if (!resolveRenderer) {
    throw new Error('Mermaid renderer is not available; run \`npm run build\` (module resolution is unavailable)');
  }
  const name = 'beautiful-' + 'mermaid';
  let rendererUrl: string;
  try {
    rendererUrl = resolveRenderer(name);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Mermaid renderer is not available; run \`npm run build\` (${reason})`);
  }
  return (await runInEvalWorker(FALLBACK_WORKER_SOURCE, { rendererUrl, mermaid, options }, 'mermaid', timeoutMs)) as string;
}

/** Writes the full text to .omc/artifacts/mermaid/<sha256 of { mermaid, config }, 12 hex characters>.txt. */
function saveArtifact(text: string, mermaid: string, options: RenderOptions): string {
  const key = createHash('sha256').update(JSON.stringify({ mermaid, config: options })).digest('hex').slice(0, 12);
  ensureOmcDir('artifacts/mermaid');
  const path = resolveOmcPath(`artifacts/mermaid/${key}.txt`);
  writeFileSync(path, text, 'utf8');
  return path;
}

/** The render_mermaid tool with the given time limit. buildOptInTools registers it with the default limit. */
export function createRenderMermaidTool(
  timeoutMs: number = MERMAID_RENDER_TIMEOUT_MS,
  resolveRenderer: RendererResolver | null = moduleRendererResolver(),
): ToolDefinition<typeof renderMermaidShape> {
  return {
    name: 'render_mermaid',
    description:
      'Renders a Mermaid diagram to plain text. The full text goes to an artifact file named on the last line.',
    schema: renderMermaidShape,
    // Every successful render writes an artifact file, so the tool is not read-only.
    annotations: { readOnlyHint: false },
    handler: async (rawArgs) => {
      // The standalone server passes the arguments without a schema parse, so the limits are checked here.
      const parsed = renderMermaidInput.safeParse(rawArgs);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
        return { content: [{ type: 'text' as const, text: `Invalid arguments: ${issues}` }], isError: true };
      }
      const args = parsed.data;
      try {
        const options: RenderOptions = {
          useAscii: args.config?.useAscii,
          paddingX: args.config?.paddingX,
          paddingY: args.config?.paddingY,
          boxBorderPadding: args.config?.boxBorderPadding,
          colorMode: 'none',
        };
        const diagram = await renderDiagram(args.mermaid, options, timeoutMs, resolveRenderer);
        // The render has succeeded: a file that cannot be saved must not take the diagram with it.
        let footer: string;
        try {
          footer = `\nSaved artifact: ${saveArtifact(diagram, args.mermaid, options)}`;
        } catch (error) {
          footer = `\nArtifact not saved: ${error instanceof Error ? error.message : String(error)}`;
        }
        const body = capToolText(diagram, RESULT_MAX_BYTES - Buffer.byteLength(footer));
        return { content: [{ type: 'text' as const, text: body + footer }] };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Error rendering Mermaid: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    },
  };
}
