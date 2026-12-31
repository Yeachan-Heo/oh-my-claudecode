import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { snapshotTag } from '../../../scripts/lib/edit-apply.mjs';
import { getSgModule } from '../../tools/ast-tools.js';
import { editTools } from '../../tools/edit-tools.js';

const sandbox = vi.hoisted(() => ({ root: '' }));

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/worktree-paths.js')>('../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => sandbox.root) };
});

let root = '';
let home = '';
let savedHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'edit-missing-token-'));
  home = mkdtempSync(join(tmpdir(), 'edit-missing-token-home-'));
  sandbox.root = root;
  savedHome = process.env.HOME;
  process.env.HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

async function edit(input: string): Promise<{ text: string; isError: boolean }> {
  const tool = editTools.find((t) => t.name === 'edit_file');
  if (!tool) throw new Error('edit_file is not registered');
  const result = await tool.handler({ input });
  return { text: result.content[0].text, isError: result.isError === true };
}

describe('edit_file and a token the parser inserts', () => {
  it('refuses an edit that cuts the closing brace of a function, which the parser repairs with a MISSING token', async (t) => {
    if ((await getSgModule()) === null) return t.skip('@ast-grep/napi is not available');
    const text = 'function f() {\n  return 1;\n}\n';
    writeFileSync(join(root, 'a.ts'), text);
    const result = await edit(`[a.ts#${snapshotTag(text)}]\nCUT 3.=3`);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('would not parse');
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe(text);
  });

  it('writes an edit that empties a file, since the empty root node is not a missing token', async (t) => {
    if ((await getSgModule()) === null) return t.skip('@ast-grep/napi is not available');
    const text = 'export const a = 1;\n';
    writeFileSync(join(root, 'a.ts'), text);
    const result = await edit(`[a.ts#${snapshotTag(text)}]\nCUT 1.=1`);
    expect(result.isError).toBe(false);
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('');
  });

  it('writes an edit that fills an empty file, which has no parse error to compare against', async (t) => {
    if ((await getSgModule()) === null) return t.skip('@ast-grep/napi is not available');
    const text = '';
    writeFileSync(join(root, 'a.ts'), text);
    const result = await edit(`[a.ts#${snapshotTag(text)}]\nPUT >0:\n+export const a = 1;`);
    expect(result.isError).toBe(false);
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('export const a = 1;');
  });

  it('writes an edit that adds an empty script element to an HTML file', async (t) => {
    if ((await getSgModule()) === null) return t.skip('@ast-grep/napi is not available');
    const text = '<html>\n<body>\n</body>\n</html>\n';
    writeFileSync(join(root, 'page.html'), text);
    const result = await edit(`[page.html#${snapshotTag(text)}]\nPUT >2:\n+<script></script>`);
    expect(result.isError).toBe(false);
    expect(readFileSync(join(root, 'page.html'), 'utf8')).toBe('<html>\n<body>\n<script></script>\n</body>\n</html>\n');
  });
});
