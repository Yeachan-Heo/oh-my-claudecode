import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

// Fake LSP client: the real client needs a language server process. Edits are
// applied to real files in a temp root, so the write path is exercised end to end.
const harness = vi.hoisted(() => ({ client: null as unknown }));

vi.mock('../lsp/index.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getServerForFile: () => ({ command: 'fake-lsp' }),
    lspClientManager: {
      runWithClientLease: async (_file: string, fn: (client: unknown) => Promise<unknown>) => fn(harness.client),
    },
  };
});

let root: string;
let savedSwitch: string | undefined;

function uriOf(path: string): string {
  return pathToFileURL(path).href;
}

function range(startLine: number, startChar: number, endLine: number, endChar: number) {
  return { start: { line: startLine, character: startChar }, end: { line: endLine, character: endChar } };
}

interface FakeOptions {
  rename?: unknown;
  symbols?: unknown;
  diagnostics?: unknown[];
}

function fakeClient(options: FakeOptions = {}) {
  return {
    rootDirectory: root,
    rename: vi.fn(async () => options.rename ?? null),
    documentSymbols: vi.fn(async () => options.symbols ?? null),
    openDocument: vi.fn(async () => undefined),
    closeDocument: vi.fn(async () => undefined),
    reloadOpenDocuments: vi.fn(async () => undefined),
    getOpenDocumentText: vi.fn(() => undefined),
    supportsPullDiagnostics: false,
    waitForDiagnostics: vi.fn(async () => undefined),
    getDiagnostics: vi.fn(() => options.diagnostics ?? []),
    pullDiagnostics: vi.fn(async () => []),
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-lsp-tools-apply-')));
  savedSwitch = process.env.OMC_LSP_APPLY;
  process.env.OMC_LSP_APPLY = '1';
  harness.client = null;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  if (savedSwitch === undefined) delete process.env.OMC_LSP_APPLY;
  else process.env.OMC_LSP_APPLY = savedSwitch;
  vi.resetModules();
});

describe('lsp_rename with apply', () => {
  it('writes the edits and reports files and edits when OMC_LSP_APPLY=1 and apply is true', async () => {
    const { lspRenameTool } = await import('../lsp-tools.js');
    const a = join(root, 'a.ts');
    const b = join(root, 'b.ts');
    writeFileSync(a, 'const foo = 1;\n');
    writeFileSync(b, 'foo();\nfoo();\n');
    const client = fakeClient({
      rename: {
        changes: {
          [uriOf(a)]: [{ range: range(0, 6, 0, 9), newText: 'bar' }],
          [uriOf(b)]: [
            { range: range(0, 0, 0, 3), newText: 'bar' },
            { range: range(1, 0, 1, 3), newText: 'bar' },
          ],
        },
      },
    });
    harness.client = client;

    const result = await lspRenameTool.handler({ file: a, line: 1, character: 6, newName: 'bar', apply: true });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('applied 2 file(s), 3 edit(s)');
    expect(readFileSync(a, 'utf-8')).toBe('const bar = 1;\n');
    expect(readFileSync(b, 'utf-8')).toBe('bar();\nbar();\n');
    expect(client.closeDocument).toHaveBeenCalledWith(a);
    expect(client.closeDocument).toHaveBeenCalledWith(b);
  });

  it('refuses an edit to /etc/x and changes no file', async () => {
    const { lspRenameTool } = await import('../lsp-tools.js');
    const a = join(root, 'a.ts');
    writeFileSync(a, 'foo\n');
    harness.client = fakeClient({
      rename: {
        changes: {
          [uriOf(a)]: [{ range: range(0, 0, 0, 3), newText: 'bar' }],
          'file:///etc/x': [{ range: range(0, 0, 0, 1), newText: 'x' }],
        },
      },
    });

    const result = await lspRenameTool.handler({ file: a, line: 1, character: 0, newName: 'bar', apply: true });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('refused');
    expect(readFileSync(a, 'utf-8')).toBe('foo\n');
  });

  it('refuses a Windows-1250 file with "not UTF-8"', async () => {
    const { lspRenameTool } = await import('../lsp-tools.js');
    const a = join(root, 'legacy.txt');
    writeFileSync(a, Buffer.from([0x66, 0x6f, 0x6f, 0x20, 0x9c, 0x0a]));
    harness.client = fakeClient({
      rename: { changes: { [uriOf(a)]: [{ range: range(0, 0, 0, 3), newText: 'bar' }] } },
    });

    const result = await lspRenameTool.handler({ file: a, line: 1, character: 0, newName: 'bar', apply: true });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not UTF-8');
  });

  it('returns the preview text when OMC_LSP_APPLY is unset', async () => {
    delete process.env.OMC_LSP_APPLY;
    const { lspRenameTool } = await import('../lsp-tools.js');
    const a = join(root, 'a.ts');
    writeFileSync(a, 'foo\n');
    const client = fakeClient({
      rename: { changes: { [uriOf(a)]: [{ range: range(0, 0, 0, 3), newText: 'bar' }] } },
    });
    harness.client = client;

    const result = await lspRenameTool.handler({ file: a, line: 1, character: 0, newName: 'bar', apply: true });

    expect(result.content[0].text).toContain('Note: Use the Edit tool to apply these changes.');
    expect(readFileSync(a, 'utf-8')).toBe('foo\n');
    expect(client.closeDocument).not.toHaveBeenCalled();
  });

  it('returns the preview text when apply is omitted', async () => {
    const { lspRenameTool } = await import('../lsp-tools.js');
    const a = join(root, 'a.ts');
    writeFileSync(a, 'foo\n');
    harness.client = fakeClient({
      rename: { changes: { [uriOf(a)]: [{ range: range(0, 0, 0, 3), newText: 'bar' }] } },
    });

    const result = await lspRenameTool.handler({ file: a, line: 1, character: 0, newName: 'bar' });

    expect(result.content[0].text).toContain('Note: Use the Edit tool to apply these changes.');
    expect(readFileSync(a, 'utf-8')).toBe('foo\n');
  });
});

