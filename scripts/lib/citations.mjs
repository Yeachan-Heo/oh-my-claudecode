// Citation rules of skills/code-wiki/scripts/verify-wiki.mjs for documents that cite `path:line`. Ported in approach from
// claude-mem plugin/skills/pathfinder/SKILL.md (Apache-2.0).
//
// Functions here read files under the repository root. They never print or set an exit code.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

// `path:line` or `path:from-to`. A file extension is required so prose such as `e.g.:3` does not match. A path may start
// with `.` (`.github/workflows/ci.yml`), `./`, or any number of `../` segments; a `../` can climb out of the repository,
// and such a citation is reported as missing. Segments may hold route syntax: `[id]`, `[[...slug]]`, `(group)`, `@scope`
// and `+page`. REPO_PATH is the same path without a line, for a backticked path token.
const PATH_PATTERN = String.raw`\/?(?:\.{1,2}\/)*\.?[A-Za-z0-9_](?:[\w.@+-]|\/|\[\[[\w.-]+\]\]|\[[\w.-]+\]|\([\w.-]+\))*\.[A-Za-z0-9]+`;
const CITATION = new RegExp(String.raw`(?<![\w./-])(${PATH_PATTERN}):(\d+)(?:-(\d+))?`, 'g');
export const REPO_PATH = new RegExp(`^${PATH_PATTERN}$`);

export function isFile(path) {
  return existsSync(path) && statSync(path).isFile();
}

export function isDirectory(path) {
  return existsSync(path) && statSync(path).isDirectory();
}

function countLines(text) {
  if (text === '') return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

export function citations(text) {
  return [...text.matchAll(CITATION)];
}

export function createCitationContext(root) {
  return { root, lineCounts: new Map() };
}

// The absolute path of `path` under `root` when it is a regular file inside the root; otherwise null.
export function resolveRepoFile(root, path) {
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !isFile(abs)) return null;
  return abs;
}

// Returns 'missing-file', 'line-out-of-range' or null for a citation `path:from` or `path:from-to`.
export function citationKind(ctx, path, fromText, toText) {
  const abs = resolveRepoFile(ctx.root, path);
  if (abs === null) return 'missing-file';
  if (!ctx.lineCounts.has(abs)) ctx.lineCounts.set(abs, countLines(readFileSync(abs, 'utf8')));
  const count = ctx.lineCounts.get(abs);
  const start = Number(fromText);
  const end = toText === undefined ? start : Number(toText);
  if (start < 1 || end > count || start > end) return 'line-out-of-range';
  return null;
}
