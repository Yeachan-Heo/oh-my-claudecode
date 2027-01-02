import { afterEach, describe, it, expect } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { astGrepReplaceTool, astGrepSearchTool, getFilesForLanguages, type WalkLimit } from '../../tools/ast-tools.js';

describe('getFilesForLanguages', () => {
  // Four source files in one folder: two TypeScript and two Python.
  function folderWithFour(): string {
    const dir = mkdtempSync(join(tmpdir(), 'omc-langs-'));
    for (const name of ['a.ts', 'b.py', 'c.ts', 'd.py']) writeFileSync(join(dir, name), 'x\n');
    return dir;
  }

  it('counts each entry once across languages, so a limit of four entries lists both languages in full', () => {
    const dir = folderWithFour();
    try {
      const limit: WalkLimit = { deadline: Date.now() + 60_000, maxEntries: 4, seen: 0 };
      const listed = getFilesForLanguages(dir, ['typescript', 'python'], limit);

      expect({ ts: listed.get('typescript')?.length, py: listed.get('python')?.length, stopped: limit.stopped }).toEqual({ ts: 2, py: 2, stopped: undefined });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops at the shared limit, lists no more files than the limit allows, and marks the listing as cut', () => {
    const dir = folderWithFour();
    try {
      const limit: WalkLimit = { deadline: Date.now() + 60_000, maxEntries: 2, seen: 0 };
      const listed = getFilesForLanguages(dir, ['typescript', 'python'], limit);

      expect({ total: [...listed.values()].flat().length, stopped: limit.stopped }).toEqual({ total: 2, stopped: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('long ast searches yield to the event loop', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Sixty files: the search and the replace each yield more than once.
  function folderOfSixty(): string {
    const directory = mkdtempSync(join(tmpdir(), 'omc-ast-yield-'));
    directories.push(directory);
    for (let index = 0; index < 60; index += 1) {
      writeFileSync(join(directory, `f${String(index).padStart(2, '0')}.ts`), 'export const one = foo(1);\n', 'utf-8');
    }
    return directory;
  }

  // Queues a task that re-queues itself on every event-loop turn until the work ends; returns how many turns it ran.
  async function runAlongside<T>(work: () => Promise<T>): Promise<{ result: T; otherTaskTurns: number }> {
    let otherTaskTurns = 0;
    let finished = false;
    const otherTask = (): void => {
      otherTaskTurns += 1;
      if (!finished) setImmediate(otherTask);
    };
    setImmediate(otherTask);
    try {
      const result = await work();
      return { result, otherTaskTurns };
    } finally {
      finished = true;
    }
  }

  it('lets another task run during a search and keeps every result', async () => {
    const directory = folderOfSixty();
    const { result, otherTaskTurns } = await runAlongside(() =>
      astGrepSearchTool.handler({ pattern: 'foo($X)', language: 'typescript', path: directory, context: 0, maxResults: 100 }),
    );

    expect(otherTaskTurns).toBeGreaterThan(1);
    expect(result.content[0]?.text).toContain('Found 60 match(es) in 60 file(s)');
  });

  it('lets another task run during a replace and applies every change', async () => {
    const directory = folderOfSixty();
    const { result, otherTaskTurns } = await runAlongside(() =>
      astGrepReplaceTool.handler({ pattern: 'foo($A)', replacement: 'bar($A)', language: 'typescript', path: directory, dryRun: false }),
    );

    expect(otherTaskTurns).toBeGreaterThan(1);
    expect(result.content[0]?.text).toContain('Found 60 replacement(s) in 60 file(s)');
    for (const name of readdirSync(directory)) {
      expect(readFileSync(join(directory, name), 'utf-8')).toBe('export const one = bar(1);\n');
    }
  });
});

describe('ast-tools', () => {
  describe('astGrepReplaceTool', () => {
    it('should have correct name', () => {
      expect(astGrepReplaceTool.name).toBe('ast_grep_replace');
    });

    it('should have a description', () => {
      expect(astGrepReplaceTool.description).toBeDefined();
      expect(astGrepReplaceTool.description.length).toBeGreaterThan(0);
    });
  });

  describe('astGrepReplaceTool meta-variable substitution', () => {
    const directories: string[] = [];

    afterEach(() => {
      for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    async function replaceInFile(source: string, pattern: string, replacement: string, dryRun = false) {
      const directory = mkdtempSync(join(tmpdir(), 'omc-ast-replace-'));
      directories.push(directory);
      const file = join(directory, 'sample.ts');
      writeFileSync(file, source, 'utf-8');
      const result = await astGrepReplaceTool.handler({ pattern, replacement, language: 'typescript', path: directory, dryRun });
      return { text: result.content[0]?.text ?? '', content: readFileSync(file, 'utf-8') };
    }

    it('inserts the nodes a $$$ meta-variable captured, or nothing when it captured none', async () => {
      const { content } = await replaceInFile(
        'console.log("a", b);\nconsole.log();\n',
        'console.log($$$ARGS)',
        'logger.info($$$ARGS)',
      );

      expect(content).toBe('logger.info("a", b);\nlogger.info();\n');
    });

    it('applies the forEach example from the tool description', async () => {
      const { content } = await replaceInFile(
        'items.forEach((item) => { log(item); total += item; });\n',
        '$OBJ.forEach(($ITEM) => { $$$BODY })',
        'for (const $ITEM of $OBJ) { $$$BODY }',
      );

      expect(content).toBe('for (const item of items) { log(item); total += item; };\n');
    });

    it('applies the async function example from docs/TOOLS.md', async () => {
      const { content } = await replaceInFile(
        'function load(a, b) {\n  return a + b;\n}\n',
        'function $NAME($$$PARAMS) { $$$BODY }',
        'async function $NAME($$$PARAMS) { $$$BODY }',
      );

      expect(content).toBe('async function load(a, b) { return a + b; }\n');
    });

    it('inserts captured code that contains $ sequences as written', async () => {
      const multi = await replaceInFile(
        "log('$&', \"$'\", '$$', '$`');\n",
        'log($$$ARGS)',
        'info($$$ARGS)',
      );
      const single = await replaceInFile("log('$&');\n", 'log($A)', 'info($A)');

      expect(multi.content).toBe("info('$&', \"$'\", '$$', '$`');\n");
      expect(single.content).toBe("info('$&');\n");
    });

    it('does not substitute inside inserted code or inside a longer name', async () => {
      const inserted = await replaceInFile('pair($B, y);\n', 'pair($A, $B)', 'swap($A, $B)');
      const longer = await replaceInFile('pair(x, y);\n', 'pair($A, $AB)', 'swap($A, $AB)');

      expect(inserted.content).toBe('swap($B, y);\n');
      expect(longer.content).toBe('swap(x, y);\n');
    });

    it('still inserts a single capture that the replacement writes as $$$NAME', async () => {
      const { content } = await replaceInFile('console.log(x);\n', 'console.log($MSG)', 'logger.info($$$MSG)');

      expect(content).toBe('logger.info(x);\n');
    });

    it('leaves names the pattern does not capture as written', async () => {
      const { content } = await replaceInFile(
        'console.log(1, 2);\n',
        'console.log($$$ARGS)',
        'logger.info($$$OTHER, $B)',
      );

      expect(content).toBe('logger.info($$$OTHER, $B);\n');
    });

    it('keeps a $$$ that is part of a longer identifier as written', async () => {
      // price$$$USD is a plain identifier: a meta-variable is a whole node.
      const { content } = await replaceInFile(
        'const price$$$USD = 1\n',
        'const price$$$USD = $VALUE',
        'let price$$$USD = $VALUE',
      );

      expect(content).toBe('let price$$$USD = 1\n');
    });

    it('inserts $$$ captures that the replacement writes next to each other', async () => {
      const { content } = await replaceInFile(
        'if (ok) { a(); } else { b(); }\n',
        'if ($COND) { $$$THEN } else { $$$ELSE }',
        '{ $$$THEN$$$ELSE }',
      );

      expect(content).toBe('{ a();b(); }\n');
    });

    it('shows the substituted code in a dry run without writing', async () => {
      const source = 'console.log("a", b);\n';
      const { text, content } = await replaceInFile(source, 'console.log($$$ARGS)', 'logger.info($$$ARGS)', true);

      expect(text).toContain('DRY RUN');
      expect(text).toContain('+ logger.info("a", b)');
      expect(content).toBe(source);
    });

    describe('a match inside another match', () => {
      it('replaces only the outer of two matches that start at the same place', async () => {
        // a + b + c is (a + b) + c: both binary expressions start at a.
        const { content } = await replaceInFile('const s = a + b + c;\n', '$X + $Y', 'add($X, $Y)');

        expect(content).toBe('const s = add(a + b, c);\n');
      });

      it('replaces only the outer call when a matching call is its argument', async () => {
        const { content } = await replaceInFile('foo(foo(1));\n', 'foo($A)', 'barbaz($A)');

        expect(content).toBe('barbaz(foo(1));\n');
      });

      it('still replaces separate and adjacent matches on one line', async () => {
        const separate = await replaceInFile('foo(1); foo(2);\n', 'foo($A)', 'barbaz($A)');
        // The first statement ends where the second one starts.
        const adjacent = await replaceInFile('foo(1);foo(2);\n', 'foo($A);', 'bar($A);');

        expect(separate.content).toBe('barbaz(1); barbaz(2);\n');
        expect(adjacent.content).toBe('bar(1);bar(2);\n');
      });

      it('counts and shows only the replaced matches in a dry run', async () => {
        const source = 'foo(foo(1)); foo(2);\n';
        const { text, content } = await replaceInFile(source, 'foo($A)', 'barbaz($A)', true);

        expect(text).toContain('Found 2 replacement(s) in 1 file(s)');
        expect(text).toContain('- foo(foo(1))\n  + barbaz(foo(1))');
        expect(text).toContain('- foo(2)\n  + barbaz(2)');
        expect(text).not.toContain('barbaz(1)');
        expect(content).toBe(source);
      });
    });
  });

  describe('$ replacement pattern escaping', () => {
    // Regression test for: captured text containing $&, $', $` being interpreted
    // as replacement patterns per ES spec when passed to replaceAll.
    // The fix escapes $ in captured text before passing to replaceAll.

    it('should not interpret $& as a replacement pattern in replaceAll', () => {
      const template = 'console.log($EXPR)';
      const metaVar = '$EXPR';
      // Simulates captured text that contains $& (common in JS: e.g., str.replace(/x/, '$&'))
      const capturedText = "str.replace(/x/, '$&')";

      // The fixed approach: escape $ before replaceAll
      const safeText = capturedText.replace(/\$/g, '$$$$');
      const result = template.replaceAll(metaVar, safeText);

      expect(result).toBe("console.log(str.replace(/x/, '$&'))");
    });

    it('should not interpret $` as a replacement pattern', () => {
      const template = 'fn($EXPR)';
      const metaVar = '$EXPR';
      const capturedText = 'a$`b';

      const safeText = capturedText.replace(/\$/g, '$$$$');
      const result = template.replaceAll(metaVar, safeText);

      expect(result).toBe('fn(a$`b)');
    });

    it("should not interpret $' as a replacement pattern", () => {
      const template = 'fn($EXPR)';
      const metaVar = '$EXPR';
      const capturedText = "a$'b";

      const safeText = capturedText.replace(/\$/g, '$$$$');
      const result = template.replaceAll(metaVar, safeText);

      expect(result).toBe("fn(a$'b)");
    });

    it('should handle $$ in captured text without collapsing', () => {
      const template = 'fn($EXPR)';
      const metaVar = '$EXPR';
      const capturedText = 'price$$value';

      const safeText = capturedText.replace(/\$/g, '$$$$');
      const result = template.replaceAll(metaVar, safeText);

      expect(result).toBe('fn(price$$value)');
    });

    it('should handle multiple meta-variables with $ in captured text', () => {
      const template = '$FN($EXPR)';
      const captures: Record<string, string> = {
        '$FN': 'process',
        '$EXPR': "data.replace(/\\d+/g, '$&')",
      };

      let finalReplacement = template;
      for (const [metaVar, captured] of Object.entries(captures)) {
        const safeText = captured.replace(/\$/g, '$$$$');
        finalReplacement = finalReplacement.replaceAll(metaVar, safeText);
      }

      expect(finalReplacement).toBe("process(data.replace(/\\d+/g, '$&'))");
    });

    it('should handle captured text without any $ characters unchanged', () => {
      const template = 'fn($EXPR)';
      const metaVar = '$EXPR';
      const capturedText = 'normalText';

      const safeText = capturedText.replace(/\$/g, '$$$$');
      const result = template.replaceAll(metaVar, safeText);

      expect(result).toBe('fn(normalText)');
    });
  });
});
