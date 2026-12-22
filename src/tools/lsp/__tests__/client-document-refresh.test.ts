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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const workspaces: string[] = [];

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// realpath: the client keys a document by its real path, and on macOS tmpdir() is a link (/var -> /private/var).
function tempWorkspace(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-client-lifecycle-')));
  workspaces.push(dir);
  return dir;
}

describe('LspClient disk-backed document refresh', () => {
  it('sends didChange with the next version and clears stale diagnostics when an open document changes on disk', async () => {
    vi.useFakeTimers();
    const workspace = mkdtempSync(join(tmpdir(), 'lsp-client-refresh-'));
    const file = join(workspace, 'a.ts');
    writeFileSync(file, 'const value = 1;');
    const writes: Array<Record<string, unknown>> = [];
    const stdin = Object.assign(new EventEmitter(), {
      write: vi.fn((message: string) => {
        writes.push(JSON.parse(message.slice(message.indexOf('\r\n\r\n') + 4)) as Record<string, unknown>);
        return true;
      }),
    });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    const state = client as unknown as { diagnostics: Map<string, unknown[]> };

    try {
      const first = client.openDocument(file);
      await vi.advanceTimersByTimeAsync(100);
      await first;
      const uri = pathToFileURL(file).href;
      state.diagnostics.set(uri, [{ message: 'old diagnostic' }]);

      writeFileSync(file, 'const value = 2;');
      await client.openDocument(file);

      expect(writes.map((message) => message.method)).toEqual(['textDocument/didOpen', 'textDocument/didChange']);
      expect(writes[1]).toMatchObject({
        params: {
          textDocument: { uri, version: 2 },
          contentChanges: [{ text: 'const value = 2;' }],
        },
      });
      expect(state.diagnostics.has(uri)).toBe(false);

      await client.openDocument(file);
      expect(writes).toHaveLength(3);
      expect(writes[2]).toMatchObject({
        method: 'textDocument/didChange',
        params: {
          textDocument: { uri, version: 3 },
          contentChanges: [{ text: 'const value = 2;' }],
        },
      });
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });

  it('refreshes retained dependency buffers before a cross-file request on another file', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const importer = join(workspace, 'a.ts');
    const dependency = join(workspace, 'b.ts');
    writeFileSync(importer, "import { value } from './b';\nconst probe: string = value;\n");
    writeFileSync(dependency, "export const value = 'old';\n");
    const writes: Array<Record<string, unknown>> = [];
    const stdin = Object.assign(new EventEmitter(), {
      write: vi.fn((message: string) => {
        writes.push(JSON.parse(message.slice(message.indexOf('\r\n\r\n') + 4)) as Record<string, unknown>);
        return true;
      }),
    });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    const request = vi.spyOn(
      client as unknown as { request: (...args: unknown[]) => Promise<unknown> },
      'request'
    );
    const dependencyUri = pathToFileURL(dependency).href;
    let dependencyRefreshedBeforeRequest = false;
    request.mockImplementation(async () => {
      dependencyRefreshedBeforeRequest = writes.some((message) =>
        message.method === 'textDocument/didChange'
        && (message.params as { textDocument?: { uri?: string }; contentChanges?: Array<{ text?: string }> } | undefined)
          ?.textDocument?.uri === dependencyUri
        && (message.params as { contentChanges?: Array<{ text?: string }> } | undefined)
          ?.contentChanges?.[0]?.text === "export const value = 'fresh';\n"
      );
      return null;
    });

    try {
      const openDependency = client.openDocument(dependency);
      await vi.advanceTimersByTimeAsync(100);
      await openDependency;
      writeFileSync(dependency, "export const value = 'fresh';\n");

      const result = client.definition(importer, 1, 20);
      await vi.advanceTimersByTimeAsync(100);
      await expect(result).resolves.toBeNull();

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
          textDocument: { uri: pathToFileURL(importer).href, version: 2 },
          contentChanges: [{ text: "import { value } from './b';\nconst probe: string = value;\n" }],
        },
      });
      expect(dependencyRefreshedBeforeRequest).toBe(true);
      expect(client.getOpenDocumentText(dependency)).toBe("export const value = 'fresh';\n");
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });

  it('invalidates cached importer diagnostics after a retained dependency changes', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const importer = join(workspace, 'a.ts');
    const dependency = join(workspace, 'b.ts');
    writeFileSync(importer, "import { value } from './b';\nconst probe: string = value;\n");
    writeFileSync(dependency, "export const value = 'old';\n");
    const stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true) });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    const state = client as unknown as {
      diagnostics: Map<string, unknown[]>;
      handleNotification: (notification: Record<string, unknown>) => void;
    };
    const importerUri = pathToFileURL(importer).href;

    try {
      const openImporter = client.openDocument(importer);
      await vi.advanceTimersByTimeAsync(100);
      await openImporter;
      const openDependency = client.openDocument(dependency);
      await vi.advanceTimersByTimeAsync(100);
      await openDependency;
      state.diagnostics.set(importerUri, []);

      writeFileSync(dependency, "export const value = 'fresh';\n");
      await client.openDocument(importer);
      expect(state.diagnostics.has(importerUri)).toBe(false);

      let settled = false;
      const waiting = client.waitForDiagnostics(importer, 5_000).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(100);
      await Promise.resolve();
      expect(settled).toBe(false);

      const diagnostic = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        message: 'type error',
      };
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 2, diagnostics: [diagnostic] },
      });
      await waiting;

      expect(settled).toBe(true);
      expect(client.getDiagnostics(importer)).toEqual([diagnostic]);
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });

  it('invalidates non-focused importers and requests fresh diagnostics when queried', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const importer = join(workspace, 'a.ts');
    const changed = join(workspace, 'b.ts');
    const unrelated = join(workspace, 'c.ts');
    writeFileSync(importer, "import { value } from './b';\nexport const probe: string = value;\n");
    writeFileSync(changed, "export const value = 'old';\n");
    writeFileSync(unrelated, 'export const other = 1;\n');
    const stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true) });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    const state = client as unknown as {
      diagnostics: Map<string, unknown[]>;
      handleNotification: (notification: Record<string, unknown>) => void;
    };
    const importerUri = pathToFileURL(importer).href;

    try {
      for (const file of [importer, changed, unrelated]) {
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

      writeFileSync(changed, "export const value = 'fresh';\n");
      await client.openDocument(unrelated);
      expect(state.diagnostics.has(importerUri)).toBe(false);

      let settled = false;
      const waiting = client.waitForDiagnostics(importer, 5_000).then(() => {
        settled = true;
      });
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(settled).toBe(false);

      const diagnostic = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        message: 'type error',
      };
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 2, diagnostics: [diagnostic] },
      });
      await waiting;

      expect(settled).toBe(true);
      expect(client.getDiagnostics(importer)).toEqual([diagnostic]);
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });

  it('invalidates importers when the changed dependency is refreshed directly', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const importer = join(workspace, 'a.ts');
    const dependency = join(workspace, 'b.ts');
    writeFileSync(importer, "import { value } from './b';\nexport const probe: string = value;\n");
    writeFileSync(dependency, "export const value = 'old';\n");
    const stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true) });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    const state = client as unknown as {
      diagnostics: Map<string, unknown[]>;
      handleNotification: (notification: Record<string, unknown>) => void;
    };
    const importerUri = pathToFileURL(importer).href;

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
      await client.openDocument(dependency);
      expect(state.diagnostics.has(importerUri)).toBe(false);

      let settled = false;
      const waiting = client.waitForDiagnostics(importer, 5_000).then(() => {
        settled = true;
      });
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(settled).toBe(false);

      const diagnostic = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        message: 'type error',
      };
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 2, diagnostics: [diagnostic] },
      });
      await waiting;

      expect(settled).toBe(true);
      expect(client.getDiagnostics(importer)).toEqual([diagnostic]);
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });

  it('preserves fresh diagnostics published while a dependency refresh is blocked', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const importer = join(workspace, 'a.ts');
    const dependency = join(workspace, 'b.ts');
    const blocker = join(workspace, 'c.ts');
    writeFileSync(importer, "import { value } from './b';\nconst probe: string = value;\n");
    writeFileSync(dependency, "export const value = 'old';\n");
    writeFileSync(blocker, 'export const other = 1;\n');
    const writes: Array<Record<string, unknown>> = [];
    const stdin = Object.assign(new EventEmitter(), {
      write: vi.fn((message: string) => {
        writes.push(JSON.parse(message.slice(message.indexOf('\r\n\r\n') + 4)) as Record<string, unknown>);
        return true;
      }),
    });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    const state = client as unknown as {
      diagnostics: Map<string, unknown[]>;
      handleNotification: (notification: Record<string, unknown>) => void;
    };
    const importerUri = pathToFileURL(importer).href;
    const dependencyUri = pathToFileURL(dependency).href;
    const gate = deferred();

    try {
      for (const file of [importer, dependency, blocker]) {
        const opening = client.openDocument(file);
        await vi.advanceTimersByTimeAsync(100);
        await opening;
      }
      state.diagnostics.set(importerUri, []);

      let blockerStarted = false;
      const holdingBlocker = client.withOpenDocument(blocker, async () => {
        blockerStarted = true;
        await gate.promise;
      });
      for (let i = 0; i < 10 && !blockerStarted; i++) await Promise.resolve();
      expect(blockerStarted).toBe(true);

      writeFileSync(dependency, "export const value = 'fresh';\n");
      const refreshing = client.openDocument(importer);
      for (let i = 0; i < 20 && !writes.some((message) =>
        message.method === 'textDocument/didChange'
        && (message.params as { textDocument?: { uri?: string } } | undefined)?.textDocument?.uri === dependencyUri
      ); i++) {
        await Promise.resolve();
      }
      expect(writes.some((message) => message.method === 'textDocument/didChange')).toBe(true);

      const diagnostic = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        message: 'fresh importer error',
      };
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 1, diagnostics: [diagnostic] },
      });
      expect(client.getDiagnostics(importer)).toEqual([diagnostic]);

      gate.resolve();
      await holdingBlocker;
      await refreshing;

      expect(client.getDiagnostics(importer)).toEqual([diagnostic]);
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });
});

