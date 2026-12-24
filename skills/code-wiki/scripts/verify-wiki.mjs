// Verifier for a code-wiki output directory. Checks facts, not the prose of the pages.
//
// Usage: node verify-wiki.mjs <wiki-dir> [--root REPO]
//
// Checks every Markdown page at the top level and in modules/ and diagrams/: every fenced block (backticks or tildes) is closed, and each Mermaid block has a
// known diagram type; flowchart, graph and stateDiagram blocks have balanced brackets; flowchart and graph blocks
// have at most 50 distinct node identifiers. Pages in modules/ must cite only existing repository files and lines, and
// backticked repository paths must exist. Fenced code is not checked, and `host:port` text is not a citation. README.md
// must link only existing module pages. .codewiki-state.json must name the repository HEAD in `source_sha`.
// Prints {ok, problems:[{file,line,kind}]} as JSON; exits 1 when a problem is found and 2 on a usage error. `line` is
// 1-based; 0 means the whole file. Kinds: path_missing, line_out_of_range, fence_unterminated, mermaid_unterminated, mermaid_unknown_type,
// mermaid_unbalanced, mermaid_too_many_nodes, module_missing, state_missing, state_invalid, head_unavailable, state_stale.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import {
  citationKind,
  citations,
  createCitationContext,
  isDirectory,
  isFile,
  REPO_PATH,
  resolveRepoFile,
} from '../../../scripts/lib/citations.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

const STATE_FILE = '.codewiki-state.json';
const MAX_NODES = 50;
// A fence line: three or more backticks or tildes, then the info string (`mermaid` for a Mermaid block).
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const DIAGRAM_TYPE = /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(-v2)?|erDiagram|gantt|pie|journey|gitGraph|mindmap|timeline|quadrantChart|requirementDiagram|C4Context)\b/;
// Statements that declare or decorate a diagram but are not nodes.
const NON_NODE_LINE = /^(subgraph|end|classDef|class|style|linkStyle|click|direction|participant|actor|note|title|loop|alt|else|opt|par|and|rect|activate|deactivate|autonumber)\b/;
const BACKTICK = /`([^`\n]+)`/g;
// A backticked repository path: a citation path (REPO_PATH) that is not absolute. `path:line` is left to citations().
const isRepoPath = (token) => !token.startsWith('/') && REPO_PATH.test(token);
// Outside Key Files a backticked path needs a directory part, so a bare file name such as `index.ts` in prose is not checked.
const isPathToken = (token) => token.includes('/') && isRepoPath(token);
// Extensions that make `name.ext:digits` a file citation. Without one, `127.0.0.1:8080` is a host address.
const SOURCE_EXT = /\.(c|cc|cfg|cjs|conf|cpp|cs|css|go|h|hpp|html|ini|java|js|json|jsx|kt|lock|md|mjs|mts|php|py|rb|rs|scss|sh|sql|swift|toml|ts|tsx|txt|xml|ya?ml)$/i;
const MODULE_LINK = /\]\((?:\.\/)?(modules\/[^)\s#]+\.md)(?:#[^)\s]*)?\)/g;
const PAIRS = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set(Object.values(PAIRS));
// Only these types use brackets in their own syntax. The others (ER cardinality, async arrows, numbered messages, class
// members) do not, so their brackets are not checked.
const BRACKET_TYPE = /^(flowchart|graph|stateDiagram(-v2)?)\b/;
const FLOW_TYPE = /^(flowchart|graph)\b/;
// The flowchart asymmetric shape `A>text]`. It is a node definition only at the start of a statement or right after an arrow,
// `&` or edge label, so `A[x>y]` and a decision label such as `B{is n>0?}` are not matched.
const ASYMMETRIC = /(?:^\s*|(?:-\.->|-\.-|==>|-->|---|==|--|&)\s*(?:\|[^|\n]*\|\s*)?)[A-Za-z0-9_]+>[^\]\n]*\]/g;
// A Key Files claim is a list item or table cell in the `## Key Files` section whose backticked path opens the line, as in
// the template `- [`path`](link) - purpose`.
const KEY_FILES_HEADING = /^#{1,6}\s+Key Files\s*$/i;
const ANY_HEADING = /^#{1,6}\s/;
const KEY_FILE_PREFIX = /^\s*(?:[-*+]|\d+\.|\|)\s*\[?$/;
const FLOW_ARROW = /-\.->|-\.-|==>|-->|---|==|--|&/g;

function usage() {
  process.stderr.write('usage: verify-wiki.mjs <wiki-dir> [--root REPO]\n');
  return 2;
}

function parseArgs(argv) {
  const positional = [];
  let root = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') {
      if (i + 1 >= argv.length) return null;
      root = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--')) {
      return null;
    } else {
      positional.push(argv[i]);
    }
  }
  if (positional.length !== 1) return null;
  return { wikiDir: resolve(positional[0]), root: resolve(root ?? process.cwd()) };
}

