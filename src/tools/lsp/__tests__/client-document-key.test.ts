import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { LspClient } from '../client.js';

// The client has no server process here: the connection is a stub that records the notifications it would send.
interface ConnectionProbe {
  process: unknown;
  notifyWithBackpressure: (method: string, params: { textDocument: { uri: string; text?: string } }) => Promise<void>;
}

interface Sent {
  method: string;
  uri: string;
  text?: string;
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function clientFor(root: string): { client: LspClient; sent: Sent[] } {
  const client = new LspClient(root, {
    name: 'fake-server',
    command: 'fake-lsp',
    args: [],
    extensions: ['.ts'],
    installHint: 'none',
  });
  const probe = client as unknown as ConnectionProbe;
  const sent: Sent[] = [];
  probe.process = {};
  probe.notifyWithBackpressure = async (method, params) => {
    sent.push({ method, uri: params.textDocument.uri, text: params.textDocument.text });
  };
  return { client, sent };
}

describe('LspClient document identity', () => {
  it('closes a document opened through a symlinked workspace root when it is closed by its real path', async () => {
    const real = tempDir('lsp-real-');
    const holder = tempDir('lsp-link-');
    const link = join(holder, 'project');
    symlinkSync(real, link);
    writeFileSync(join(real, 'a.ts'), 'foo\n');
    const { client, sent } = clientFor(link);

    await client.openDocument(join(link, 'a.ts'));
    // applyEditToDisk closes a changed file by the real path that planFile returns.
    await client.closeDocument(join(real, 'a.ts'));

    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose']);
    expect(sent[1].uri).toBe(sent[0].uri);
  });

  it('sends the URI the caller opened the document with: a link is not resolved on the wire', async () => {
    const real = tempDir('lsp-real-');
    const holder = tempDir('lsp-link-');
    const link = join(holder, 'project');
    symlinkSync(real, link);
    writeFileSync(join(real, 'a.ts'), 'foo\n');
    const { client, sent } = clientFor(link);

    await client.openDocument(join(link, 'a.ts'));

    expect(sent[0].uri).toBe(pathToFileURL(join(link, 'a.ts')).href);
  });

  it('closes a document whose file was deleted, opened through a symlinked directory', async () => {
    const real = tempDir('lsp-real-');
    const holder = tempDir('lsp-link-');
    const link = join(holder, 'project');
    symlinkSync(real, link);
    writeFileSync(join(real, 'a.ts'), 'foo\n');
    const { client, sent } = clientFor(link);

    await client.openDocument(join(link, 'a.ts'));
    unlinkSync(join(real, 'a.ts'));
    await client.reloadOpenDocuments();

    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose']);
    expect(sent[1].uri).toBe(sent[0].uri);
    expect(client.getOpenDocumentText(join(link, 'a.ts'))).toBeUndefined();
  });

  it('reloads an open document from disk: the server gets the new text, and getOpenDocumentText returns it', async () => {
    const dir = tempDir('lsp-reload-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'old\n');
    const { client, sent } = clientFor(dir);

    await client.openDocument(file);
    expect(client.getOpenDocumentText(file)).toBe('old\n');
    writeFileSync(file, 'new\n');
    await client.reloadOpenDocuments();

    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didOpen']);
    expect(sent[2].text).toBe('new\n');
    expect(client.getOpenDocumentText(file)).toBe('new\n');
  });

  it('keeps a persistent document persistent after the reload: a later transient use does not close it', async () => {
    const dir = tempDir('lsp-persist-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'old\n');
    const { client, sent } = clientFor(dir);

    await client.openDocument(file);
    writeFileSync(file, 'new\n');
    await client.reloadOpenDocuments();
    await client.withOpenDocument(file, async () => undefined);

    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didOpen']);
  });

  it('closes a transient document after its operation (control for the persistent case)', async () => {
    const dir = tempDir('lsp-transient-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'old\n');
    const { client, sent } = clientFor(dir);

    await client.withOpenDocument(file, async () => undefined);

    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose']);
    expect(client.getOpenDocumentText(file)).toBeUndefined();
  });

  it('closes a reloaded document whose file is gone and does not reopen it', async () => {
    const dir = tempDir('lsp-gone-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'old\n');
    const { client, sent } = clientFor(dir);

    await client.openDocument(file);
    unlinkSync(file);
    await client.reloadOpenDocuments();

    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose']);
    expect(client.getOpenDocumentText(file)).toBeUndefined();
  });

  it('runs a document request made inside withOpenDocument on the same file instead of waiting for that operation', async () => {
    const dir = tempDir('lsp-reentrant-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const value = 1;\n');
    const { client, sent } = clientFor(dir);
    (client as unknown as { request: (method: string, params: unknown) => Promise<unknown> }).request = async () => null;

    const hover = await client.withOpenDocument(file, () => client.hover(file, 0, 0));

    expect(hover).toBeNull();
    // The nested request reuses the open document, so it revalidates it once before the hover.
    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didChange']);
  });

  it('forgets the text of open documents when the client is force-killed', async () => {
    const dir = tempDir('lsp-kill-text-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const x = 1;\n');
    const { client } = clientFor(dir);

    await client.openDocument(file);
    expect(client.getOpenDocumentText(file)).toBe('const x = 1;\n');
    client.forceKill();

    expect(client.getOpenDocumentText(file)).toBeUndefined();
  });

  it('forgets the text of open documents after a transport failure', async () => {
    const dir = tempDir('lsp-transport-text-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const x = 1;\n');
    const { client } = clientFor(dir);

    await client.openDocument(file);
    (client as unknown as { handleTransportFailure: (error: Error) => void }).handleTransportFailure(new Error('transport lost'));

    expect(client.getOpenDocumentText(file)).toBeUndefined();
  });

  it('forgets the text of open documents on disconnect', async () => {
    const dir = tempDir('lsp-disconnect-text-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const x = 1;\n');
    const { client } = clientFor(dir);
    const probe = client as unknown as {
      process: unknown;
      request: (method: string, params: unknown, timeout: number) => Promise<unknown>;
    };

    await client.openDocument(file);
    expect(client.getOpenDocumentText(file)).toBe('const x = 1;\n');
    probe.process = { kill: () => undefined };
    probe.request = async () => null;
    await client.disconnect();

    expect(client.getOpenDocumentText(file)).toBeUndefined();
  });

  it('forgets the text of open documents when a new connection starts', async () => {
    const dir = tempDir('lsp-connect-text-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const x = 1;\n');
    const { client } = clientFor(dir);

    await client.openDocument(file);
    expect(client.getOpenDocumentText(file)).toBe('const x = 1;\n');
    // connect() resets the bookkeeping before it looks for the server binary, which does not exist here.
    (client as unknown as { process: unknown }).process = null;
    await expect(client.connect()).rejects.toThrow('not found');

    expect(client.getOpenDocumentText(file)).toBeUndefined();
  });

  it('closes a document from inside an operation on that document without waiting for the operation', async () => {
    const dir = tempDir('lsp-reentrant-close-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const value = 1;\n');
    const { client, sent } = clientFor(dir);

    await client.withOpenDocument(file, () => client.closeDocument(file));

    expect(sent.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose']);
    expect(client.getOpenDocumentText(file)).toBeUndefined();
  });

  it('queues a call from outside the operation behind the operation that holds the document', async () => {
    const dir = tempDir('lsp-outside-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const value = 1;\n');
    const { client } = clientFor(dir);
    const events: string[] = [];

    const holder = client.withOpenDocument(file, async () => {
      events.push('holder-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push('holder-end');
    });
    const outside = client.withOpenDocument(file, async () => {
      events.push('outside');
    });
    await Promise.all([holder, outside]);

    expect(events).toEqual(['holder-start', 'holder-end', 'outside']);
  });

  it('queues a detached call started inside an operation once that operation has released the document', async () => {
    const dir = tempDir('lsp-detached-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const value = 1;\n');
    const { client } = clientFor(dir);
    const events: string[] = [];
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let detached!: Promise<void>;

    await client.withOpenDocument(file, async () => {
      detached = gate.then(() => client.withOpenDocument(file, async () => {
        events.push('detached');
      }));
    });
    const blocker = client.withOpenDocument(file, async () => {
      events.push('blocker-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push('blocker-end');
    });
    openGate();
    await Promise.all([blocker, detached]);

    expect(events).toEqual(['blocker-start', 'blocker-end', 'detached']);
  });

  it('refuses a document call made inside an operation after the connection was replaced', async () => {
    const dir = tempDir('lsp-reentrant-generation-');
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'const value = 1;\n');
    const { client } = clientFor(dir);
    const probe = client as unknown as { connectionGeneration: number };

    await expect(client.withOpenDocument(file, async () => {
      probe.connectionGeneration++;
      return client.openDocument(file);
    })).rejects.toThrow('LSP connection was replaced');
  });
});
