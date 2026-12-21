import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LspClient } from '../client.js';

const SERVER_CONFIG = {
  name: 'test-server',
  command: 'test-lsp',
  args: [],
  extensions: ['.ts'],
  installHint: 'install test-lsp',
};

const workspaces: string[] = [];

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempWorkspace(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-client-revalidation-')));
  workspaces.push(dir);
  return dir;
}

function createClient(workspace: string): {
  client: LspClient;
  writes: Array<Record<string, unknown>>;
} {
  const writes: Array<Record<string, unknown>> = [];
  const stdin = Object.assign(new EventEmitter(), {
    write: vi.fn((message: string) => {
      writes.push(JSON.parse(message.slice(message.indexOf('\r\n\r\n') + 4)) as Record<string, unknown>);
      return true;
    }),
  });
  const client = new LspClient(workspace, SERVER_CONFIG);
  (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
  return { client, writes };
}

describe('LspClient semantic request revalidation', () => {
  it('revalidates a reused document before semantic requests to observe non-open dependency changes', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const importer = join(workspace, 'a.ts');
    const header = join(workspace, 'b.ts');
    const importerText = "import { value } from './b';\nexport const probe: string = value;\n";
    writeFileSync(importer, importerText);
    writeFileSync(header, "export const value = 1;\n");
    const { client, writes } = createClient(workspace);
    const state = client as unknown as {
      diagnostics: Map<string, unknown[]>;
      handleNotification: (notification: Record<string, unknown>) => void;
    };
    const importerUri = pathToFileURL(importer).href;

    try {
      const opening = client.openDocument(importer);
      await vi.advanceTimersByTimeAsync(100);
      await opening;
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 1, diagnostics: [] },
      });
      expect(client.getDiagnostics(importer)).toEqual([]);

      writeFileSync(header, "export const value = 'changed';\n");
      let writesAtRequest: Array<Record<string, unknown>> = [];
      vi.spyOn(
        client as unknown as { request: (...args: unknown[]) => Promise<unknown> },
        'request'
      ).mockImplementation(async () => {
        writesAtRequest = writes.slice();
        return null;
      });

      await expect(client.hover(importer, 1, 20)).resolves.toBeNull();

      expect(writes.map((message) => message.method)).toEqual([
        'textDocument/didOpen',
        'textDocument/didChange',
      ]);
      expect(writes[1]).toMatchObject({
        params: {
          textDocument: { uri: importerUri, version: 2 },
          contentChanges: [{ text: importerText }],
        },
      });
      expect(writesAtRequest).toHaveLength(2);
      expect(state.diagnostics.has(importerUri)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('revalidates an invalidated importer before semantic requests after a retained dependency refresh', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const importer = join(workspace, 'a.ts');
    const dependency = join(workspace, 'b.ts');
    const importerText = "import { value } from './b';\nexport const probe: string = value;\n";
    writeFileSync(importer, importerText);
    writeFileSync(dependency, "export const value = 1;\n");
    const { client, writes } = createClient(workspace);
    const state = client as unknown as {
      diagnostics: Map<string, unknown[]>;
      handleNotification: (notification: Record<string, unknown>) => void;
    };
    const importerUri = pathToFileURL(importer).href;
    const dependencyUri = pathToFileURL(dependency).href;

    try {
      for (const file of [importer, dependency]) {
        const opening = client.openDocument(file);
        await vi.advanceTimersByTimeAsync(100);
        await opening;
      }
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 1, diagnostics: [] },
      });
      expect(client.getDiagnostics(importer)).toEqual([]);

      writeFileSync(dependency, "export const value = 'fresh';\n");
      let requestMethod: unknown;
      let writesBeforeRequest: Array<Record<string, unknown>> = [];
      vi.spyOn(
        client as unknown as { request: (...args: unknown[]) => Promise<unknown> },
        'request'
      ).mockImplementation(async (method: unknown) => {
        requestMethod = method;
        writesBeforeRequest = writes.slice();
        return null;
      });

      await expect(client.hover(importer, 1, 20)).resolves.toBeNull();

      expect(writes.map((message) => message.method)).toEqual([
        'textDocument/didOpen',
        'textDocument/didOpen',
        'textDocument/didChange',
        'textDocument/didChange',
      ]);
      expect(writes[2]).toMatchObject({
        params: {
          textDocument: { uri: dependencyUri, version: 2 },
          contentChanges: [{ text: "export const value = 'fresh';\n" }],
        },
      });
      expect(writes[3]).toMatchObject({
        params: {
          textDocument: { uri: importerUri, version: 2 },
          contentChanges: [{ text: importerText }],
        },
      });
      expect(requestMethod).toBe('textDocument/hover');
      expect(writesBeforeRequest).toHaveLength(4);
      expect(state.diagnostics.has(importerUri)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