describe('LspClient concurrent pull diagnostics', () => {
  it('does not deadlock workers that hold different document queues', async () => {
    const client = new LspClient('/tmp', SERVER_CONFIG);
    vi.spyOn(client as unknown as { ensureDocumentOpen: (file: string) => Promise<void> }, 'ensureDocumentOpen')
      .mockResolvedValue();
    vi.spyOn(client as unknown as { closeTransientDocument: (file: string) => Promise<void> }, 'closeTransientDocument')
      .mockResolvedValue();
    const request = vi.spyOn(
      client as unknown as { request: (...args: unknown[]) => Promise<unknown> },
      'request'
    ).mockResolvedValue({ kind: 'full', items: [] });
    let timeout: ReturnType<typeof setTimeout> | undefined;

    try {
      const result = await Promise.race([
        Promise.all([
          client.withOpenDocument('/tmp/a.ts', () => client.pullDiagnostics('/tmp/a.ts')),
          client.withOpenDocument('/tmp/b.ts', () => client.pullDiagnostics('/tmp/b.ts')),
        ]),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('diagnostics deadlocked')), 500);
        }),
      ]);

      expect(result).toEqual([[], []]);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  });
});

describe('LspClient diagnostic versions', () => {
  it('ignores diagnostics published for a superseded document version', async () => {
    vi.useFakeTimers();
    const workspace = mkdtempSync(join(tmpdir(), 'lsp-client-diagnostic-version-'));
    const file = join(workspace, 'a.ts');
    writeFileSync(file, 'const value = 1;');
    const stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true) });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    const uri = pathToFileURL(file).href;
    const oldDiagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 1,
      message: 'old',
    };
    const freshDiagnostic = { ...oldDiagnostic, message: 'fresh' };
    const state = client as unknown as {
      handleNotification: (notification: Record<string, unknown>) => void;
    };

    try {
      const first = client.openDocument(file);
      await vi.advanceTimersByTimeAsync(100);
      await first;
      writeFileSync(file, 'const value = 2;');
      await client.openDocument(file);

      let settled = false;
      const waiting = client.waitForDiagnostics(file, 5_000).then(() => {
        settled = true;
      });
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri, version: 1, diagnostics: [oldDiagnostic] },
      });
      await Promise.resolve();

      expect(settled).toBe(false);
      expect(client.getDiagnostics(file)).toEqual([]);

      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri, version: 2, diagnostics: [freshDiagnostic] },
      });
      await waiting;

      expect(settled).toBe(true);
      expect(client.getDiagnostics(file)).toEqual([freshDiagnostic]);
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });
});

