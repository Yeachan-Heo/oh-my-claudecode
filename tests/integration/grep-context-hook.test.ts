import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The hook imports the built modules from dist/, so the CI run that exercises it builds dist first.
const root = process.cwd();
const hook = join(root, 'scripts', 'post-tool-grep-context.mjs');

const dirs: string[] = [];

beforeAll(() => {
  if (!existsSync(join(root, 'dist', 'features', 'enclosing-symbol', 'index.js'))) {
    throw new Error('dist/ is not built: run npm run build before this test');
  }
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A project with a.ts: needle sits on line 3, inside alpha. */
function project(): string {
  const dir = tempDir('omc-grep-context-');
  writeFileSync(join(dir, 'a.ts'), 'function alpha() {\n  const x = 1;\n  return needle(x);\n}\n');
  // The file is older than any index the graph tests create.
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(dir, 'a.ts'), past, past);
  return dir;
}

interface HookRun {
  status: number | null;
  stdout: string;
  context: string;
  updated: boolean;
}

function runHook(payload: unknown, options: { cwd: string; env?: Record<string, string>; tmp?: string }): HookRun {
  const tmp = options.tmp ?? tempDir('omc-grep-tmp-');
  // os.tmpdir() reads TMPDIR on POSIX and TEMP or TMP on Windows: all three point at the same folder.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: options.cwd,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    OMC_GREP_CONTEXT: '1',
    ...options.env,
  };
  const result = spawnSync(process.execPath, [hook], {
    cwd: options.cwd,
    env,
    input: JSON.stringify({ cwd: options.cwd, session_id: 'grep-test', ...(payload as object) }),
    encoding: 'utf8',
    timeout: 10_000,
  });
  const stdout = result.stdout ?? '';
  let parsed: {
    hookSpecificOutput?: { additionalContext?: string; updatedToolOutput?: unknown };
    updatedToolOutput?: unknown;
  } = {};
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = {};
  }
  return {
    status: result.status,
    stdout,
    context: parsed.hookSpecificOutput?.additionalContext ?? '',
    // The host replaces the tool result through hookSpecificOutput.updatedToolOutput; a top-level key counts as well.
    updated: parsed.hookSpecificOutput?.updatedToolOutput !== undefined || parsed.updatedToolOutput !== undefined,
  };
}

function bash(command: string, stdout: string) {
  return { tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '' } };
}

function grepTool(content: string, input: Record<string, unknown> = { pattern: 'needle' }) {
  return {
    tool_name: 'Grep',
    tool_input: input,
    tool_response: { mode: 'content', content, numLines: content.split('\n').length },
  };
}

function lastStatus(tmp: string): string | undefined {
  const file = join(tmp, `omc-grep-context-${process.getuid?.() ?? 'user'}`, 'last.json');
  if (!existsSync(file)) return undefined;
  return (JSON.parse(readFileSync(file, 'utf8')) as { status: string }).status;
}

