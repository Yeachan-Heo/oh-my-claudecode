import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// The guard of the memory egress rule (scripts/lib/memory-egress.mjs). A sender of memory content asks the MemoryEgress object before
// it opens a connection. This test finds every use of the global fetch, of the Node HTTP modules and of a child process in the
// non-test files of src and scripts whose path names memory, recall, wiki, hindsight or embed. Each use must be on the list below with
// a reason, and each list entry must match a real use. Uses are found in the syntax tree, so comments and strings do not count, and
// `egress.fetch(` is a method call on another object, not a use; `fetch` read as a value (`fetcher ?? fetch`) is one, and `typeof fetch`
// is not. A check of the text cannot see a sender reached through another module; the list is the place where a new sender is noticed
// and explained.

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCANNED_DIRS = ['src', 'scripts'];
const SCANNED_PATH = /memory|recall|wiki|hindsight|embed/i;
const EXTRA_FILES = ['scripts/lib/background-model.mjs'];
const SOURCE_FILE = /\.(ts|mjs|cjs|js)$/;
const TEST_FILE = /(^|\/)(__tests__|tests)\/|\.(test|spec)\.[^/]+$/;

type Kind = 'fetch' | 'node:http' | 'node:https' | 'child_process';

interface Use {
  kind: Kind;
  line: number;
}

interface Allowed {
  path: string;
  kind: Kind;
  reason: string;
}

const MODULE_KIND = new Map<string, Kind>([
  ['http', 'node:http'],
  ['node:http', 'node:http'],
  ['https', 'node:https'],
  ['node:https', 'node:https'],
  ['child_process', 'child_process'],
  ['node:child_process', 'child_process'],
]);

/**
 * Whether an identifier named fetch reads the global fetch as a value, as in `fetcher ?? fetch` or `{ fetch }`. The callee of a call, a
 * declared name, a property name and a type query (`typeof fetch`) are not reads here.
 */
function readsFetchValue(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isCallExpression(parent)) return parent.expression !== node;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === node;
  if (ts.isQualifiedName(parent) || ts.isTypeQueryNode(parent)) return false;
  return !('name' in parent && parent.name === node);
}

/** The uses of fetch, of a Node HTTP module and of a child process in one source text, with their 1-based lines. */
function usesOf(path: string, text: string): Use[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const uses: Use[] = [];
  const note = (kind: Kind, node: ts.Node): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    uses.push({ kind, line: line + 1 });
  };
  const moduleUse = (specifier: ts.Expression | undefined, node: ts.Node): void => {
    if (specifier === undefined || !ts.isStringLiteralLike(specifier)) return;
    const kind = MODULE_KIND.get(specifier.text);
    if (kind !== undefined) note(kind, node);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      moduleUse(node.moduleSpecifier, node);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === 'fetch') {
        note('fetch', node);
      } else if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        moduleUse(node.arguments[0], node);
      }
    } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === 'globalThis' && node.name.text === 'fetch') {
      note('fetch', node);
    } else if (ts.isIdentifier(node) && node.text === 'fetch' && readsFetchValue(node)) {
      note('fetch', node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

/** The scanned files, as posix paths relative to the repository root, sorted. */
function scannedFiles(): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      const path = relative(ROOT, full).split(sep).join('/');
      if (!SOURCE_FILE.test(path) || TEST_FILE.test(path)) continue;
      if (SCANNED_PATH.test(path) || EXTRA_FILES.includes(path)) files.push(path);
    }
  };
  for (const dir of SCANNED_DIRS) visit(join(ROOT, dir));
  return files.sort();
}

