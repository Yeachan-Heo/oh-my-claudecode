// Ranking and rendering of the repo map, shared by the repo_map tool (src/tools/repo-map-tools.ts) and the SessionStart block
// (scripts/lib/repo-map-start.mjs). Pure functions over the cached symbols; the algorithm is described in the tool's file header.
import { execFileSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { sep } from 'node:path';

export const BYTES_PER_TOKEN = 4;
const RECENT_FILES = 20;
const RECENT_COMMITS = 50;
// A name defined in more files than this carries no link (common names such as `get`).
const MAX_DEFINERS = 5;
const DAMPING = 0.85;
const ITERATIONS = 30;

export function toPosix(path) {
  return sep === '/' ? path : path.split(sep).join('/');
}

/** Files changed in the last commits, most recent first, relative to root. */
export function recentGitFiles(root) {
  let output;
  try {
    output = execFileSync(
      'git',
      ['-C', root, 'log', '--relative', `-n${RECENT_COMMITS}`, '--name-only', '--format='],
      { encoding: 'utf-8', timeout: 5_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch {
    // Not a git repository, or git is not installed: no recent files.
    return [];
  }
  const seen = new Set();
  for (const line of output.split('\n')) {
    if (line) seen.add(toPosix(line));
    if (seen.size >= RECENT_FILES) break;
  }
  return [...seen];
}

/**
 * PageRank over the files. A file links to each file that defines a name it refers to (one link per
 * defining file, weight = square root of the number of references). Files without links spread their
 * rank over the personalisation set. Returns one rank per entry of `files`.
 */
function rankFiles(files, personal) {
  const n = files.length;
  const definers = new Map();
  files.forEach((file, i) => {
    for (const def of file.defs) {
      let set = definers.get(def.name);
      if (!set) {
        set = new Set();
        definers.set(def.name, set);
      }
      set.add(i);
    }
  });

  const links = files.map(() => new Map());
  files.forEach((file, i) => {
    const counts = new Map();
    for (const ref of file.refs) counts.set(ref.name, (counts.get(ref.name) ?? 0) + 1);
    for (const [name, count] of counts) {
      const targets = definers.get(name);
      if (!targets || targets.size > MAX_DEFINERS) continue;
      for (const j of targets) {
        if (j === i) continue;
        links[i].set(j, (links[i].get(j) ?? 0) + Math.sqrt(count));
      }
    }
  });
  const linkTotal = links.map((map) => [...map.values()].reduce((sum, w) => sum + w, 0));

  const personalIndexes = files
    .map((file, i) => (personal.has(file.rel) ? i : -1))
    .filter((i) => i >= 0);
  const teleport = new Array(n).fill(personalIndexes.length === 0 ? 1 / n : 0);
  for (const i of personalIndexes) teleport[i] = 1 / personalIndexes.length;

  let rank = teleport.slice();
  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const next = new Array(n).fill(0);
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      if (linkTotal[i] === 0) {
        dangling += rank[i];
        continue;
      }
      for (const [j, weight] of links[i]) {
        next[j] += (DAMPING * rank[i] * weight) / linkTotal[i];
      }
    }
    for (let i = 0; i < n; i++) {
      next[i] += (1 - DAMPING) * teleport[i] + DAMPING * dangling * teleport[i];
    }
    rank = next;
  }
  return rank;
}

/** The files that define something, highest rank first (ties by path). */
export function orderByRank(files, personal) {
  const ranks = rankFiles(files, personal);
  return files
    .map((file, i) => ({ file, rank: ranks[i] }))
    .filter((entry) => entry.file.defs.length > 0)
    .sort((a, b) => b.rank - a.rank || (a.file.rel < b.file.rel ? -1 : a.file.rel > b.file.rel ? 1 : 0))
    .map((entry) => entry.file);
}

function lineCost(line) {
  return Buffer.byteLength(line) + 1;
}

/**
 * Lines of the map in rank order. A file gets its header line only with its first definition, and
 * the map stops at the first line that does not fit: a lower-ranked file is never shown before a
 * higher-ranked one is cut.
 */
export function renderBody(ranked, budgetBytes) {
  const lines = [];
  let used = 0;
  for (const file of ranked) {
    const header = `${file.rel}:`;
    const defLines = file.defs.map((def) => `  L${def.line} ${def.signature}`);
    if (used + lineCost(header) + lineCost(defLines[0]) > budgetBytes) return lines;
    lines.push(header, defLines[0]);
    used += lineCost(header) + lineCost(defLines[0]);
    for (const line of defLines.slice(1)) {
      if (used + lineCost(line) > budgetBytes) return lines;
      lines.push(line);
      used += lineCost(line);
    }
  }
  return lines;
}