describe('lsp_replace_symbol', () => {
  const source = 'const x = 1;\nfunction add(a, b) {\n  return a + b;\n}\nconst y = 2;\n';
  const newBody = 'function add(a, b) {\n  return a + b + 0;\n}';

  it('is registered only when OMC_LSP_APPLY=1', async () => {
    delete process.env.OMC_LSP_APPLY;
    let mod = await import('../lsp-tools.js');
    expect(mod.lspTools.map((tool) => tool.name)).not.toContain('lsp_replace_symbol');

    vi.resetModules();
    process.env.OMC_LSP_APPLY = '1';
    mod = await import('../lsp-tools.js');
    expect(mod.lspTools.map((tool) => tool.name)).toContain('lsp_replace_symbol');
  });

  it('replaces a symbol when the workspace root is a link and the file is named through it', async () => {
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const real = join(root, 'proj');
    mkdirSync(real);
    const linkRoot = join(root, 'proj-link');
    symlinkSync(real, linkRoot);
    const file = join(real, 'math.ts');
    writeFileSync(file, source);
    harness.client = {
      ...fakeClient({
        symbols: [{ name: 'add', kind: 12, range: range(1, 0, 3, 1), selectionRange: range(1, 9, 1, 12) }],
      }),
      rootDirectory: linkRoot,
    };

    const result = await lspReplaceSymbolTool.handler({ file: join(linkRoot, 'math.ts'), symbol: 'add', new_body: newBody });

    expect(result.isError).toBeUndefined();
    expect(readFileSync(file, 'utf-8')).toBe(`const x = 1;\n${newBody}\nconst y = 2;\n`);
  });

  it('refuses to run when OMC_LSP_APPLY is unset and leaves the file unchanged', async () => {
    delete process.env.OMC_LSP_APPLY;
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const file = join(root, 'math.ts');
    writeFileSync(file, source);
    // The outline has the symbol, so without the switch the tool would reach the write.
    const client = fakeClient({
      symbols: [{ name: 'add', kind: 12, range: range(1, 0, 3, 1), selectionRange: range(1, 9, 1, 12) }],
    });
    harness.client = client;

    const result = await lspReplaceSymbolTool.handler({ file, symbol: 'add', new_body: newBody });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('OMC_LSP_APPLY');
    expect(client.documentSymbols).not.toHaveBeenCalled();
    expect(client.reloadOpenDocuments).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf-8')).toBe(source);
  });

  it('replaces the body of the one matching symbol and keeps the rest of the file byte for byte', async () => {
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const file = join(root, 'math.ts');
    writeFileSync(file, source);
    const client = fakeClient({
      symbols: [{ name: 'add', kind: 12, range: range(1, 0, 3, 1), selectionRange: range(1, 9, 1, 12) }],
    });
    harness.client = client;

    const result = await lspReplaceSymbolTool.handler({ file, symbol: 'add', new_body: newBody });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('applied 1 file(s), 1 edit(s)');
    expect(readFileSync(file, 'utf-8')).toBe(`const x = 1;\n${newBody}\nconst y = 2;\n`);
    expect(client.closeDocument).toHaveBeenCalledWith(file);
    expect(client.openDocument).toHaveBeenCalledWith(file);
  });

  it('finds a flat SymbolInformation by its location range', async () => {
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const file = join(root, 'math.ts');
    writeFileSync(file, source);
    harness.client = fakeClient({
      symbols: [{ name: 'add', kind: 12, location: { uri: uriOf(file), range: range(1, 0, 3, 1) } }],
    });

    const result = await lspReplaceSymbolTool.handler({ file, symbol: 'add', new_body: newBody });

    expect(result.isError).toBeUndefined();
    expect(readFileSync(file, 'utf-8')).toBe(`const x = 1;\n${newBody}\nconst y = 2;\n`);
  });

  it('refuses two symbols with the same name, lists them, and changes nothing', async () => {
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const file = join(root, 'math.ts');
    writeFileSync(file, source);
    harness.client = fakeClient({
      symbols: [
        {
          name: 'Calc', kind: 5, range: range(0, 0, 4, 1), selectionRange: range(0, 0, 0, 4),
          children: [{ name: 'add', kind: 6, range: range(1, 0, 3, 1), selectionRange: range(1, 0, 1, 3) }],
        },
        { name: 'add', kind: 12, range: range(1, 0, 3, 1), selectionRange: range(1, 9, 1, 12) },
      ],
    });

    const result = await lspReplaceSymbolTool.handler({ file, symbol: 'add', new_body: newBody });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('matches 2 symbols');
    expect(result.content[0].text).toContain('lines 2, 2');
    expect(readFileSync(file, 'utf-8')).toBe(source);
  });

  it('refuses a missing symbol and lists the symbols in the file', async () => {
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const file = join(root, 'math.ts');
    writeFileSync(file, source);
    harness.client = fakeClient({
      symbols: [{ name: 'sub', kind: 12, range: range(1, 0, 3, 1), selectionRange: range(1, 9, 1, 12) }],
    });

    const result = await lspReplaceSymbolTool.handler({ file, symbol: 'add', new_body: newBody });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not found');
    expect(result.content[0].text).toContain('sub');
    expect(readFileSync(file, 'utf-8')).toBe(source);
  });

  it('returns diagnostics for the file after the write', async () => {
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const file = join(root, 'math.ts');
    writeFileSync(file, source);
    harness.client = fakeClient({
      symbols: [{ name: 'add', kind: 12, range: range(1, 0, 3, 1), selectionRange: range(1, 9, 1, 12) }],
      diagnostics: [{ range: range(1, 0, 1, 5), severity: 1, message: 'boom' }],
    });

    const result = await lspReplaceSymbolTool.handler({ file, symbol: 'add', new_body: newBody });

    expect(result.content[0].text).toContain('Found 1 diagnostic(s)');
    expect(result.content[0].text).toContain('boom');
  });
});

