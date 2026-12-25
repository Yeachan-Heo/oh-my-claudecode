/**
 * The editor_read tool: a session reads a file as the editor shows it, including unsaved changes,
 * through the client's fs/read_text_file. Offered only to a client that advertises that capability.
 */
import { z } from 'zod';

/** Name of the in-process MCP server that carries editor_read. */
export const EDITOR_SERVER = 'omc-editor';

export type ReadEditorFile = (path: string) => Promise<string>;

/** The SDK functions that build the server. The caller loads the SDK: a static import here would put its require() into bridge/cli.cjs. */
export type EditorSdk = Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'createSdkMcpServer' | 'tool'>;

/** editor_read: the text of a file as the editor has it. A failed read is returned as an error result. */
export function editorReadTool(sdk: Pick<EditorSdk, 'tool'>, read: ReadEditorFile) {
  return sdk.tool(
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

export function editorServer(sdk: EditorSdk, read: ReadEditorFile): ReturnType<EditorSdk['createSdkMcpServer']> {
  return sdk.createSdkMcpServer({ name: EDITOR_SERVER, version: '1.0.0', tools: [editorReadTool(sdk, read)] });
}