// One entry per file and kind of use. The reason says why the use does not send memory content off the machine, or where its switch is.
const ALLOWED: readonly Allowed[] = [
  {
    path: 'scripts/lib/memory-egress.mjs',
    kind: 'fetch',
    reason: 'The egress gate itself: its default sender, called only after the switch check.',
  },
  {
    path: 'scripts/lib/background-model.mjs',
    kind: 'fetch',
    reason: 'Under the switch only a local endpoint is sent, by the global fetch with redirect error; any other address is refused first.',
  },
  {
    path: 'src/features/semantic-index/embedder.ts',
    kind: 'fetch',
    reason: 'Embeddings of project files and of omc infer text, not memory; governed by isExternalLLMDisabled and the loopback check, not MemoryEgress.',
  },
  {
    path: 'scripts/auto-memory.mjs',
    kind: 'child_process',
    reason: 'Local git only (worktree list, rev-parse); no memory text is passed to it.',
  },
  {
    path: 'scripts/lib/media-memory.mjs',
    kind: 'child_process',
    reason: 'Local media tools (tesseract, ffprobe, the transcription command); the selector model call goes through the claude child, which the switch does not cover.',
  },
  {
    path: 'scripts/lib/memory-project.mjs',
    kind: 'child_process',
    reason: 'Local git to find the checkout root and its common directory; no memory text.',
  },
  {
    path: 'scripts/lib/memory-refresh.mjs',
    kind: 'child_process',
    reason: 'Starts the detached memory index refresh of this machine; the vector requests of the index go through the memory egress.',
  },
  {
    path: 'scripts/lib/memory-session-launch.mjs',
    kind: 'child_process',
    reason: 'Starts the detached CLI of this machine for the memory backup and the watch import, and asks local git for the common directory and the origin of the checkout; it sends nothing itself.',
  },
  {
    path: 'scripts/probe-memory-publish.mjs',
    kind: 'child_process',
    reason: 'Probes the gbrain command with `list --limit 1`; no memory text is sent.',
  },
  {
    path: 'scripts/probe-memory-publish.mjs',
    kind: 'fetch',
    reason: 'The default client of the read-only Notion database check of the owner probe; it sends the token and no memory text.',
  },
  {
    path: 'src/cli/commands/memory-auto.ts',
    kind: 'child_process',
    reason: 'Starts the local auto-memory script for `omc memory auto`; its model calls go through the background-model egress.',
  },
  {
    path: 'src/cli/commands/memory-share.ts',
    kind: 'child_process',
    reason: 'Local git check-ignore on the file name of the copied entry, to say which rule ignores it; no memory text is passed.',
  },
  {
    path: 'src/features/memory-bundle/claude-auto.ts',
    kind: 'child_process',
    reason: 'Local git rev-parse to find the main checkout; the import only reads files.',
  },
  {
    path: 'src/features/memory-bundle/git-transport.ts',
    kind: 'child_process',
    reason: 'git and gh for `omc memory sync --git`, an explicit user command to a remote the user names; outside MemoryEgress by design.',
  },
  {
    path: 'src/features/memory-bundle/provider-import.ts',
    kind: 'fetch',
    reason: 'The default fetcher of the hosted-provider import: it reads the caller\'s account with the caller\'s key and a listing filter, and sends no memory text.',
  },
  {
    path: 'src/features/memory-palace/collect.ts',
    kind: 'child_process',
    reason: 'Local git to read the repository state for the palace view; no memory text.',
  },
  {
    path: 'src/features/memory-publish/drainer.ts',
    kind: 'child_process',
    reason: 'Starts the detached publish drain on this machine; each sink asks the memory egress before its call.',
  },
  {
    path: 'src/features/memory-publish/gbrain.ts',
    kind: 'child_process',
    reason: 'Starts the gbrain command for a publish entry; put() asks egress.disabled() first and holds the entry, so no command starts under the switch.',
  },
  {
    path: 'src/features/memory/entry-ref.ts',
    kind: 'child_process',
    reason: 'Local git only: symbolic-ref, rev-parse and worktree list, to name and find a linked worktree; no memory text is passed to it.',
  },
  {
    path: 'src/features/memory/projects.ts',
    kind: 'child_process',
    reason: 'Local git rev-parse to locate the project root; no memory text.',
  },
  {
    path: 'src/hooks/memory-recall/async.ts',
    kind: 'child_process',
    reason: 'Starts the detached recall worker of this machine; the judge and reranker requests of the worker go through the memory egress.',
  },
  {
    path: 'src/hooks/project-memory/detector.ts',
    kind: 'child_process',
    reason: 'Local git symbolic-ref to find the default branch; no memory text.',
  },
  {
    path: 'src/lib/memory-guard/blacklist.ts',
    kind: 'child_process',
    reason: 'Local git rev-parse for the common directory; no memory text.',
  },
];

