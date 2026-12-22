/**
 * The edges of the code index. Call edges come from identifier references matched by name (epistemic name-match): a
 * reference inside a definition is a call from that definition, a reference outside every definition (an import, a
 * top-level use) is a file-level reference. `ambiguous` is set when several definitions share the name. A Markdown
 * section that writes a name in backticks is a documented_in edge. The test gate reads the git diff, the references from
 * test files and, when coverage/lcov.info exists, its line counts.
 */

import type { Database } from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { isAbsolute, join, relative, sep } from 'path';
import { relativePath } from './graph.js';
import { isTestPath } from './test-paths.js';
import {
  defsInFile,
  defsNamed,
  docRefsNamed,
  enclosingDef,
  refsInRange,
  refsNamed,
  type ChunkRow,
  type RefRow,
} from './store.js';

export interface GraphNode {
  kind: 'def' | 'file';
  name: string | null;
  path: string;
  line: number;
  endLine: number | null;
  epistemic: 'name-match';
}

export interface DocRef {
  path: string;
  line: number;
  heading: string | null;
}

export interface GraphAnswer<T> {
  op: string;
  scope: Record<string, unknown>;
  data: T;
  epistemic: 'name-match';
}

export type Evidence =
  | { kind: 'changed_test'; test: string }
  | { kind: 'test_map'; test: string; symbol: string; file: string }
  | { kind: 'static_call'; test: string; symbol: string }
  | { kind: 'coverage'; file: string; symbol: string; covered: number };

const MAX_DEPTH = 5;
/** Time limit of one git call made by a code tool. The tools run on the MCP server thread, so a call cannot wait without one. */
const GIT_TIMEOUT_MS = 30_000;

function nodeOfDef(def: ChunkRow): GraphNode {
  return { kind: 'def', name: def.name, path: def.path, line: def.startLine, endLine: def.endLine, epistemic: 'name-match' };
}

function nodeOfFile(path: string, line: number): GraphNode {
  return { kind: 'file', name: null, path, line, endLine: null, epistemic: 'name-match' };
}

function nodeKey(node: GraphNode): string {
  return `${node.kind}:${node.path}:${node.line}:${node.name ?? ''}`;
}

function sortedNodes(nodes: Map<string, GraphNode>): GraphNode[] {
  return [...nodes.values()].sort(
    (a, b) => comparePaths(a.path, b.path) || a.line - b.line || (a.name ?? '').localeCompare(b.name ?? ''),
  );
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `path:line` of every definition named `name`: the reference on that line is the definition itself, not a call. */
function definitionSites(defs: ChunkRow[]): Set<string> {
  return new Set(defs.map((def) => `${def.path}:${def.startLine}`));
}

/**
 * The references that may be calls of `name`, out of `refs`. A reference to another name stays. The name on a definition's
 * own line is that definition, so one occurrence of `name` on each definition line is left out, and a call written on that
 * line stays. With one definition, every occurrence of `name` on its lines is left out, recursion included.
 */
function referencesOutsideDefinitions(refs: RefRow[], name: string, defs: ChunkRow[]): RefRow[] {
  const sites = definitionSites(defs);
  const leftOut = new Set<string>();
  return refs.filter((ref) => {
    const site = `${ref.path}:${ref.line}`;
    if (ref.name !== name || !sites.has(site)) return true;
    if (defs.length > 1 && leftOut.has(site)) return true;
    leftOut.add(site);
    return false;
  });
}

/**
 * The references in the bodies of `defs` that may be calls. The name on a definition's own line is that definition, so one
 * occurrence of `name` on each definition line is left out, and a call written on that line stays. With one definition,
 * every occurrence of `name` is left out, recursion included. Limitation: the match is by name, so with two or more
 * definitions a parameter named like the method, on a definition line, counts as a call of it: in
 * `set value(value: string) { this.v = value; }` the parameter `value` is a call of `value`.
 */
function callRefsOf(db: Database, name: string, defs: ChunkRow[]): RefRow[] {
  const refs: RefRow[] = [];
  for (const def of defs) {
    for (const ref of refsInRange(db, def.path, def.startLine, def.endLine)) {
      // With one definition, a reference to its own name in the body is a recursion, not a call.
      if (defs.length === 1 && ref.name === name) continue;
      refs.push(ref);
    }
  }
  return referencesOutsideDefinitions(refs, name, defs);
}

/** The Markdown heading above a line (the line itself included), or null. */
function headingAbove(root: string, path: string, line: number): string | null {
  let lines: string[];
  try {
    lines = readFileSync(join(root, path), 'utf-8').split('\n');
  } catch {
    return null;
  }
  for (let index = Math.min(line, lines.length) - 1; index >= 0; index--) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(lines[index]);
    if (heading !== null) return heading[1];
  }
  return null;
}