describe('grep context hook', () => {
  it('adds the enclosing function to a Bash grep result, leaving the output untouched', () => {
    const cwd = project();
    const run = runHook(bash('grep -rn needle .', './a.ts:3:  return needle(x);'), { cwd });
    expect(run.status).toBe(0);
    expect(run.context).toContain('a.ts:3 in function alpha');
    expect(run.updated).toBe(false);
  });

  it('adds nothing, and does not renew its status, while a search within 10 minutes found no ast-grep', () => {
    const cwd = project();
    const tmp = tempDir('omc-grep-tmp-');
    const state = join(tmp, `omc-grep-context-${process.getuid?.() ?? 'user'}`);
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const recorded = JSON.stringify({ status: 'unavailable', tool: 'Grep', at: new Date().toISOString() });
    writeFileSync(join(state, 'last.json'), recorded);

    const run = runHook(grepTool('a.ts:3:  return needle(x);'), { cwd, tmp });
    expect(run.context).toBe('');
    expect(readFileSync(join(state, 'last.json'), 'utf8')).toBe(recorded);
  });

  it('tries ast-grep again once 10 minutes have passed since the search that found none', () => {
    const cwd = project();
    const tmp = tempDir('omc-grep-tmp-');
    const state = join(tmp, `omc-grep-context-${process.getuid?.() ?? 'user'}`);
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    writeFileSync(join(state, 'last.json'), JSON.stringify({ status: 'unavailable', tool: 'Grep', at: old }));

    runHook(grepTool('a.ts:3:  return needle(x);'), { cwd, tmp });
    const after = JSON.parse(readFileSync(join(state, 'last.json'), 'utf8')) as { at: string };
    expect(after.at).not.toBe(old);
  });

  it('adds the same block for a Grep tool result in content mode', () => {
    const cwd = project();
    const run = runHook(grepTool('a.ts:3:  return needle(x);'), { cwd });
    expect(run.context).toContain('a.ts:3 in function alpha');
    expect(run.updated).toBe(false);
  });

  it('adds nothing when the last command of a pipeline is not grep', () => {
    const cwd = project();
    // The stdout carries a real hit line: only the command filter keeps it from being annotated.
    const run = runHook(bash('cat a.ts | head', './a.ts:3:  return needle(x);'), { cwd });
    expect(run.status).toBe(0);
    expect(run.context).toBe('');
  });

  it('adds nothing when grep is followed by a pipe into a command that is not a search', () => {
    const cwd = project();
    const run = runHook(bash('grep -n needle a.ts | head', './a.ts:3:  return needle(x);'), { cwd });
    expect(run.status).toBe(0);
    expect(run.context).toBe('');
  });

  describe('a cd before the search', () => {
    /** /proj/a.ts holds rootFn, /proj/src/a.ts holds nestedFn, and the parent of the project holds outsideFn. */
    function nested(): string {
      const outer = tempDir('omc-grep-cd-');
      const cwd = join(outer, 'proj');
      mkdirSync(join(cwd, 'src'), { recursive: true });
      writeFileSync(join(outer, 'a.ts'), 'function outsideFn() {\n  return needle(0);\n}\n');
      writeFileSync(join(cwd, 'a.ts'), 'function rootFn() {\n  return needle(0);\n}\n');
      writeFileSync(join(cwd, 'src', 'a.ts'), 'function nestedFn() {\n  return needle(1);\n}\n');
      return cwd;
    }

    it('reads the hit from the directory the search ran in, not from the session directory', () => {
      const cwd = nested();
      const run = runHook(bash('cd src && rg -n needle .', './a.ts:2:  return needle(1);'), { cwd });
      expect(run.context).toContain('a.ts:2 in function nestedFn');
      expect(run.context).not.toContain('rootFn');
    });

    it('resolves a parent-relative hit against the directory the search ran in', () => {
      const cwd = nested();
      const run = runHook(
        bash('cd src && rg -n needle ..', '../src/a.ts:2:  return needle(1);\n../a.ts:2:  return needle(0);'),
        { cwd },
      );
      expect(run.context).toContain('../src/a.ts:2 in function nestedFn');
      expect(run.context).toContain('../a.ts:2 in function rootFn');
      expect(run.context).not.toContain('outsideFn');
    });

    it('adds nothing, and does not mark the search as seen, when the directory cannot be told', () => {
      const cwd = nested();
      const tmp = tempDir('omc-grep-cd-unknown-');
      const payload = bash('cd "$TARGET" && rg -n needle .', './a.ts:2:  return needle(1);');
      const first = runHook(payload, { cwd, tmp });
      expect(first.status).toBe(0);
      expect(first.context).toBe('');
      expect(lastStatus(tmp)).toBe('skipped-cwd');
      const second = runHook(payload, { cwd, tmp });
      expect(second.context).toBe('');
      expect(lastStatus(tmp)).toBe('skipped-cwd');
    });

    it('keeps the session directory for a search without a cd, and for a cd that is only a pipeline stage', () => {
      const cwd = nested();
      expect(runHook(bash('rg -n needle .', './a.ts:2:  return needle(0);'), { cwd }).context).toContain('a.ts:2 in function rootFn');
      const piped = runHook(bash('cd src | rg -n needle .', './a.ts:2:  return needle(0);'), { cwd });
      expect(piped.context).toContain('a.ts:2 in function rootFn');
    });

    // The expected name is the function in src/a.ts; null means the directory cannot be told, so no block and status skipped-cwd.
    const cases: Array<[string, string | null]> = [
      ['cd src; rg -n needle .', 'nestedFn'],
      ['cd src\nrg -n needle .', 'nestedFn'],
      ['cd src ; rg -n needle .', 'nestedFn'],
      ['pushd src; rg -n needle .', 'nestedFn'],
      ['cd src || rg -n needle .', null],
      ['cd src & rg -n needle .', null],
      ['(cd src); rg -n needle .', null],
      ['[ -d src ] && cd src; rg -n needle .', null],
      ['true || cd src; rg -n needle .', null],
      ['if true; then cd src; fi; rg -n needle .', null],
      ['{ cd src; }; rg -n needle .', null],
      ['builtin cd src && rg -n needle .', 'nestedFn'],
      ['builtin -- cd src && rg -n needle .', null],
      ['command -p cd src && rg -n needle .', null],
      ['time -p cd src; rg -n needle .', null],
      ['eval cd src && rg -n needle .', null],
      ['eval "cd src" && rg -n needle .', null],
      ['pushd src && popd; rg -n needle .', null],
      ['pushd src; popd; rg -n needle .', null],
      ['cd src && cd ..; rg -n needle .', null],
      ['cd -; rg -n needle .', null],
      ['cd; rg -n needle .', null],
      ['echo cd; rg -n needle .', 'rootFn'],
      ['echo pushd src && rg -n needle .', 'rootFn'],
      ['FOO=1 cd src; rg -n needle .', null],
    ];
    it.each(cases)('reads the search directory of %j', (command, expected) => {
      const cwd = nested();
      const tmp = tempDir('omc-grep-cd-table-');
      const run = runHook(bash(command, './a.ts:2:  return needle(1);'), { cwd, tmp });
      expect(run.status).toBe(0);
      if (expected === null) {
        expect(run.context).toBe('');
        expect(lastStatus(tmp)).toBe('skipped-cwd');
      } else {
        expect(run.context).toContain(`a.ts:2 in function ${expected}`);
      }
    });

    it('reads a Grep tool result from the session directory', () => {
      const cwd = nested();
      const run = runHook(grepTool('./a.ts:2:  return needle(0);'), { cwd });
      expect(run.context).toContain('a.ts:2 in function rootFn');
    });
  });

  it('gives a repeat of the same query in 10 minutes no block and records skipped-repeat', () => {
    const cwd = project();
    const tmp = tempDir('omc-grep-repeat-');
    const payload = bash('grep -rn needle .', './a.ts:3:  return needle(x);');
    expect(runHook(payload, { cwd, tmp }).context).toContain('a.ts:3 in function alpha');
    const second = runHook(payload, { cwd, tmp });
    expect(second.context).toBe('');
    expect(lastStatus(tmp)).toBe('skipped-repeat');
  });

  it('annotates the same Bash search run in another directory', () => {
    const cwd = project();
    const tmp = tempDir('omc-grep-dir-key-');
    const command = 'grep -rn needle .';
    expect(runHook(bash(command, './a.ts:3:  return needle(x);'), { cwd, tmp }).context).toContain('a.ts:3 in function alpha');
    const other = project();
    expect(runHook(bash(command, './a.ts:3:  return needle(x);'), { cwd: other, tmp }).context).toContain('a.ts:3 in function alpha');
  });

  it('annotates a Grep search that repeats the first one with another option', () => {
    const cwd = project();
    const tmp = tempDir('omc-grep-input-key-');
    expect(runHook(grepTool('a.ts:3:  return needle(x);'), { cwd, tmp }).context).toContain('a.ts:3 in function alpha');
    const insensitive = grepTool('a.ts:3:  return needle(x);', { pattern: 'needle', '-i': true });
    expect(runHook(insensitive, { cwd, tmp }).context).toContain('a.ts:3 in function alpha');
  });

  it('skips a hit in a file type it does not read (README.md) and records skipped-unsupported', () => {
    const cwd = project();
    const tmp = tempDir('omc-grep-unsupported-');
    writeFileSync(join(cwd, 'README.md'), '# needle\n');
    const run = runHook(bash('grep -rn needle .', './README.md:1:# needle'), { cwd, tmp });
    expect(run.context).toBe('');
    expect(lastStatus(tmp)).toBe('skipped-unsupported');
  });

  it('skips a file above 512 KiB and records skipped-size', () => {
    const cwd = project();
    const tmp = tempDir('omc-grep-size-');
    const pad = '/* pad */\n'.repeat(Math.ceil((5 * 1024 * 1024) / 10));
    writeFileSync(join(cwd, 'big.ts'), `function big() {\n  return needle(1);\n}\n${pad}`);
    const run = runHook(bash('grep -rn needle .', './big.ts:2:  return needle(1);'), { cwd, tmp });
    expect(run.context).toBe('');
    expect(lastStatus(tmp)).toBe('skipped-size');
  });

  it('adds nothing when OMC_GREP_CONTEXT is off', () => {
    const cwd = project();
    const run = runHook(bash('grep -rn needle .', './a.ts:3:  return needle(x);'), {
      cwd,
      env: { OMC_GREP_CONTEXT: '0' },
    });
    expect(run.context).toBe('');
  });

  describe('code graph', () => {
    const posix = process.platform !== 'win32';

    function fakeCodegraph(dir: string, exitCode: number): string {
      const bin = join(dir, 'fake-codegraph');
      // Answers `callers` with one caller named bar and `callees` with none.
      writeFileSync(
        bin,
        `#!/bin/sh
if [ "$1" = "callers" ]; then
  printf '%s' '{"symbol":"alpha","callers":[{"name":"bar","kind":"function","filePath":"b.ts","startLine":2}]}'
elif [ "$1" = "callees" ]; then
  printf '%s' '{"symbol":"alpha","callees":[]}'
fi
exit ${exitCode}
`,
      );
      chmodSync(bin, 0o755);
      return bin;
    }

    function indexed(cwd: string): void {
      mkdirSync(join(cwd, '.codegraph'));
      writeFileSync(join(cwd, '.codegraph', 'index'), '');
    }

    it.skipIf(!posix)('adds the callers from the graph to the block', () => {
      const cwd = project();
      indexed(cwd);
      const bin = fakeCodegraph(cwd, 0);
      const run = runHook(bash('grep -rn needle .', './a.ts:3:  return needle(x);'), {
        cwd,
        env: { OMC_GREP_GRAPH: '1', OMC_CODEGRAPH_BIN: bin },
      });
      expect(run.context).toContain('[Related from the CodeGraph graph]');
      expect(run.context).toContain('bar');
    });

    it.skipIf(!posix)('drops the graph and keeps the block when the CLI exits 1', () => {
      const cwd = project();
      indexed(cwd);
      const bin = fakeCodegraph(cwd, 1);
      const run = runHook(bash('grep -rn needle .', './a.ts:3:  return needle(x);'), {
        cwd,
        env: { OMC_GREP_GRAPH: '1', OMC_CODEGRAPH_BIN: bin },
      });
      expect(run.status).toBe(0);
      expect(run.context).toContain('a.ts:3 in function alpha');
      expect(run.context).not.toContain('[Related from the CodeGraph graph]');
    });

    it.skipIf(!posix)('adds no graph for a file newer than the index, and keeps the block', () => {
      const cwd = project();
      indexed(cwd);
      // Edited after the index was written: its callers are stale, so the graph is dropped.
      const future = new Date(Date.now() + 60_000);
      utimesSync(join(cwd, 'a.ts'), future, future);
      const bin = fakeCodegraph(cwd, 0);
      const run = runHook(bash('grep -rn needle .', './a.ts:3:  return needle(x);'), {
        cwd,
        env: { OMC_GREP_GRAPH: '1', OMC_CODEGRAPH_BIN: bin },
      });
      expect(run.context).toContain('a.ts:3 in function alpha');
      expect(run.context).not.toContain('[Related from the CodeGraph graph]');
    });

    it('adds the plain block, and no graph, when there is no index', () => {
      const cwd = project();
      const bin = fakeCodegraph(cwd, 0);
      const run = runHook(bash('grep -rn needle .', './a.ts:3:  return needle(x);'), {
        cwd,
        env: { OMC_GREP_GRAPH: '1', OMC_CODEGRAPH_BIN: bin },
      });
      expect(run.status).toBe(0);
      expect(run.context).toContain('a.ts:3 in function alpha');
      expect(run.context).not.toContain('[Related from the CodeGraph graph]');
    });

    it('adds no graph when the graph switch is on but the context switch is off', () => {
      const cwd = project();
      indexed(cwd);
      const run = runHook(bash('grep -rn needle .', './a.ts:3:  return needle(x);'), {
        cwd,
        env: { OMC_GREP_CONTEXT: '0', OMC_GREP_GRAPH: '1' },
      });
      expect(run.context).toBe('');
    });

    it.skipIf(!posix)('adds the callers for a search made after a cd into the project, and reads the file it names there', () => {
      const cwd = project();
      mkdirSync(join(cwd, 'src'));
      const file = join(cwd, 'src', 'a.ts');
      writeFileSync(file, 'function nestedFn() {\n  return needle(1);\n}\n');
      const past = new Date(Date.now() - 60_000);
      utimesSync(file, past, past);
      indexed(cwd);
      const bin = fakeCodegraph(cwd, 0);
      const run = runHook(bash('cd src && rg -n needle .', './a.ts:2:  return needle(1);'), {
        cwd,
        env: { OMC_GREP_GRAPH: '1', OMC_CODEGRAPH_BIN: bin },
      });
      expect(run.context).toContain('a.ts:2 in function nestedFn');
      expect(run.context).toContain('[Related from the CodeGraph graph]');
      expect(run.context).toContain('bar');
    });

    it.skipIf(!posix)('drops the graph for a file under a cd that is newer than the index, and keeps the block', () => {
      const cwd = project();
      mkdirSync(join(cwd, 'src'));
      const file = join(cwd, 'src', 'a.ts');
      writeFileSync(file, 'function nestedFn() {\n  return needle(1);\n}\n');
      indexed(cwd);
      const future = new Date(Date.now() + 60_000);
      utimesSync(file, future, future);
      const bin = fakeCodegraph(cwd, 0);
      const run = runHook(bash('cd src && rg -n needle .', './a.ts:2:  return needle(1);'), {
        cwd,
        env: { OMC_GREP_GRAPH: '1', OMC_CODEGRAPH_BIN: bin },
      });
      expect(run.context).toContain('a.ts:2 in function nestedFn');
      expect(run.context).not.toContain('[Related from the CodeGraph graph]');
    });

    it.skipIf(!posix)('adds no graph for a search made after a cd out of the project, and keeps the block', () => {
      const cwd = project();
      indexed(cwd);
      const outside = tempDir('omc-grep-graph-outside-');
      writeFileSync(join(outside, 'a.ts'), 'function outsideFn() {\n  return needle(2);\n}\n');
      const bin = fakeCodegraph(cwd, 0);
      const run = runHook(bash(`cd ${outside} && rg -n needle .`, './a.ts:2:  return needle(2);'), {
        cwd,
        env: { OMC_GREP_GRAPH: '1', OMC_CODEGRAPH_BIN: bin },
      });
      expect(run.context).toContain('a.ts:2 in function outsideFn');
      expect(run.context).not.toContain('[Related from the CodeGraph graph]');
    });
  });
});