const keyOf = (path: string, kind: Kind): string => `${path}|${kind}`;

describe('memory egress guard: scope', () => {
  it('scans the memory files of src and scripts, including the background model', () => {
    const files = scannedFiles();

    expect(files).toContain('src/lib/embed-client.ts');
    expect(files).toContain('scripts/lib/memory-egress.mjs');
    expect(files).toContain('scripts/lib/background-model.mjs');
    expect(files.filter((path) => path.includes('__tests__') || /\.test\./.test(path))).toEqual([]);
  });
});

describe('memory egress guard: the list', () => {
  it('lists every use of fetch, Node HTTP and child processes, and no other', () => {
    const where = new Map<string, string[]>();
    for (const path of scannedFiles()) {
      for (const use of usesOf(path, readFileSync(join(ROOT, path), 'utf8'))) {
        const key = keyOf(path, use.kind);
        where.set(key, [...(where.get(key) ?? []), `line ${use.line}`]);
      }
    }
    const listed = new Set(ALLOWED.map((entry) => keyOf(entry.path, entry.kind)));

    const unlisted = [...where].filter(([key]) => !listed.has(key)).map(([key, lines]) => `${key} (${lines.join(', ')})`);
    const stale = ALLOWED.map((entry) => keyOf(entry.path, entry.kind)).filter((key) => !where.has(key));

    expect(unlisted).toEqual([]);
    expect(stale).toEqual([]);
  });

  it('gives every entry a reason and no entry twice', () => {
    const keys = ALLOWED.map((entry) => keyOf(entry.path, entry.kind));

    expect(new Set(keys).size).toBe(keys.length);
    expect(ALLOWED.filter((entry) => entry.reason.trim() === '')).toEqual([]);
  });
});

describe('memory egress guard: the detector', () => {
  it('reports a new sender of the global fetch, with its line', () => {
    const text = 'export async function send(url: string) {\n  return fetch(url, { method: \'POST\' });\n}\n';

    expect(usesOf('src/lib/new-sender.ts', text)).toEqual([{ kind: 'fetch', line: 2 }]);
  });

  it('reports globalThis.fetch and a Node HTTP module, static or required', () => {
    const text = [
      'const response = globalThis.fetch(url);',
      "import { request } from 'node:https';",
      "const http = require('http');",
    ].join('\n');

    expect(usesOf('scripts/lib/new-sender.mjs', text)).toEqual([
      { kind: 'fetch', line: 1 },
      { kind: 'node:https', line: 2 },
      { kind: 'node:http', line: 3 },
    ]);
  });

  it('reports a child process started by a dynamic import', () => {
    const text = "const loaded = import('child_process');\nloaded.then(({ execFile }) => execFile('gbrain', ['list']));\n";

    expect(usesOf('src/lib/new-runner.ts', text)).toEqual([{ kind: 'child_process', line: 1 }]);
  });

  it('reports fetch read as a value, as a default, an alias or a shorthand property', () => {
    const text = [
      'export function make(fetcher?: typeof fetch) {',
      '  const send = fetcher ?? fetch;',
      '  const alias = fetch;',
      '  return { fetch, send, alias };',
      '}',
    ].join('\n');

    expect(usesOf('src/lib/new-fetcher.ts', text)).toEqual([
      { kind: 'fetch', line: 2 },
      { kind: 'fetch', line: 3 },
      { kind: 'fetch', line: 4 },
    ]);
  });

  it('does not report a type query of fetch, a property or a declared name called fetch', () => {
    const text = [
      'type Fetcher = typeof fetch;',
      'const options = { fetch: send };',
      'function fetch(url: string) { return url; }',
    ].join('\n');

    expect(usesOf('src/lib/memory-types.ts', text)).toEqual([]);
  });

  it('does not report egress.fetch, a method named fetch, a comment or a string that names a module', () => {
    const text = [
      "// fetch(url) would send here, and globalThis.fetch(url) too",
      '/* import { request } from "node:https"; */',
      "egress.fetch(url, init, 'allow');",
      'class Sink { async fetch(url: string) { return url; } }',
      "const protocols = ['http', 'https'];",
      'const note = "node:child_process";',
    ].join('\n');

    expect(usesOf('src/lib/memory-sink.ts', text)).toEqual([]);
  });
});