/**
 * A server copy of documents that is read from disk when opened and kept until closed or reloaded, as the real client does.
 * Outline and rename positions come from that copy, so an edit made on disk after the open must not reach the answer.
 */
function serverCopyClient(file: string) {
  let server: string | undefined;
  const read = () => readFileSync(file, 'utf-8');
  return {
    rootDirectory: root,
    openDocument: vi.fn(async (path: string) => { if (path === file && server === undefined) server = read(); }),
    closeDocument: vi.fn(async () => { server = undefined; }),
    reloadOpenDocuments: vi.fn(async () => { if (server !== undefined) server = read(); }),
    getOpenDocumentText: vi.fn(() => server),
    supportsPullDiagnostics: false,
    waitForDiagnostics: vi.fn(async () => undefined),
    getDiagnostics: vi.fn(() => []),
    pullDiagnostics: vi.fn(async () => []),
    documentSymbols: vi.fn(async () => {
      const lines = (server ?? '').split('\n');
      const start = lines.findIndex((line) => line.startsWith('function add'));
      if (start < 0) return [];
      const end = lines.indexOf('}', start);
      return [{ name: 'add', kind: 12, range: range(start, 0, end, 1), selectionRange: range(start, 9, start, 12) }];
    }),
    rename: vi.fn(async () => {
      const lines = (server ?? '').split('\n');
      const line = lines.findIndex((text) => text.includes('foo'));
      if (line < 0) return null;
      return { changes: { [uriOf(file)]: [{ range: range(line, 6, line, 9), newText: 'bar' }] } };
    }),
  };
}

