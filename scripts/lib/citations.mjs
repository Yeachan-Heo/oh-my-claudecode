// Citation rules for artifacts that cite `path:line`. Shared by skills/pathfinder/scripts/check-citations.mjs and
// skills/code-wiki/scripts/verify-wiki.mjs. Ported in approach from claude-mem plugin/skills/pathfinder/SKILL.md
// (Apache-2.0): its rule "reject a report without citations" is enforced here by code.
//
// Functions here read files under the repository root and return problems. They never print or set an exit code.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

// `path:line` or `path:from-to`. A file extension is required so prose such as `e.g.:3` does not match. A path may start
// with `.` (`.github/workflows/ci.yml`), `./` or `../`; the last two resolve outside the repository and are reported.
const CITATION = /(?<![\w./-])(\/?(?:\.{1,2}\/)?\.?[A-Za-z0-9_][\w./-]*\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?/g;
const MERMAID_OPEN = /^\s*```mermaid\s*$/;
const FENCE = /^\s*```/;
const HEADING = /^#{1,3}\s/;
const MERMAID_KEYWORD = /^(flowchart|graph|subgraph|end|classDef|class|style|linkStyle|click|direction)\b/;
// `ID["label"]`, `ID[label]`, `ID("label")`, `ID(label)`, `ID{label}` and quoted variants.
const NODE_DEF = /([A-Za-z_][\w-]*)\s*(\["[^"]*"\]|\[[^\]]*\]|\("[^"]*"\)|\([^)]*\)|\{"[^"]*"\}|\{[^}]*\})/g;
const NODE_ID = /^[A-Za-z_][\w-]*$/;
const ARROW = /-\.->|-\.-|==>|-->|---|==|--|&/;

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

// Returns the number of valid citations in the file.
export function checkCitations(ctx, file, lines, problems) {
  let valid = 0;
  lines.forEach((text, index) => {
    for (const match of citations(text)) {
      const kind = citationKind(ctx, match[1], match[2], match[3]);
      if (kind === null) valid += 1;
      else problems.push({ file, line: index + 1, kind });
    }
  });
  return valid;
}

function parseMermaidLine(text, lineNo, block) {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.startsWith('%%') || MERMAID_KEYWORD.test(trimmed)) return;
  const withoutClasses = trimmed.replace(/:::[\w-]+/g, '');
  for (const match of withoutClasses.matchAll(NODE_DEF)) {
    block.defs.push({ id: match[1], line: lineNo, cited: citations(match[2]).length > 0 });
  }
  // Drop node labels and edge labels, then read the node ids between the arrows.
  const edges = withoutClasses
    .replace(NODE_DEF, ' ')
    .replace(/\|[^|]*\|/g, ' ')
    .replace(/--\s+[^>-]+?\s+-->/g, ' --> ');
  for (const part of edges.split(ARROW)) {
    const id = part.trim();
    if (NODE_ID.test(id)) block.refs.push({ id, line: lineNo });
  }
}

function closeMermaidBlock(file, block, problems) {
  const defined = new Set();
  for (const def of block.defs) {
    defined.add(def.id);
    if (!def.cited) problems.push({ file, line: def.line, kind: 'node-no-citation' });
  }
  const reported = new Set();
  for (const ref of block.refs) {
    if (defined.has(ref.id) || reported.has(ref.id)) continue;
    reported.add(ref.id);
    problems.push({ file, line: ref.line, kind: 'node-no-citation' });
  }
}

export function checkFlowchartLabels(file, lines, problems) {
  let block = null;
  lines.forEach((text, index) => {
    if (block === null) {
      if (MERMAID_OPEN.test(text)) block = { defs: [], refs: [] };
      return;
    }
    if (FENCE.test(text)) {
      closeMermaidBlock(file, block, problems);
      block = null;
      return;
    }
    parseMermaidLine(text, index + 1, block);
  });
  // A block still open at the end of the file is checked as well.
  if (block !== null) closeMermaidBlock(file, block, problems);
}

export function checkDuplicationSections(file, lines, problems) {
  let heading = null;
  let keys = new Set();
  const flush = () => {
    if (heading !== null && keys.size < 2) problems.push({ file, line: heading, kind: 'duplication-needs-two' });
  };
  let inFence = false;
  lines.forEach((text, index) => {
    if (FENCE.test(text)) {
      inFence = !inFence;
      return;
    }
    if (!inFence && HEADING.test(text)) {
      flush();
      heading = null;
      keys = new Set();
      if (text.startsWith('###')) heading = index + 1;
      return;
    }
    if (heading === null) return;
    for (const match of citations(text)) keys.add(`${match[1]}:${match[2]}-${match[3] ?? match[2]}`);
  });
  flush();
}

// Checks the artifact files of a pathfinder run in `artifactDir` and returns the problems found.
export function checkArtifacts(artifactDir, root) {
  const targets = [];
  for (const name of ['00-features.md', '02-duplication-report.md']) {
    if (isFile(join(artifactDir, name))) targets.push(name);
  }
  const flowDir = join(artifactDir, '01-flowcharts');
  if (isDirectory(flowDir)) {
    for (const name of readdirSync(flowDir).filter((entry) => entry.endsWith('.md')).sort()) {
      targets.push(`01-flowcharts/${name}`);
    }
  }

  const ctx = createCitationContext(root);
  const problems = [];
  if (targets.length === 0) problems.push({ file: '.', line: 0, kind: 'no-artifacts' });
  if (isDirectory(flowDir) && !targets.some((target) => target.startsWith('01-flowcharts/'))) {
    problems.push({ file: '01-flowcharts', line: 0, kind: 'no-flowchart' });
  }
  for (const file of targets) {
    const lines = readFileSync(join(artifactDir, file), 'utf8').split('\n');
    if (checkCitations(ctx, file, lines, problems) === 0) problems.push({ file, line: 0, kind: 'no-citation' });
    if (file.startsWith('01-flowcharts/')) {
      if (!lines.some((text) => MERMAID_OPEN.test(text))) problems.push({ file, line: 0, kind: 'no-flowchart' });
      checkFlowchartLabels(file, lines, problems);
    }
    if (file === '02-duplication-report.md') checkDuplicationSections(file, lines, problems);
  }
  return problems;
}