export function documentedIn(root: string, db: Database, name: string): DocRef[] {
  return docRefsNamed(db, name).map((ref: RefRow) => ({
    path: ref.path,
    line: ref.line,
    heading: headingAbove(root, ref.path, ref.line),
  }));
}

/** The definitions and file-level places that refer to `name`. A recursive call is not a caller. */
export function callersOf(root: string, db: Database, name: string): GraphAnswer<{
  callers: GraphNode[];
  ambiguous: boolean;
  documented_in: DocRef[];
}> {
  const defs = defsNamed(db, name);
  const nodes = new Map<string, GraphNode>();
  for (const ref of referencesOutsideDefinitions(refsNamed(db, name), name, defs)) {
    const owner = enclosingDef(db, ref.path, ref.line);
    // With one definition of the name, a call from inside it is a recursion. A method of the same name that delegates to
    // another definition is a caller.
    if (owner !== null && owner.name === name && defs.length === 1) continue;
    const node = owner !== null ? nodeOfDef(owner) : nodeOfFile(ref.path, ref.line);
    nodes.set(nodeKey(node), node);
  }
  return {
    op: 'code_callers',
    scope: { symbol: name },
    data: { callers: sortedNodes(nodes), ambiguous: defs.length > 1, documented_in: documentedIn(root, db, name) },
    epistemic: 'name-match',
  };
}

/** The definitions that the body of a definition named `name` refers to by name. */
export function calleesOf(db: Database, name: string): GraphAnswer<{ callees: GraphNode[]; ambiguous: boolean }> {
  const defs = defsNamed(db, name);
  const nodes = new Map<string, GraphNode>();
  for (const ref of callRefsOf(db, name, defs)) {
    for (const target of defsNamed(db, ref.name)) {
      const node = nodeOfDef(target);
      nodes.set(nodeKey(node), node);
    }
  }
  return {
    op: 'code_callees',
    scope: { symbol: name },
    data: { callees: sortedNodes(nodes), ambiguous: defs.length > 1 },
    epistemic: 'name-match',
  };
}

/**
 * Everything that reaches `name` within `depth` steps: the definitions that refer to it, and each file that refers to any
 * of them (a test file that only imports a name is reached this way too).
 */
export function impactOf(root: string, db: Database, name: string, depth: number): GraphAnswer<{
  nodes: GraphNode[];
  documented_in: DocRef[];
}> {
  const maxDepth = Math.min(Math.max(Math.trunc(depth), 1), MAX_DEPTH);
  const nodes = new Map<string, GraphNode>();
  const firstLineOfFile = new Map<string, number>();
  const visited = new Set<string>([name]);
  let frontier = [name];
  for (let level = 1; level <= maxDepth && frontier.length > 0; level++) {
    const next: string[] = [];
    for (const symbol of frontier) {
      const defs = defsNamed(db, symbol);
      for (const ref of referencesOutsideDefinitions(refsNamed(db, symbol), symbol, defs)) {
        if (!firstLineOfFile.has(ref.path)) firstLineOfFile.set(ref.path, ref.line);
        const owner = enclosingDef(db, ref.path, ref.line);
        if (owner === null || owner.name === symbol) continue;
        const node = nodeOfDef(owner);
        nodes.set(nodeKey(node), node);
        if (owner.name !== null && !visited.has(owner.name)) {
          visited.add(owner.name);
          next.push(owner.name);
        }
      }
    }
    frontier = next;
  }
  for (const [path, line] of firstLineOfFile) {
    const node = nodeOfFile(path, line);
    nodes.set(nodeKey(node), node);
  }
  return {
    op: 'code_impact',
    scope: { symbol: name, depth: maxDepth },
    data: { nodes: sortedNodes(nodes), documented_in: documentedIn(root, db, name) },
    epistemic: 'name-match',
  };
}

/** The test files that refer to `name` directly, or reach it within two steps. */
export function testsFor(root: string, db: Database, name: string): GraphAnswer<{ tests: string[] }> {
  const defs = defsNamed(db, name);
  const files = new Set<string>();
  for (const ref of referencesOutsideDefinitions(refsNamed(db, name), name, defs)) files.add(ref.path);
  for (const node of impactOf(root, db, name, 2).data.nodes) files.add(node.path);
  return {
    op: 'code_tests_for',
    scope: { symbol: name },
    data: { tests: [...files].filter(isTestPath).sort(comparePaths) },
    epistemic: 'name-match',
  };
}