// Top-level pages, then modules/ and diagrams/ pages, as paths relative to the wiki directory.
function markdownPages(wikiDir) {
  const pages = readdirSync(wikiDir)
    .filter((name) => name.endsWith('.md') && isFile(join(wikiDir, name)))
    .sort();
  for (const dir of ['modules', 'diagrams']) {
    const full = join(wikiDir, dir);
    if (!isDirectory(full)) continue;
    for (const name of readdirSync(full).filter((entry) => entry.endsWith('.md')).sort()) {
      pages.push(`${dir}/${name}`);
    }
  }
  return pages;
}

// Counts distinct node identifiers of a flowchart or graph line. Labels, edge labels, class suffixes and arrows are
// removed first, so their words are not nodes.
function countNodes(lines) {
  const ids = new Set();
  for (const { text } of lines) {
    const code = text.trim().replace(/%%.*$/, '').trim();
    if (code === '' || NON_NODE_LINE.test(code) || DIAGRAM_TYPE.test(code)) continue;
    const nodes = code
      .replace(/:::[\w-]+/g, ' ')
      .replace(/"[^"]*"/g, ' ')
      .replace(/--\s+[^>-]+?\s+-->/g, ' ')
      .replace(/\|[^|]*\|/g, ' ')
      .replace(ASYMMETRIC, ' ')
      .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, ' ')
      .replace(FLOW_ARROW, ' ');
    for (const match of nodes.matchAll(/[A-Za-z_][\w-]*/g)) ids.add(match[0]);
  }
  return ids.size;
}

// The line of the first bracket that does not close in its own order, or of the first bracket left open; null if none.
function unbalancedLine(lines) {
  const stack = [];
  for (const { text, line } of lines) {
    const code = text.replace(/%%.*$/, '').replace(/"[^"]*"/g, '').replace(ASYMMETRIC, ' ');
    for (const ch of code) {
      if (Object.hasOwn(PAIRS, ch)) {
        stack.push({ ch, line });
      } else if (CLOSERS.has(ch)) {
        const open = stack.pop();
        if (open === undefined || PAIRS[open.ch] !== ch) return line;
      }
    }
  }
  return stack.length > 0 ? stack[0].line : null;
}

function checkMermaidBlock(file, block, problems) {
  const meaningful = block.body.filter(({ text }) => text.trim() !== '' && !text.trim().startsWith('%%'));
  const type = meaningful[0]?.text.trim() ?? '';
  if (!DIAGRAM_TYPE.test(type)) {
    problems.push({ file, line: block.line, kind: 'mermaid_unknown_type' });
  }
  if (BRACKET_TYPE.test(type)) {
    const unbalanced = unbalancedLine(block.body);
    if (unbalanced !== null) problems.push({ file, line: unbalanced, kind: 'mermaid_unbalanced' });
  }
  if (FLOW_TYPE.test(type) && countNodes(meaningful.slice(1)) > MAX_NODES) {
    problems.push({ file, line: block.line, kind: 'mermaid_too_many_nodes' });
  }
}

// Fenced blocks in source order, and the 1-based lines of every closed block, fences included. A block opens with three or
// more backticks or tildes and closes with a run of the same character at least as long and nothing else on its line, so a shorter fence does not close a
// longer one. A block still open at the end of the file has `closed: false` and its lines are left out of `fenced`, so the
// rest of the page is still checked.
function scanFences(lines) {
  const blocks = [];
  const fenced = new Set();
  let open = null;
  lines.forEach((text, index) => {
    const line = index + 1;
    const match = FENCE.exec(text);
    const info = match?.[2].trim() ?? '';
    if (open === null) {
      // A backtick fence has no backtick in its info string, so ```x``` in prose is code in a line, not a fence.
      if (match !== null && !(match[1][0] === '`' && info.includes('`'))) {
        open = { line, mark: match[1][0], ticks: match[1].length, mermaid: info === 'mermaid', body: [] };
      }
      return;
    }
    if (match !== null && match[1][0] === open.mark && match[1].length >= open.ticks && info === '') {
      for (let n = open.line; n <= line; n += 1) fenced.add(n);
      blocks.push({ ...open, closed: true });
      open = null;
      return;
    }
    open.body.push({ text, line });
  });
  if (open !== null) blocks.push({ ...open, closed: false });
  return { blocks, fenced };
}

