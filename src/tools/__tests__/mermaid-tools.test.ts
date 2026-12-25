import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildOptInTools } from '../opt-in-tools.js';
import type { ToolDef } from '../../mcp/tool-registry.js';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
const WORKER_SCRIPT = join(PROJECT_ROOT, 'bridge', 'tool-worker.cjs');
// beautiful-mermaid reads the header alone on its line: `graph LR; A --> B` is rejected as an invalid header.
const FLOW = 'graph LR\nA --> B';

let stateRoot = '';
let previousStateDir: string | undefined;

function renderTool(): ToolDef {
  const tool = buildOptInTools({ OMC_ENABLE_TOOLS: 'mermaid' }).find((t) => t.name === 'render_mermaid');
  if (!tool) throw new Error('render_mermaid is not registered with OMC_ENABLE_TOOLS=mermaid');
  return tool;
}

/** The path named on the last line of a render result: `Saved artifact: <path>`. */
function artifactOf(text: string): string {
  const match = /^Saved artifact: (.+)$/.exec(text.split('\n').at(-1) ?? '');
  if (!match) throw new Error(`no artifact line in result: ${text}`);
  return match[1];
}

function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

beforeAll(() => {
  // Rebuild the worker bundle from the sources under test: a stale bridge/tool-worker.cjs would hide the change.
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs'], { cwd: PROJECT_ROOT, stdio: 'pipe', timeout: 60_000 });
  // Artifacts go to a temporary state root, so a run cannot overwrite or delete artifacts in the checkout.
  stateRoot = mkdtempSync(join(tmpdir(), 'omc-mermaid-artifacts-'));
  previousStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = stateRoot;
}, 60_000);

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  if (stateRoot) rmSync(stateRoot, { recursive: true, force: true });
});

describe('render_mermaid registration', () => {
  it('is off by default and registered by the mermaid group', () => {
    expect(buildOptInTools({})).toEqual([]);
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'mermaid' }).map((t) => t.name)).toEqual(['render_mermaid']);
  });

  it('is not read-only and tagged with the mermaid category', () => {
    // Every successful render writes an artifact file, so the tool is not read-only.
    expect(renderTool().annotations?.readOnlyHint).toBe(false);
    expect(renderTool().category).toBe('mermaid');
  });

  it('limits the diagram to 20000 characters and the spacing options to 0 to 20', () => {
    const schema = z.object(renderTool().schema as z.ZodRawShape);
    expect(schema.safeParse({ mermaid: 'x'.repeat(20_001) }).success).toBe(false);
    expect(schema.safeParse({ mermaid: FLOW, config: { paddingX: 21 } }).success).toBe(false);
    expect(schema.safeParse({ mermaid: FLOW, config: { useAscii: true, paddingX: 0 } }).success).toBe(true);
  });
});

