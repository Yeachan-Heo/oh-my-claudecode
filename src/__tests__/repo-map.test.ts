import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { z } from 'zod';

// The native ast-grep runtime is wrapped: tests count parses and can make the runtime unavailable.
const sgState = vi.hoisted(() => ({ available: true, parses: 0 }));

vi.mock('../tools/ast-tools.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/ast-tools.js')>();
  return {
    ...actual,
    getSgModule: async () => {
      if (!sgState.available) return null;
      const sg = await actual.getSgModule();
      if (!sg) return null;
      return {
        ...sg,
        parse: (...args: Parameters<typeof sg.parse>) => {
          sgState.parses += 1;
          return sg.parse(...args);
        },
      };
    },
  };
});

import { AST_GREP_RECOVERY_GUIDANCE } from '../tools/ast-tools.js';
import { repoMapTool } from '../tools/repo-map-tools.js';
import { buildAllTools, getEnabledTools } from '../mcp/tool-registry.js';
import { getOmcRoot } from '../lib/worktree-paths.js';

// a.ts defines parse and is called from b.ts, c.ts and d.ts; e.ts defines a helper nobody calls.
const FILES: Record<string, string> = {
  'a.ts': [
    'export function parse(x: string): number {',
    '  return x.length;',
    '}',
    '',
    'export function parseHeader(line: string, separator: string): string[] {',
    '  return line.split(separator);',
    '}',
    '',
    'export function parseFooter(line: string, marker: string): string {',
    '  return line.slice(line.indexOf(marker));',
    '}',
    '',
    'export function parseRecord(fields: string[], width: number): Record<string, string> {',
    '  return Object.fromEntries(fields.map((f, i) => [String(i), f.padEnd(width)]));',
    '}',
    '',
  ].join('\n'),
  'b.ts': 'import { parse } from "./a";\n\nparse("1");\n',
  'c.ts': 'import { parse } from "./a";\n\nparse("2");\n',
  'd.ts': 'import { parse } from "./a";\n\nparse("3");\n',
  'e.ts': 'export function unusedHelper(): void {}\n',
};

let dir: string;

function writeFixture(): void {
  for (const [name, content] of Object.entries(FILES)) {
    writeFileSync(join(dir, name), content);
  }
}

async function run(args: Record<string, unknown>): Promise<string> {
  const result = await repoMapTool.handler(args as never);
  return result.content[0].text;
}

/** The body of a repo map: every line after the header line. */
function bodyOf(text: string): string {
  return text.split('\n').slice(1).join('\n');
}

beforeEach(() => {
  sgState.available = true;
  sgState.parses = 0;
  dir = mkdtempSync(join(tmpdir(), 'repo-map-'));
  writeFixture();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('repo_map', () => {
  it('ranks the file that is called most first and keeps its definition line within the budget', async () => {
    const text = await run({ path: dir, budget_tokens: 60 });

    expect(text.split('\n')[0]).toMatch(/^# Repo map/);
    const body = bodyOf(text);
    expect(body.startsWith('a.ts:')).toBe(true);
    expect(body).toContain('L1 export function parse(x: string): number');
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(60 * 4);
    expect(body).not.toContain('e.ts');
  });

  it('puts the focus file first', async () => {
    const text = await run({ path: dir, focus: ['e.ts'], budget_tokens: 60 });

    expect(bodyOf(text).startsWith('e.ts:')).toBe(true);
  });

  it('parses nothing on a second call when no file changed', async () => {
    await run({ path: dir, budget_tokens: 1024 });
    const parsesAfterFirst = sgState.parses;
    expect(parsesAfterFirst).toBeGreaterThan(0);

    await run({ path: dir, budget_tokens: 1024 });

    expect(sgState.parses - parsesAfterFirst).toBe(0);
  });

  it('parses again only the file whose size changed', async () => {
    await run({ path: dir, budget_tokens: 1024 });
    const parsesAfterFirst = sgState.parses;

    writeFileSync(join(dir, 'e.ts'), 'export function unusedHelper(): void {}\nexport const extra = 1;\n');
    await run({ path: dir, budget_tokens: 1024 });

    expect(sgState.parses - parsesAfterFirst).toBe(1);
  });

  it('keeps one cache file for the scanned folder in the state directory', async () => {
    const cacheDir = join(getOmcRoot(dir), 'state', 'repo-map');
    const cacheFiles = () => {
      try {
        return readdirSync(cacheDir).filter((name) => name.endsWith('.json')).length;
      } catch {
        return 0;
      }
    };
    const before = cacheFiles();

    await run({ path: dir, budget_tokens: 1024 });
    await run({ path: dir, budget_tokens: 1024 });

    expect(cacheFiles() - before).toBe(1);
  });

  it('answers with the recovery guidance, not an error, when the ast-grep runtime is missing', async () => {
    sgState.available = false;

    const result = await repoMapTool.handler({ path: dir } as never);

    expect(result.content[0].text).toContain(AST_GREP_RECOVERY_GUIDANCE);
    expect('isError' in result).toBe(false);
  });

  it('says when the 1000-file cap leaves files out, and how many of each language it read', async () => {
    // 1,000 JavaScript files fill the cap alone; the two TypeScript files sort after them in path order.
    const big = join(dir, 'big');
    mkdirSync(big);
    for (let i = 0; i < 1000; i++) {
      writeFileSync(join(big, `f${String(i).padStart(4, '0')}.js`), `export function fn${i}() { return ${i}; }\n`);
    }
    writeFileSync(join(big, 'z0.ts'), 'export function tsOne(): number { return 1; }\n');
    writeFileSync(join(big, 'z1.ts'), 'export function tsTwo(): number { return 2; }\n');

    const text = await run({ path: big, budget_tokens: 1024 });

    expect(text).toContain('Capped at 1000 source files: 1000 of 1002 read (javascript 998, typescript 2)');
    expect(text).toContain('round-robin');
  }, 60_000);

  it('rejects a budget above 4096 tokens in its schema', () => {
    expect(z.object(repoMapTool.schema).safeParse({ budget_tokens: 4096 }).success).toBe(true);
    expect(z.object(repoMapTool.schema).safeParse({ budget_tokens: 4097 }).success).toBe(false);
  });
});

describe('repo_map registration', () => {
  it('is not listed unless OMC_REPO_MAP is 1 in the injected environment', () => {
    expect(buildAllTools({}).map((tool) => tool.name)).not.toContain('repo_map');
    expect(buildAllTools({ OMC_REPO_MAP: '0' }).map((tool) => tool.name)).not.toContain('repo_map');
    expect(buildAllTools({ OMC_REPO_MAP: '1' }).map((tool) => tool.name)).toContain('repo_map');
  });

  it('is hidden by OMC_DISABLE_TOOLS=repo-map', () => {
    const tools = buildAllTools({ OMC_REPO_MAP: '1' });
    expect(getEnabledTools('repo-map', tools).map((tool) => tool.name)).not.toContain('repo_map');
  });
});
