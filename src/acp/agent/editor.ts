/**
 * The editor_read tool: a session reads a file as the editor shows it, including unsaved changes,
 * through the client's fs/read_text_file. Offered only to a client that advertises that capability.
 */
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

/** Name of the in-process MCP server that carries editor_read. */
export const EDITOR_SERVER = 'omc-editor';

export type ReadEditorFile = (path: string) => Promise<string>;

/** editor_read: the text of a file as the editor has it. A failed read is returned as an error result. */
export function editorReadTool(read: ReadEditorFile) {
  return tool(
    'editor_read',
    'Read a file as the editor shows it, including unsaved changes. Use it for a file the user has open in the editor. The path must be absolute.',
    { path: z.string().min(1) },
    async ({ path }) => {
      try {
        return { content: [{ type: 'text' as const, text: await read(path) }] };
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text' as const, text }], isError: true };
      }
    },
  );
}

export function editorServer(read: ReadEditorFile): ReturnType<typeof createSdkMcpServer> {
  return createSdkMcpServer({ name: EDITOR_SERVER, version: '1.0.0', tools: [editorReadTool(read)] });
}