describe('render_mermaid output', () => {
  it('renders a flowchart to text and saves the full text as an artifact', async () => {
    const result = await renderTool().handler({ mermaid: FLOW });
    const text = result.content[0].text;
    expect(result.isError).toBeFalsy();
    expect(text).toContain('A');
    expect(text).toContain('B');
    expect(text.includes('─') || text.includes('│')).toBe(true);
    const path = artifactOf(text);
    expect(path).toMatch(/[\\/]artifacts[\\/]mermaid[\\/][0-9a-f]{12}\.txt$/);
    expect(path.startsWith(stateRoot)).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it('renders ASCII only with useAscii and saves a second artifact under another name', async () => {
    const plain = await renderTool().handler({ mermaid: FLOW });
    const ascii = await renderTool().handler({ mermaid: FLOW, config: { useAscii: true } });
    const diagram = ascii.content[0].text.split('\n').slice(0, -1).join('\n');
    expect(ascii.isError).toBeFalsy();
    expect(/^[\x00-\x7f]*$/.test(diagram)).toBe(true);
    expect(artifactOf(ascii.content[0].text)).not.toBe(artifactOf(plain.content[0].text));
  });

  it('caps a large multibyte result, keeps the artifact footer, and saves the full text', async () => {
    const diagram = 'é'.repeat(20_000);
    vi.resetModules();
    const runInWorker = vi.fn(async () => diagram);
    vi.doMock('../run-in-worker.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../run-in-worker.js')>()),
      runInWorker,
    }));
    try {
      const { buildOptInTools: buildWithLargeRender } = await import('../opt-in-tools.js');
      const tool = buildWithLargeRender({ OMC_ENABLE_TOOLS: 'mermaid' }).find((t) => t.name === 'render_mermaid');
      const result = await tool?.handler({ mermaid: FLOW });
      const text = result?.content[0].text ?? '';
      expect(result?.isError).toBeFalsy();
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(16 * 1024);
      expect(text).not.toContain('\uFFFD');
      const lines = text.split('\n');
      expect(lines.at(-2)).toMatch(/^\[\d+ bytes cut\]$/);
      expect(lines.at(-1)).toMatch(/^Saved artifact: /);
      const path = artifactOf(text);
      expect(statSync(path).size).toBe(Buffer.byteLength(diagram, 'utf8'));
      expect(readFileSync(path, 'utf8')).toBe(diagram);
    } finally {
      vi.doUnmock('../run-in-worker.js');
      vi.resetModules();
    }
  });

  it('reports a Mermaid syntax error as an error without a stack', async () => {
    const result = await renderTool().handler({ mermaid: 'to nie jest mermaid {{' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toMatch(/\n\s+at /);
  });

  it('keeps the rendered diagram when the artifact cannot be saved', async () => {
    vi.resetModules();
    vi.doMock('fs', async (importOriginal) => ({
      ...(await importOriginal<typeof import('fs')>()),
      writeFileSync: () => {
        throw new Error('disk full');
      },
    }));
    try {
      const { buildOptInTools: buildWithUnwritableState } = await import('../opt-in-tools.js');
      const tool = buildWithUnwritableState({ OMC_ENABLE_TOOLS: 'mermaid' }).find((t) => t.name === 'render_mermaid');
      const result = await tool?.handler({ mermaid: FLOW });
      const text = result?.content[0].text ?? '';
      expect(result?.isError).toBeFalsy();
      expect(text).toContain('A');
      expect(text).toContain('B');
      expect(text.split('\n').at(-1)).toBe('Artifact not saved: disk full');
      expect(text).not.toContain('Saved artifact:');
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('reports a render that passes the time limit, and the next render still works', async () => {
    const { createRenderMermaidTool } = await import('../mermaid-tools.js');
    const late = await createRenderMermaidTool(1).handler({ mermaid: FLOW });
    expect(late.isError).toBe(true);
    expect(late.content[0].text).toMatch(/timed out/);
    const next = await renderTool().handler({ mermaid: FLOW });
    expect(next.isError).toBeFalsy();
    artifactOf(next.content[0].text);
  }, 20_000);
});

describe('render_mermaid handler checks its arguments', () => {
  it('refuses a diagram over 20000 characters or a spacing over 20 before any render runs', async () => {
    // The standalone server calls the handler without a schema parse, so the handler checks the arguments itself.
    vi.resetModules();
    const runInWorker = vi.fn(async () => {
      throw new Error('the renderer must not run');
    });
    vi.doMock('../run-in-worker.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../run-in-worker.js')>()),
      runInWorker,
    }));
    try {
      const { buildOptInTools: buildWithMock } = await import('../opt-in-tools.js');
      const tool = buildWithMock({ OMC_ENABLE_TOOLS: 'mermaid' }).find((t) => t.name === 'render_mermaid');
      if (!tool) throw new Error('render_mermaid is not registered with OMC_ENABLE_TOOLS=mermaid');
      const long = await tool.handler({ mermaid: 'x'.repeat(20_001) });
      const spaced = await tool.handler({ mermaid: FLOW, config: { paddingX: 21 } });
      for (const result of [long, spaced]) {
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Invalid arguments/);
      }
      expect(runInWorker).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../run-in-worker.js');
      vi.resetModules();
    }
  });
});