describe('LspClient diagnostic waiters', () => {
  it('keeps later waiters registered when an earlier waiter times out', async () => {
    vi.useFakeTimers();
    const client = new LspClient('/tmp', SERVER_CONFIG);
    const waiters = (client as unknown as {
      diagnosticWaiters: Map<string, Array<() => void>>;
    }).diagnosticWaiters;

    try {
      const first = client.waitForDiagnostics('/tmp/a.ts', 10);
      const second = client.waitForDiagnostics('/tmp/a.ts', 100);

      await vi.advanceTimersByTimeAsync(10);
      await first;
      expect(Array.from(waiters.values())[0]).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(90);
      await second;
      expect(waiters.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects waiters when the transport fails', async () => {
    const client = new LspClient('/tmp', SERVER_CONFIG);
    const waiting = client.waitForDiagnostics('/tmp/a.ts', 1_000);
    const rejection = expect(waiting).rejects.toThrow('transport failed');

    (client as unknown as { handleTransportFailure: (error: Error) => void })
      .handleTransportFailure(new Error('transport failed'));

    await rejection;
  });

  it('rejects diagnostic waits started after terminal transport failure', async () => {
    const client = new LspClient('/tmp', SERVER_CONFIG);
    const state = client as unknown as {
      documentOpenPromises: Map<string, Promise<void>>;
      documentOperationTails: Map<string, Promise<void>>;
      diagnostics: Map<string, unknown[]>;
      buffer: Buffer;
      handleTransportFailure: (error: Error) => void;
    };
    state.documentOpenPromises.set('file:///tmp/a.ts', Promise.resolve());
    state.documentOperationTails.set('file:///tmp/a.ts', Promise.resolve());
    state.diagnostics.set('file:///tmp/a.ts', []);
    state.buffer = Buffer.from('partial frame');
    state.handleTransportFailure(new Error('terminal transport failure'));

    await expect(client.waitForDiagnostics('/tmp/a.ts', 10)).rejects.toThrow('terminal transport failure');
    expect(state.documentOpenPromises.size).toBe(0);
    expect(state.documentOperationTails.size).toBe(0);
    expect(state.diagnostics.size).toBe(0);
    expect(state.buffer).toHaveLength(0);
  });
});

describe('LspClient edit snapshots during pending opens', () => {
  it('includes the text of a document whose didOpen is waiting for stdin drain', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const query = join(workspace, 'query.ts');
    const target = join(workspace, 'target.ts');
    const targetText = 'const x = 1;\nconst y = 2;\n';
    writeFileSync(query, 'export const query = 1;\n');
    writeFileSync(target, targetText);
    const stdin = Object.assign(new EventEmitter(), {
      write: vi.fn((message: string) => {
        const body = JSON.parse(message.slice(message.indexOf('\r\n\r\n') + 4)) as {
          method?: string;
          params?: { textDocument?: { uri?: string } };
        };
        return !(body.method === 'textDocument/didOpen'
          && body.params?.textDocument?.uri === pathToFileURL(target).href);
      }),
    });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    vi.spyOn(
      client as unknown as { request: (...args: unknown[]) => Promise<unknown> },
      'request'
    ).mockResolvedValue(null);
    let snapshotTarget: string | undefined;
    let pendingOpen: Promise<void> | undefined;

    try {
      const openQuery = client.openDocument(query);
      await vi.advanceTimersByTimeAsync(100);
      await openQuery;

      pendingOpen = client.openDocument(target);
      for (let i = 0; i < 10 && stdin.write.mock.calls.length < 2; i++) await Promise.resolve();
      expect(stdin.write).toHaveBeenCalledTimes(2);
      expect(client.getOpenDocumentText(target)).toBeUndefined();

      const symbols = client.documentSymbols(query, (openText) => {
        snapshotTarget = openText(target);
      });
      await vi.advanceTimersByTimeAsync(100);
      await symbols;
      expect(snapshotTarget).toBe(targetText);

      stdin.emit('drain');
      await vi.advanceTimersByTimeAsync(100);
      await pendingOpen;
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });
});

describe('LspClient multi-dependency diagnostics refresh', () => {
  it('invalidates intermediate diagnostics before each changed dependency notification', async () => {
    vi.useFakeTimers();
    const workspace = tempWorkspace();
    const importer = join(workspace, 'a.ts');
    const firstDep = join(workspace, 'b.ts');
    const secondDep = join(workspace, 'c.ts');
    writeFileSync(importer, "import { first } from './b';\nimport { second } from './c';\nexport const value = first + second;\n");
    writeFileSync(firstDep, 'export const first = 1;\n');
    writeFileSync(secondDep, 'export const second = 2;\n');
    const writes: Array<Record<string, unknown>> = [];
    const stdin = Object.assign(new EventEmitter(), {
      write: vi.fn((message: string) => {
        writes.push(JSON.parse(message.slice(message.indexOf('\r\n\r\n') + 4)) as Record<string, unknown>);
        return true;
      }),
    });
    const client = new LspClient(workspace, SERVER_CONFIG);
    (client as unknown as { process: { stdin: typeof stdin } }).process = { stdin };
    const state = client as unknown as {
      diagnostics: Map<string, unknown[]>;
      handleNotification: (notification: Record<string, unknown>) => void;
    };
    const importerUri = pathToFileURL(importer).href;
    const firstUri = pathToFileURL(firstDep).href;
    const gate = deferred();

    try {
      for (const file of [importer, firstDep, secondDep]) {
        const opening = client.openDocument(file);
        await vi.advanceTimersByTimeAsync(100);
        await opening;
      }
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 1, diagnostics: [] },
      });

      let secondStarted = false;
      const holdingSecond = client.withOpenDocument(secondDep, async () => {
        secondStarted = true;
        await gate.promise;
      });
      for (let i = 0; i < 10 && !secondStarted; i++) await Promise.resolve();
      expect(secondStarted).toBe(true);

      writeFileSync(firstDep, 'export const first = 3;\n');
      writeFileSync(secondDep, 'export const second = 4;\n');
      const refreshing = client.openDocument(importer);
      for (let i = 0; i < 20 && !writes.some((message) =>
        message.method === 'textDocument/didChange'
        && (message.params as { textDocument?: { uri?: string } } | undefined)?.textDocument?.uri === firstUri
      ); i++) {
        await Promise.resolve();
      }
      expect(writes.some((message) => message.method === 'textDocument/didChange')).toBe(true);

      // A clean publication triggered by the first dependency must not survive the second dependency's notification.
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 1, diagnostics: [] },
      });
      expect(client.getDiagnostics(importer)).toEqual([]);

      gate.resolve();
      await holdingSecond;
      await refreshing;
      expect(state.diagnostics.has(importerUri)).toBe(false);

      let settled = false;
      const waiting = client.waitForDiagnostics(importer, 5_000).then(() => {
        settled = true;
      });
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(settled).toBe(false);

      const diagnostic = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        message: 'type error',
      };
      state.handleNotification({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: importerUri, version: 2, diagnostics: [diagnostic] },
      });
      await waiting;

      expect(settled).toBe(true);
      expect(client.getDiagnostics(importer)).toEqual([diagnostic]);
    } finally {
      vi.useRealTimers();
      rmSync(workspace, { recursive: true });
    }
  });
});
