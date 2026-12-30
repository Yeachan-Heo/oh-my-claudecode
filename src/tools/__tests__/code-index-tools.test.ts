import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildOptInTools } from '../opt-in-tools.js';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { refreshCodeIndex } from '../../lib/code-index/refresh.js';

// The handlers index the working directory before they answer: the spy shows whether a refusal came first.
vi.mock('../../lib/code-index/refresh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/code-index/refresh.js')>();
  return { ...actual, refreshCodeIndex: vi.fn(actual.refreshCodeIndex) };
});

const CODE_TOOLS = [
  'code_search',
  'code_enclosing',
  'code_callers',
  'code_callees',
  'code_impact',
  'code_tests_for',
  'code_test_gate',
  'code_history',
  'code_diagram',
];

function codeTool(name: string): ToolDef {
  const tool = buildOptInTools({ OMC_ENABLE_TOOLS: 'code' }).find((t) => t.name === name);
  if (!tool) throw new Error(`${name} is not registered with OMC_ENABLE_TOOLS=code`);
  return tool;
}

const savedSemantic = process.env.OMC_SEMANTIC_INDEX;

beforeAll(() => {
  delete process.env.OMC_SEMANTIC_INDEX;
});

afterEach(() => {
  delete process.env.OMC_SEMANTIC_INDEX;
  vi.clearAllMocks();
});

afterAll(() => {
  if (savedSemantic === undefined) delete process.env.OMC_SEMANTIC_INDEX;
  else process.env.OMC_SEMANTIC_INDEX = savedSemantic;
});

describe('code tool group', () => {
  it('registers nothing by default', () => {
    const names = buildOptInTools({}).map((tool) => tool.name);
    for (const name of CODE_TOOLS) expect(names).not.toContain(name);
  });

  it('registers the nine code tools with OMC_ENABLE_TOOLS=code, each tagged with the code category', () => {
    const tools = buildOptInTools({ OMC_ENABLE_TOOLS: 'code' });
    expect(tools.map((tool) => tool.name).sort()).toEqual([...CODE_TOOLS].sort());
    for (const tool of tools) {
      expect(tool.category, tool.name).toBe('code');
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
  });

  it('code_search rejects an empty query without indexing', async () => {
    const result = await codeTool('code_search').handler({ query: '' });
    expect(result.isError).toBe(true);
    expect(refreshCodeIndex).not.toHaveBeenCalled();
  });

  it('code_enclosing and code_search take an absolute path under the repository root', async () => {
    // The handlers index the repository of the working directory, so the test runs in a temporary repository.
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-tools-'));
    try {
      mkdirSync(join(repo, 'uploads'), { recursive: true });
      writeFileSync(join(repo, 'uploads', 'retry.ts'), 'export function retryUpload(): void {}\n');
      const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      execFileSync('git', ['add', '-A'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, env });
      const previous = process.cwd();
      process.chdir(repo);
      try {
        const enclosing = await codeTool('code_enclosing').handler({ file: join(repo, 'uploads', 'retry.ts'), line: 1 });
        expect(enclosing.content[0].text).toContain('retryUpload');
        const search = await codeTool('code_search').handler({ query: 'retry upload', path: join(repo, 'uploads') });
        expect(search.content[0].text).toContain('retryUpload');
      } finally {
        process.chdir(previous);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('code_search names the files the parser crashed on, five paths at most, on the first line of the answer', async () => {
    // A parse child that dies on a file whose text holds BOOM, and answers the other files with no definitions.
    const repo = mkdtempSync(join(tmpdir(), 'omc-code-tools-crash-'));
    const childDir = mkdtempSync(join(tmpdir(), 'omc-code-tools-child-'));
    const child = join(childDir, 'crashing-child.cjs');
    writeFileSync(
      child,
      `const { createHash } = require('crypto');
const { readFileSync, statSync } = require('fs');
const { join } = require('path');
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (text += chunk));
process.stdin.on('end', () => {
  const { payload } = JSON.parse(text);
  if (payload.paths.some((path) => readFileSync(join(payload.root, path), 'utf8').includes('BOOM'))) process.kill(process.pid, 'SIGKILL');
  const value = payload.paths.map((path) => {
    const bytes = readFileSync(join(payload.root, path));
    const stats = statSync(join(payload.root, path));
    return { path, sha256: createHash('sha256').update(bytes).digest('hex'), mtimeMs: stats.mtimeMs, size: stats.size, binary: false, defs: [], refs: [], docRefs: [], windows: [] };
  });
  process.stdout.write(JSON.stringify({ ok: true, value }));
});
`,
    );
    try {
      for (let i = 0; i < 7; i += 1) writeFileSync(join(repo, `crash-${i}.ts`), 'export const x = 1; // BOOM\n');
      writeFileSync(join(repo, 'ok.ts'), 'export const ok = 1;\n');
      const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      execFileSync('git', ['add', '-A'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, env });
      vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', child);
      const previous = process.cwd();
      process.chdir(repo);
      try {
        const result = await codeTool('code_search').handler({ query: 'export const' });
        const lines = result.content[0].text.split('\n');
        expect(lines).toContain(
          '7 files were skipped because the parser crashed on them or ran past its time limit: crash-0.ts, crash-1.ts, crash-2.ts, crash-3.ts, crash-4.ts, and 2 more.',
        );
        expect(lines.findIndex((line) => line.startsWith('7 files were skipped'))).toBeLessThan(lines.findIndex((line) => line.startsWith('{')));
      } finally {
        process.chdir(previous);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(repo, { recursive: true, force: true });
      rmSync(childDir, { recursive: true, force: true });
    }
  });

  it('code_search in semantic mode says how to switch the index on, without indexing', async () => {
    const result = await codeTool('code_search').handler({ query: 'user login', mode: 'semantic' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('OMC_SEMANTIC_INDEX=1');
    expect(refreshCodeIndex).not.toHaveBeenCalled();
  });
});