describe('render_mermaid without a built worker bundle', () => {
  it('runs the renderer in a fallback worker', async () => {
    vi.resetModules();
    vi.doMock('../run-in-worker.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../run-in-worker.js')>()),
      toolWorkerScriptPath: () => {
        throw new Error('Tool worker script not found');
      },
    }));
    try {
      const { buildOptInTools: buildWithoutWorker } = await import('../opt-in-tools.js');
      const tool = buildWithoutWorker({ OMC_ENABLE_TOOLS: 'mermaid' }).find((t) => t.name === 'render_mermaid');
      const result = await tool?.handler({ mermaid: FLOW });
      expect(result?.isError).toBeFalsy();
      expect(result?.content[0].text).toContain('A');
      artifactOf(result?.content[0].text ?? '');
    } finally {
      vi.doUnmock('../run-in-worker.js');
      vi.resetModules();
    }
  });

  it('runs the renderer in a fallback worker when the worker bundle lacks the mermaid task', async () => {
    vi.resetModules();
    const runInWorker = vi.fn(async () => {
      throw new Error('Unknown tool task: mermaid');
    });
    vi.doMock('../run-in-worker.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../run-in-worker.js')>()),
      runInWorker,
    }));
    try {
      const { buildOptInTools: buildWithStaleWorker } = await import('../opt-in-tools.js');
      const tool = buildWithStaleWorker({ OMC_ENABLE_TOOLS: 'mermaid' }).find((t) => t.name === 'render_mermaid');
      const result = await tool?.handler({ mermaid: FLOW });
      expect(runInWorker).toHaveBeenCalledWith('mermaid', expect.anything(), expect.any(Number));
      expect(result?.isError).toBeFalsy();
      expect(result?.content[0].text).toContain('A');
      artifactOf(result?.content[0].text ?? '');
    } finally {
      vi.doUnmock('../run-in-worker.js');
      vi.resetModules();
    }
  });

  it('reports a missing module resolver without writing an artifact', async () => {
    vi.resetModules();
    vi.doMock('../run-in-worker.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../run-in-worker.js')>()),
      toolWorkerScriptPath: () => {
        throw new Error('Tool worker script not found');
      },
    }));
    const before = filesIn(stateRoot);
    try {
      const { createRenderMermaidTool } = await import('../mermaid-tools.js');
      const result = await createRenderMermaidTool(1000, null).handler({ mermaid: FLOW });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Mermaid renderer is not available; run `npm run build`');
      expect(result.content[0].text).toContain('module resolution is unavailable');
      expect(filesIn(stateRoot)).toEqual(before);
    } finally {
      vi.doUnmock('../run-in-worker.js');
      vi.resetModules();
    }
  });

  it('reports a failed renderer resolution without writing an artifact', async () => {
    vi.resetModules();
    vi.doMock('../run-in-worker.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../run-in-worker.js')>()),
      toolWorkerScriptPath: () => {
        throw new Error('Tool worker script not found');
      },
    }));
    const before = filesIn(stateRoot);
    try {
      const { createRenderMermaidTool } = await import('../mermaid-tools.js');
      const result = await createRenderMermaidTool(1000, () => {
        throw new Error('cannot resolve beautiful-mermaid');
      }).handler({ mermaid: FLOW });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Mermaid renderer is not available; run `npm run build`');
      expect(result.content[0].text).toContain('cannot resolve beautiful-mermaid');
      expect(filesIn(stateRoot)).toEqual(before);
    } finally {
      vi.doUnmock('../run-in-worker.js');
      vi.resetModules();
    }
  });

  it('reports a fallback renderer error without a stack or an artifact', async () => {
    vi.resetModules();
    vi.doMock('../run-in-worker.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../run-in-worker.js')>()),
      toolWorkerScriptPath: () => {
        throw new Error('Tool worker script not found');
      },
    }));
    const before = filesIn(stateRoot);
    try {
      const { buildOptInTools: buildFallback } = await import('../opt-in-tools.js');
      const tool = buildFallback({ OMC_ENABLE_TOOLS: 'mermaid' }).find((t) => t.name === 'render_mermaid');
      const result = await tool?.handler({ mermaid: 'to nie jest mermaid {{' });
      expect(result?.isError).toBe(true);
      expect(result?.content[0].text).not.toMatch(/\n\s+at /);
      expect(filesIn(stateRoot)).toEqual(before);
    } finally {
      vi.doUnmock('../run-in-worker.js');
      vi.resetModules();
    }
  });

  it('enforces the time limit on the fallback worker', async () => {
    vi.resetModules();
    vi.doMock('../run-in-worker.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../run-in-worker.js')>()),
      toolWorkerScriptPath: () => {
        throw new Error('Tool worker script not found');
      },
    }));
    try {
      const { createRenderMermaidTool } = await import('../mermaid-tools.js');
      const late = await createRenderMermaidTool(1).handler({ mermaid: FLOW });
      expect(late.isError).toBe(true);
      expect(late.content[0].text).toMatch(/timed out/);
    } finally {
      vi.doUnmock('../run-in-worker.js');
      vi.resetModules();
    }
  }, 20_000);
});

describe('Mermaid renderer bundles', () => {
  it('keeps the renderer dependency out of the MCP server bundle', async () => {
    // Bundles the server entry in memory with the external list of scripts/build-mcp-server.mjs. bridge/mcp-server.cjs
    // is tracked, so the test does not write it.
    const result = await esbuild.build({
      entryPoints: [join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')],
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      write: false,
      logLevel: 'silent',
      metafile: true,
      mainFields: ['module', 'main'],
      external: [
        'fs', 'path', 'os', 'util', 'stream', 'events', 'buffer', 'crypto', 'http', 'https', 'url',
        'child_process', 'assert', 'module', 'net', 'tls', 'dns', 'readline', 'tty', 'worker_threads',
        '@ast-grep/napi', 'better-sqlite3', '@discordjs/rest', '@discordjs/voice', '@discordjs/ws', 'opusscript',
      ],
    });
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.filter((path) => /node_modules\/(elkjs|beautiful-mermaid)\//.test(path))).toEqual([]);
  }, 60_000);

  it('puts the renderer into the tool worker bundle, which stays under 6 MB (3.68 MB with elkjs 0.11.1)', () => {
    const source = readFileSync(WORKER_SCRIPT, 'utf8');
    const bytes = statSync(WORKER_SCRIPT).size;
    expect(source, `bridge/tool-worker.cjs is ${bytes} bytes`).toContain('renderMermaidASCII');
    expect(bytes).toBeLessThan(6 * 1024 * 1024);
  });

  it('names elkjs and its Eclipse Public License 2.0 in the shipped LICENSE', () => {
    const license = readFileSync(join(PROJECT_ROOT, 'LICENSE'), 'utf8');
    expect(license).toContain('elkjs');
    expect(license).toContain('Eclipse Public License 2.0');
    // MIT and BSD-2-Clause require the copyright notice and the permission text to travel with the bundle.
    expect(license).toContain('Copyright (c) 2026 Craft Docs');
    expect(license).toContain('Permission is hereby granted, free of charge');
    expect(license).toContain('Copyright (c) Felix Böhm');
    expect(license).toContain('Redistributions in binary form must reproduce the above copyright notice');
  });
});