/** Whether the repository has a commit. Without one, git diff against HEAD has nothing to compare. */
function hasHead(root: string): boolean {
  try {
    execFileSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Files changed in the working tree against HEAD, and untracked files, without the state directory. `incomplete` names the
 * git call that failed, so the list is not taken for a full one.
 */
function changedFiles(root: string): { files: string[]; incomplete: string | null } {
  const files = new Set<string>();
  let incomplete: string | null = null;
  const listings: string[][] = [['ls-files', '--others', '--exclude-standard', '-z']];
  if (hasHead(root)) listings.unshift(['diff', '--name-only', '--relative', '-z', 'HEAD']);
  // --relative makes the paths relative to root, as the index holds them; -z keeps names with special characters as they are.
  for (const args of listings) {
    try {
      const output = execFileSync('git', ['-C', root, ...args], {
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
      });
      for (const file of output.split('\0')) if (file !== '' && !file.startsWith('.omc/')) files.add(file);
    } catch (error) {
      const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
      incomplete = `git ${args[0]} failed: ${reason}`;
    }
  }
  return { files: [...files].sort(comparePaths), incomplete };
}

/** Line counts per file of coverage/lcov.info: file -> line -> hits. Empty when the report is absent. */
function readCoverage(root: string): Map<string, Map<number, number>> {
  const reportPath = join(root, 'coverage', 'lcov.info');
  const coverage = new Map<string, Map<number, number>>();
  if (!existsSync(reportPath)) return coverage;
  let current: Map<number, number> | null = null;
  for (const raw of readFileSync(reportPath, 'utf-8').split('\n')) {
    if (raw.startsWith('SF:')) {
      const source = raw.slice(3);
      const file = isAbsolute(source) ? relative(root, source).split(sep).join('/') : source;
      current = new Map<number, number>();
      coverage.set(file, current);
    } else if (raw.startsWith('DA:') && current !== null) {
      const [line, hits] = raw.slice(3).split(',');
      current.set(Number(line), Number(hits));
    } else if (raw === 'end_of_record') {
      current = null;
    }
  }
  return coverage;
}

/**
 * The tests to run for a change: `files` when given, else the files changed against HEAD. A changed test file is a test.
 * A changed source file leads to the tests that refer to each of its definitions, to the tests that reach them within two
 * steps, and to the covered lines of those definitions in coverage/lcov.info.
 */
export function testGate(root: string, db: Database, files?: string[]): GraphAnswer<{
  tests: string[];
  evidence: Evidence[];
  changed: string[];
  incomplete: string | null;
}> {
  // Given paths may be absolute or start with ./: the index keys files by their path relative to root.
  const listing =
    files === undefined
      ? changedFiles(root)
      : { files: files.map((file) => relativePath(isAbsolute(file) ? relative(root, file) : file)), incomplete: null };
  const changed = listing.files;
  const tests = new Set<string>();
  const evidence: Evidence[] = [];
  const seen = new Set<string>();
  const add = (item: Evidence): void => {
    const key = JSON.stringify(item);
    if (!seen.has(key)) {
      seen.add(key);
      evidence.push(item);
    }
  };
  const coverage = readCoverage(root);

  for (const file of changed) {
    if (isTestPath(file)) {
      tests.add(file);
      add({ kind: 'changed_test', test: file });
      continue;
    }
    // Each name of this file is looked up once: many definitions of one name would otherwise repeat the same queries.
    const checked = new Set<string>();
    for (const def of defsInFile(db, file)) {
      const symbol = def.name ?? '';
      if (symbol !== '' && !checked.has(symbol)) {
        checked.add(symbol);
        for (const ref of refsNamed(db, symbol)) {
          if (!isTestPath(ref.path)) continue;
          tests.add(ref.path);
          add({ kind: 'test_map', test: ref.path, symbol, file });
        }
        for (const node of impactOf(root, db, symbol, 2).data.nodes) {
          if (node.kind !== 'file' || !isTestPath(node.path)) continue;
          tests.add(node.path);
          add({ kind: 'static_call', test: node.path, symbol });
        }
      }
      const lines = coverage.get(file);
      if (lines !== undefined) {
        let covered = 0;
        for (const [line, hits] of lines) {
          if (line >= def.startLine && line <= def.endLine && hits > 0) covered++;
        }
        if (covered > 0) add({ kind: 'coverage', file, symbol, covered });
      }
    }
  }
  return {
    op: 'code_test_gate',
    scope: { files: changed },
    data: { tests: [...tests].sort(comparePaths), evidence, changed, incomplete: listing.incomplete },
    epistemic: 'name-match',
  };
}

/** Commits that changed the lines of the first definition named `name`, newest first, from git log -L. */
export function historyOf(root: string, db: Database, name: string): GraphAnswer<{
  commits: Array<{ hash: string; date: string; subject: string }>;
}> {
  const def = defsNamed(db, name)[0];
  if (def === undefined) throw new Error(`No definition named ${name} in the index`);
  // git log -L reads the committed file, but the lines come from the working tree: with uncommitted edits they can point elsewhere.
  const pending = execFileSync('git', ['-C', root, 'status', '--porcelain', '--', def.path], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (pending.trim() !== '') {
    throw new Error(`${def.path} has uncommitted edits or is untracked: code_history follows the committed lines, so commit the file first`);
  }
  let output: string;
  try {
    // The lines of the index, not a funcname regex: git cannot match an indented method or a name inside another one.
    // -s drops the patch of every commit: only the commit lines are read.
    output = execFileSync(
      'git',
      ['-C', root, 'log', '-s', `-L${def.startLine},${def.endLine}:${def.path}`, '--no-color', '--date=short', '--format=OMC_COMMIT%x09%h%x09%ad%x09%s'],
      { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS, windowsHide: true },
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new Error(`git log cannot follow ${name} at ${def.path}:${def.startLine}-${def.endLine}: ${reason}`);
  }
  const commits = output
    .split('\n')
    .filter((line) => line.startsWith('OMC_COMMIT\t'))
    .map((line) => {
      const [, hash, date, ...subject] = line.split('\t');
      return { hash, date, subject: subject.join('\t') };
    });
  return {
    op: 'code_history',
    scope: { symbol: name, path: def.path, line: def.startLine },
    data: { commits },
    epistemic: 'name-match',
  };
}

const MAX_DIAGRAM_EDGES = 40;

/**
 * Mermaid source (graph LR) of a symbol: its callers up to `depth` steps, and the definitions it calls, one step.
 * The text is for render_mermaid; the header stands alone on its line.
 */
export function diagramOf(db: Database, name: string, depth: number): string {
  const maxDepth = Math.min(Math.max(Math.trunc(depth), 1), 3);
  // Callers and callees have a budget each, so a popular symbol cannot use up the callees.
  const callerEdges: Array<[string, string]> = [];
  const calleeEdges: Array<[string, string]> = [];
  let omitted = 0;
  const addEdge = (list: Array<[string, string]>, from: string, to: string): void => {
    if (list.some(([a, b]) => a === from && b === to)) return;
    if (list.length >= MAX_DIAGRAM_EDGES) {
      omitted++;
      return;
    }
    list.push([from, to]);
  };

  const visited = new Set<string>([name]);
  let frontier = [name];
  for (let level = 1; level <= maxDepth && frontier.length > 0; level++) {
    const next: string[] = [];
    for (const symbol of frontier) {
      const symbolDefs = defsNamed(db, symbol);
      const sites = definitionSites(symbolDefs);
      for (const ref of referencesOutsideDefinitions(refsNamed(db, symbol), symbol, symbolDefs)) {
        const owner = enclosingDef(db, ref.path, ref.line);
        if (owner === null || owner.name === null || (owner.name === symbol && sites.size === 1)) continue;
        addEdge(callerEdges, owner.name, symbol);
        if (!visited.has(owner.name)) {
          visited.add(owner.name);
          next.push(owner.name);
        }
      }
    }
    frontier = next;
  }
  const defs = defsNamed(db, name);
  for (const ref of callRefsOf(db, name, defs)) {
    for (const target of defsNamed(db, ref.name)) {
      if (target.name !== null) addEdge(calleeEdges, name, target.name);
    }
  }

  const ids = new Map<string, string>();
  const idOf = (node: string): string => {
    const known = ids.get(node);
    if (known !== undefined) return known;
    const id = `n${ids.size}`;
    ids.set(node, id);
    return id;
  };
  const edges = [...callerEdges, ...calleeEdges];
  const lines = ['graph LR'];
  if (edges.length === 0) lines.push(`  ${idOf(name)}["${name}"]`);
  for (const [from, to] of edges) lines.push(`  ${idOf(from)}["${from}"] --> ${idOf(to)}["${to}"]`);
  if (omitted > 0) lines.push(`  %% ${omitted} more edges left out`);
  return lines.join('\n');
}
