import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { astGrepReplaceTool, astGrepSearchTool } from '../ast-tools.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

describe('ast tool pattern validation', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function createProject(files: Record<string, string>): string {
    const directory = mkdtempSync(join(tmpdir(), 'omc-ast-pattern-'));
    directories.push(directory);
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(directory, name), content, 'utf-8');
    }
    return directory;
  }

  it('rejects a multi-node pattern and still serves a valid pattern in the same process', async () => {
    const directory = createProject({
      'sample.ts': 'try { run() } catch (e) { }\n',
    });

    const invalid = await astGrepSearchTool.handler({
      pattern: 'catch ($E) { }',
      language: 'typescript',
      path: directory,
    });
    const invalidText = invalid.content[0]?.text ?? '';
    expect(invalidText).toContain('Patterns must be valid AST nodes for the language');
    expect(invalidText).not.toContain('No matches found');

    // Reaching this call proves the invalid pattern did not abort the process.
    const valid = await astGrepSearchTool.handler({
      pattern: 'try { $$$A } catch ($E) { }',
      language: 'typescript',
      path: directory,
    });
    const validText = valid.content[0]?.text ?? '';
    expect(validText).toContain('Found 1 match');
    expect(validText).toContain('sample.ts');
  });

  it('rejects an empty pattern', async () => {
    const directory = createProject({ 'sample.ts': 'run();\n' });

    const result = await astGrepSearchTool.handler({
      pattern: '',
      language: 'typescript',
      path: directory,
    });

    const text = result.content[0]?.text ?? '';
    expect(text).toContain('Patterns must be valid AST nodes for the language');
    expect(text).not.toContain('No matches found');
  });

  it('rejects multiple top-level nodes', async () => {
    const directory = createProject({ 'sample.ts': 'run();\n' });

    const result = await astGrepSearchTool.handler({
      pattern: 'run(); run();',
      language: 'typescript',
      path: directory,
    });

    const text = result.content[0]?.text ?? '';
    expect(text).toContain('Patterns must be valid AST nodes for the language');
    expect(text).not.toContain('No matches found');
  });

  it('accepts meta-variables in languages where $ is not an identifier character', async () => {
    const directory = createProject({ 'sample.py': 'x = 1\n' });

    const result = await astGrepSearchTool.handler({
      pattern: '$X = $Y',
      language: 'python',
      path: directory,
    });

    const text = result.content[0]?.text ?? '';
    expect(text).toContain('Found 1 match');
    expect(text).toContain('sample.py');
  });

  it('rejects a pattern tree-sitter cannot parse instead of aborting the process (python)', async () => {
    const directory = createProject({ 'sample.py': 'x = 1\n' });

    const result = await astGrepSearchTool.handler({
      pattern: 'let $X = $Y',
      language: 'python',
      path: directory,
    });

    const text = result.content[0]?.text ?? '';
    expect(text).toContain('Patterns must be valid AST nodes for the language');
    expect(text).not.toContain('No matches found');
  });

  it('rejects a pattern tree-sitter cannot parse instead of aborting the process (go)', async () => {
    const directory = createProject({ 'sample.go': 'package main\n\nfunc main() {}\n' });

    const result = await astGrepSearchTool.handler({
      pattern: 'let $X = $Y',
      language: 'go',
      path: directory,
    });

    const text = result.content[0]?.text ?? '';
    expect(text).toContain('Patterns must be valid AST nodes for the language');
    expect(text).not.toContain('No matches found');
  });

  it('accepts valid patterns that tree-sitter reports with a parse error', async () => {
    const cases = [
      { file: 'sample.java', language: 'java', pattern: 'System.out.println($X)', content: 'class A { void f() { System.out.println(1); } }\n' },
      { file: 'sample.c', language: 'c', pattern: '$X->$Y', content: 'int f(struct s *p) { return p->x; }\n' },
      { file: 'sample.rs', language: 'rust', pattern: 'Some($X)', content: 'fn f() -> Option<i32> { Some(1) }\n' },
      { file: 'sample.cs', language: 'csharp', pattern: 'Console.WriteLine($X)', content: 'class A { void F() { Console.WriteLine(1); } }\n' },
      { file: 'sample.css', language: 'css', pattern: 'color: $C', content: 'a { color: red; }\n' },
    ];
    for (const { file, language, pattern, content } of cases) {
      const directory = createProject({ [file]: content });
      const result = await astGrepSearchTool.handler({ pattern, language, path: directory });
      const text = result.content[0]?.text ?? '';
      expect(text, pattern).not.toContain('Patterns must be valid AST nodes for the language');
      expect(text, pattern).toContain('Found 1 match');
    }
  });

  it('runs the child-process check once for a pattern and language', async () => {
    const directory = createProject({ 'sample.py': 'x = 1\n' });
    const probes = () =>
      vi.mocked(spawnSync).mock.calls.filter(([command]) => command === process.execPath).length;
    const pattern = 'let $ALPHA = $BETA';

    const before = probes();
    const first = await astGrepSearchTool.handler({ pattern, language: 'python', path: directory });
    const afterFirst = probes();
    const second = await astGrepSearchTool.handler({ pattern, language: 'python', path: directory });

    expect(first.content[0]?.text).toContain('Patterns must be valid AST nodes for the language');
    expect(afterFirst - before).toBe(1);
    expect(probes()).toBe(afterFirst);
    expect(second.content[0]?.text).toBe(first.content[0]?.text);
  });

  it('does not remember a probe that could not start or timed out, and reports it apart from an invalid pattern', async () => {
    const directory = createProject({ 'sample.py': 'x = 1\n' });
    // Not used by any other case: a remembered verdict would skip the child process this test mocks.
    const pattern = 'let $OMEGA = $PSI';
    const real = vi.mocked(spawnSync).getMockImplementation();
    if (real === undefined) throw new Error('spawnSync mock has no original implementation');
    const probeCalls = () => vi.mocked(spawnSync).mock.calls.filter(([command]) => command === process.execPath);
    const timedOut = {
      status: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: '',
      pid: 0,
      output: [],
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    } as unknown as ReturnType<typeof spawnSync>;
    const before = probeCalls().length;

    vi.mocked(spawnSync).mockImplementation(((command: string, args: readonly string[], options: object) =>
      command === process.execPath ? timedOut : real(command, args, options)) as typeof spawnSync);
    let first: string;
    try {
      const result = await astGrepSearchTool.handler({ pattern, language: 'python', path: directory });
      first = result.content[0]?.text ?? '';
    } finally {
      vi.mocked(spawnSync).mockImplementation(real);
    }

    expect(first).toContain('Pattern check did not finish');
    expect(first).not.toContain('Patterns must be valid AST nodes');
    const [firstProbe] = probeCalls().slice(before);
    expect(firstProbe?.[2]).toMatchObject({ windowsHide: true });

    // Not memoized: the same pattern runs the probe again, and the real probe now rejects it.
    const second = await astGrepSearchTool.handler({ pattern, language: 'python', path: directory });
    expect(probeCalls().length - before).toBe(2);
    expect(second.content[0]?.text).toContain('Patterns must be valid AST nodes for the language');
  });

  it('does not remember a probe that another signal killed, and reports it as not finished', async () => {
    const directory = createProject({ 'sample.py': 'x = 1\n' });
    const pattern = 'let $SIGMA = $TAU';
    const real = vi.mocked(spawnSync).getMockImplementation();
    if (real === undefined) throw new Error('spawnSync mock has no original implementation');
    const killed = {
      status: null,
      signal: 'SIGKILL',
      stdout: '',
      stderr: '',
      pid: 0,
      output: [],
    } as unknown as ReturnType<typeof spawnSync>;

    vi.mocked(spawnSync).mockImplementation(((command: string, args: readonly string[], options: object) =>
      command === process.execPath ? killed : real(command, args, options)) as typeof spawnSync);
    let first: string;
    try {
      const result = await astGrepSearchTool.handler({ pattern, language: 'python', path: directory });
      first = result.content[0]?.text ?? '';
    } finally {
      vi.mocked(spawnSync).mockImplementation(real);
    }

    expect(first).toContain('Pattern check did not finish');
    expect(first).not.toContain('Patterns must be valid AST nodes');
  });

  it('accepts a two-child Go parse with an empty trailing node and rejects a substantive second child', async () => {
    // Go parses `a = 1` into [assignment_statement, empty node]. That two-child
    // exception must reach the native matcher; a second real statement must not.
    const directory = createProject({ 'sample.go': 'package main\n\nfunc main() {\n\ta = 1\n}\n' });

    const accepted = await astGrepSearchTool.handler({
      pattern: 'a = 1',
      language: 'go',
      path: directory,
    });
    const acceptedText = accepted.content[0]?.text ?? '';
    expect(acceptedText).not.toContain('Patterns must be valid AST nodes for the language');
    expect(acceptedText).toContain('Found 1 match');
    expect(acceptedText).toContain('sample.go');

    const rejected = await astGrepSearchTool.handler({
      pattern: 'a = 1\nb = 2',
      language: 'go',
      path: directory,
    });
    const rejectedText = rejected.content[0]?.text ?? '';
    expect(rejectedText).toContain('Patterns must be valid AST nodes for the language');
    expect(rejectedText).not.toContain('No matches found');
  });

  it('rejects an invalid replace pattern without modifying the file', async () => {
    const directory = createProject({ 'sample.ts': 'run();\n' });
    const file = join(directory, 'sample.ts');

    const result = await astGrepReplaceTool.handler({
      pattern: 'catch ($E) { }',
      replacement: 'handled()',
      language: 'typescript',
      path: directory,
      dryRun: false,
    });

    const text = result.content[0]?.text ?? '';
    expect(text).toContain('Patterns must be valid AST nodes for the language');
    expect(readFileSync(file, 'utf-8')).toBe('run();\n');
  });

  it('rejects the incomplete javascript patterns "if ($C)" and "case $X:" in search and replace', async () => {
    const directory = createProject({ 'sample.js': 'run();\n' });

    for (const pattern of ['if ($C)', 'case $X:']) {
      const search = await astGrepSearchTool.handler({ pattern, language: 'javascript', path: directory });
      expect(search.content[0]?.text ?? '').toContain('Patterns must be valid AST nodes for the language');

      const replace = await astGrepReplaceTool.handler({
        pattern,
        replacement: 'handled()',
        language: 'javascript',
        path: directory,
        dryRun: true,
      });
      expect(replace.content[0]?.text ?? '').toContain('Patterns must be valid AST nodes for the language');
    }
  });
});