function checkMermaidFences(file, blocks, problems) {
  for (const block of blocks) {
    if (!block.closed) {
      problems.push({ file, line: block.line, kind: block.mermaid ? 'mermaid_unterminated' : 'fence_unterminated' });
    } else if (block.mermaid) {
      checkMermaidBlock(file, block, problems);
    }
  }
}

// A citation names a file when its path has a directory part or a source or doc extension. `127.0.0.1:8080` and
// `api.example.com:443` are host addresses, not citations.
function isFileCitation(path) {
  return path.includes('/') || SOURCE_EXT.test(path);
}

// Module pages are checked outside fenced code. A backticked path is repository-root-relative. It is checked when its first
// segment is a directory of the repository, or when it is a Key Files claim with a source or doc extension, whatever its first
// segment, so a runtime path such as `dist/index.js` in prose is not reported. A path in prose under an unknown directory is
// not checked.
function checkModulePage(ctx, file, lines, fenced, problems) {
  let inKeyFiles = false;
  lines.forEach((text, index) => {
    const line = index + 1;
    if (fenced.has(line)) return;
    if (ANY_HEADING.test(text)) inKeyFiles = KEY_FILES_HEADING.test(text);
    for (const match of citations(text)) {
      if (!isFileCitation(match[1])) continue;
      const kind = citationKind(ctx, match[1], match[2], match[3]);
      if (kind === 'missing-file') problems.push({ file, line, kind: 'path_missing' });
      if (kind === 'line-out-of-range') problems.push({ file, line, kind: 'line_out_of_range' });
    }
    for (const match of text.matchAll(BACKTICK)) {
      const token = match[1];
      const keyFile = inKeyFiles && KEY_FILE_PREFIX.test(text.slice(0, match.index)) && SOURCE_EXT.test(token) && isRepoPath(token);
      if (!keyFile && !isPathToken(token)) continue;
      if (resolveRepoFile(ctx.root, token) !== null) continue;
      if (keyFile || isDirectory(join(ctx.root, token.split('/')[0]))) {
        problems.push({ file, line, kind: 'path_missing' });
      }
    }
  });
}

function checkModuleLinks(wikiDir, file, lines, fenced, problems) {
  lines.forEach((text, index) => {
    const line = index + 1;
    if (fenced.has(line)) return;
    for (const match of text.matchAll(MODULE_LINK)) {
      if (!isFile(join(wikiDir, match[1]))) problems.push({ file, line, kind: 'module_missing' });
    }
  });
}

function checkState(wikiDir, root, problems) {
  const statePath = join(wikiDir, STATE_FILE);
  if (!isFile(statePath)) {
    problems.push({ file: STATE_FILE, line: 0, kind: 'state_missing' });
    return;
  }
  let state;
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    problems.push({ file: STATE_FILE, line: 0, kind: 'state_invalid' });
    return;
  }
  let head;
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    problems.push({ file: STATE_FILE, line: 0, kind: 'head_unavailable' });
    return;
  }
  if (state?.source_sha !== head) problems.push({ file: STATE_FILE, line: 0, kind: 'state_stale' });
}

function checkWiki(wikiDir, root, problems) {
  const ctx = createCitationContext(root);
  for (const file of markdownPages(wikiDir)) {
    const lines = readFileSync(join(wikiDir, file), 'utf8').split(/\r?\n/);
    const { blocks, fenced } = scanFences(lines);
    checkMermaidFences(file, blocks, problems);
    if (file.startsWith('modules/')) checkModulePage(ctx, file, lines, fenced, problems);
    if (file === 'README.md') checkModuleLinks(wikiDir, file, lines, fenced, problems);
  }
  checkState(wikiDir, root, problems);
}

function main(argv) {
  hardenWindowsExeSearch();
  const parsed = parseArgs(argv);
  if (parsed === null) return usage();
  const { wikiDir, root } = parsed;
  if (!isDirectory(wikiDir)) {
    process.stderr.write(`wiki directory not found: ${wikiDir}\n`);
    return 2;
  }

  const problems = [];
  checkWiki(wikiDir, root, problems);
  const ok = problems.length === 0;
  process.stdout.write(`${JSON.stringify({ ok, problems })}\n`);
  return ok ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
