import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LspClient } from '../client.js';

// The client has no server process here: the connection is a stub that records the notifications it would send.
interface ConnectionProbe {
  process: unknown;
  notifyWithBackpressure: (method: string, params: { textDocument: { uri: string } }) => Promise<void>;
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('LspClient document identity', () => {
  it('closes a document opened through a symlinked workspace root when it is closed by its real path', async () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-real-')));
    const holder = mkdtempSync(join(tmpdir(), 'lsp-link-'));
    dirs.push(real, holder);
    const link = join(holder, 'project');
    symlinkSync(real, link);
    writeFileSync(join(real, 'a.ts'), 'foo\n');

    const client = new LspClient(link, {
      name: 'fake-server',
      command: 'fake-lsp',
      args: [],
      extensions: ['.ts'],
      installHint: 'none',
    });
    const probe = client as unknown as ConnectionProbe;
    const sent: Array<{ method: string; uri: string }> = [];
    probe.process = {};
    probe.notifyWithBackpressure = async (method, params) => {
      sent.push({ method, uri: params.textDocument.uri });
    };

    await client.openDocument(join(link, 'a.ts'));
    // applyEditToDisk closes a changed file by the real path that planFile returns.
    await client.closeDocument(join(real, 'a.ts'));

    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose']);
    expect(sent[1].uri).toBe(sent[0].uri);
  });
});