describe('LSP apply after the file changed on disk', () => {
  const source = 'const x = 1;\nfunction add(a, b) {\n  return a + b;\n}\nconst y = 2;\n';
  const newBody = 'function add(a, b) {\n  return a + b + 0;\n}';

  it('lsp_replace_symbol edits the symbol where it is now, after lines were added above it with the Edit tool', async () => {
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const file = join(root, 'math.ts');
    writeFileSync(file, source);
    const client = serverCopyClient(file);
    harness.client = client;
    await client.openDocument(file);
    // The agent edits the file after the server read it: two lines added above the function.
    writeFileSync(file, `// one\n// two\n${source}`);

    const result = await lspReplaceSymbolTool.handler({ file, symbol: 'add', new_body: newBody });

    expect(result.isError).toBeUndefined();
    expect(readFileSync(file, 'utf-8')).toBe(`// one\n// two\nconst x = 1;\n${newBody}\nconst y = 2;\n`);
  });

  it('lsp_rename with apply true renames in the file as it is now, not as the server read it first', async () => {
    const { lspRenameTool } = await import('../lsp-tools.js');
    const file = join(root, 'a.ts');
    writeFileSync(file, 'const foo = 1;\n');
    const client = serverCopyClient(file);
    harness.client = client;
    await client.openDocument(file);
    writeFileSync(file, '// added\nconst foo = 1;\n');

    const result = await lspRenameTool.handler({ file, line: 1, character: 6, newName: 'bar', apply: true });

    expect(result.isError).toBeUndefined();
    expect(readFileSync(file, 'utf-8')).toBe('// added\nconst bar = 1;\n');
  });

  it('refuses rename apply when another request refreshes the client while the rename is in flight', async () => {
    const { lspRenameTool } = await import('../lsp-tools.js');
    const file = join(root, 'a.ts');
    const atRequest = 'let x = 1;\n';
    const refreshed = 'let y = 0; let x = 1;\n';
    writeFileSync(file, atRequest);
    let current = atRequest;
    harness.client = {
      rootDirectory: root,
      openDocument: vi.fn(async () => undefined),
      closeDocument: vi.fn(async () => undefined),
      reloadOpenDocuments: vi.fn(async () => undefined),
      getOpenDocumentText: vi.fn(() => current),
      supportsPullDiagnostics: false,
      waitForDiagnostics: vi.fn(async () => undefined),
      getDiagnostics: vi.fn(() => []),
      pullDiagnostics: vi.fn(async () => []),
      documentSymbols: vi.fn(async () => []),
      rename: vi.fn(async (
        _file: string,
        _line: number,
        _character: number,
        _newName: string,
        capture?: (openText: (path: string) => string | undefined) => void,
      ) => {
        capture?.(() => atRequest);
        // Another session edits the file and refreshes the shared client while this rename awaits its reply.
        writeFileSync(file, refreshed);
        current = refreshed;
        return { changes: { [uriOf(file)]: [{ range: range(0, 4, 0, 5), newText: 'z' }] } };
      }),
    };

    const result = await lspRenameTool.handler({ file, line: 1, character: 5, newName: 'z', apply: true });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('changed since the language server read it');
    expect(readFileSync(file, 'utf-8')).toBe(refreshed);
  });

  it('refuses symbol replacement when another request refreshes the client while the outline is in flight', async () => {
    const { lspReplaceSymbolTool } = await import('../lsp-tools.js');
    const file = join(root, 'math.ts');
    const atRequest = 'function add(a, b) {\n  return a + b;\n}\n';
    const refreshed = 'let y = 0;\nfunction add(a, b) {\n  return a + b;\n}\n';
    writeFileSync(file, atRequest);
    let current = atRequest;
    harness.client = {
      rootDirectory: root,
      openDocument: vi.fn(async () => undefined),
      closeDocument: vi.fn(async () => undefined),
      reloadOpenDocuments: vi.fn(async () => undefined),
      getOpenDocumentText: vi.fn(() => current),
      supportsPullDiagnostics: false,
      waitForDiagnostics: vi.fn(async () => undefined),
      getDiagnostics: vi.fn(() => []),
      pullDiagnostics: vi.fn(async () => []),
      documentSymbols: vi.fn(async (_file: string, capture?: (openText: (path: string) => string | undefined) => void) => {
        capture?.(() => atRequest);
        writeFileSync(file, refreshed);
        current = refreshed;
        return [{ name: 'add', kind: 12, range: range(0, 0, 2, 1), selectionRange: range(0, 9, 0, 12) }];
      }),
      rename: vi.fn(async () => null),
    };

    const result = await lspReplaceSymbolTool.handler({
      file,
      symbol: 'add',
      new_body: 'function add(a, b) {\n  return a + b + 0;\n}',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('changed since the language server read it');
    expect(readFileSync(file, 'utf-8')).toBe(refreshed);
  });
});
