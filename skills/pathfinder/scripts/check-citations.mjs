// Citation checker for pathfinder artifacts. Ported in approach from claude-mem
// plugin/skills/pathfinder/SKILL.md (Apache-2.0): its rule "reject a report without citations" is enforced here by code.
//
// Usage: node check-citations.mjs <artifact-dir> [--root REPO]
//
// Checks 00-features.md, 01-flowcharts/*.md and 02-duplication-report.md when they exist. 03-unified-proposal.md is not
// checked: a proposal may cite files the change creates. Prints {ok, problems:[{file,line,kind}]} as JSON; exits 1 when
// a problem is found and 2 on a usage error. Kinds: missing-file, line-out-of-range, node-no-citation,
// duplication-needs-two, no-citation, no-flowchart, no-artifacts. `line` is 1-based and points into the checked artifact
// file; 0 names the whole file, or for no-artifacts the artifact directory.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

// `path:line` or `path:from-to`. Extensionless paths are accepted when they look like repository paths
// (contain `/`) or resolve to an existing root-level file; prose such as `e.g.:3` is filtered out.
const CITATION = /(?<![\w./-])(\/?[A-Za-z0-9_.@+][\w./()\[\]@+-]*):(\d+)(?:-(\d+))?/g;
const MERMAID_OPEN = /^\s*```mermaid\s*$/;
const FENCE = /^\s*```/;
const HEADING = /^#{1,3}\s/;
const MERMAID_KEYWORD = /^(flowchart|graph|subgraph|end|classDef|class|style|linkStyle|click|direction)(?![\w-])/;
// `ID["label"]`, `ID[label]`, `ID("label")`, `ID(label)`, `ID{label}` and quoted variants. Property-style
// `@{...}` blocks end at the matching brace outside quoted strings, so braces in labels do not truncate them.
const NODE_DEF = /([A-Za-z0-9_][\w-]*)\s*(\["[^"]*"\]|\[[^\]]*\]|\("[^"]*"\)|\([^)]*\)|\{"[^"]*"\}|\{[^}]*\}|@\{(?:[^}"']|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*\})/g;
const ASYMMETRIC_NODE_DEF = /([A-Za-z0-9_](?:[\w-]*[\w])?)\s*(>[^\]]*\])/g;
const NODE_ID = /^[A-Za-z0-9_][\w-]*$/;
const EDGE_ID = /(?<![\w@-])([A-Za-z0-9_][\w-]*)@(?=\s*(?:<|--|==|-[\.]|~~|[ox]))/g;
const ARROW = /(?:<|(?<![\w-])[ox])?(?:--+|==+|-[.]-?)(?:>|o|x)?|~{3,}|&/g;
const SUBGRAPH_DEF = /^subgraph(?![\w-])\s+([A-Za-z0-9_][\w-]*)/;

function usage() {
  process.stderr.write('usage: check-citations.mjs <artifact-dir> [--root REPO]\n');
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
  return { artifactDir: resolve(positional[0]), root: resolve(root ?? process.cwd()) };
}

function isFile(path) {
  return existsSync(path) && statSync(path).isFile();
}

function isDirectory(path) {
  return existsSync(path) && statSync(path).isDirectory();
}

function countLines(text) {
  if (text === '') return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

function canonicalCitationPath(root, citationPath) {
  return relative(root, resolve(root, citationPath)).split(sep).join('/');
}

function citations(text, ctx = null) {
  return [...text.matchAll(CITATION)].filter((match) => {
    const path = match[1];
    if (/\.[A-Za-z0-9]+$/.test(path) || path.includes('/')) return true;
    return ctx !== null && isFile(resolve(ctx.root, path));
  });
}

function citationKind(ctx, path, fromText, toText) {
  const abs = resolve(ctx.root, path);
  const rel = relative(ctx.root, abs);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !isFile(abs)) return 'missing-file';
  if (!ctx.lineCounts.has(abs)) ctx.lineCounts.set(abs, countLines(readFileSync(abs, 'utf8')));
  const count = ctx.lineCounts.get(abs);
  const start = Number(fromText);
  const end = toText === undefined ? start : Number(toText);
  if (start < 1 || end > count || start > end) return 'line-out-of-range';
  return null;
}

// Returns the number of valid citations in the file.
function checkCitations(ctx, file, lines, problems) {
  let valid = 0;
  lines.forEach((text, index) => {
    for (const match of citations(text, ctx)) {
      const kind = citationKind(ctx, match[1], match[2], match[3]);
      if (kind === null) valid += 1;
      else problems.push({ file, line: index + 1, kind });
    }
  });
  return valid;
}

function splitMermaidStatements(text, startLine = 1) {
  const statements = [];
  let current = '';
  let currentLine = startLine;
  let line = startLine;
  let quote = null;
  let depth = 0;
  let inComment = false;
  const flush = () => {
    if (current.trim() !== '') statements.push({ text: current, line: currentLine });
    current = '';
    currentLine = line;
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inComment) {
      if (char === '\n') {
        inComment = false;
        line += 1;
        currentLine = line;
      }
      continue;
    }
    if (quote !== null) {
      current += char;
      if (char === '\\' && i + 1 < text.length) {
        current += text[++i];
      } else if (char === quote) {
        quote = null;
      } else if (char === '\n') {
        line += 1;
      }
      continue;
    }
    if (char === '%' && text[i + 1] === '%' && current.trim() === '') {
      inComment = true;
      i += 1;
      current = '';
      continue;
    }
    if (char === ';' && depth === 0) {
      flush();
      continue;
    }
    if (char === '\n' && depth === 0) {
      flush();
      line += 1;
      currentLine = line;
      continue;
    }
    if (current === '') currentLine = line;
    current += char;
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '[' || char === '(' || char === '{') {
      depth += 1;
    } else if (char === ']' || char === ')' || char === '}') {
      depth = Math.max(0, depth - 1);
    } else if (char === '\n') {
      line += 1;
    }
  }
  flush();
  return statements;
}

function stripEdgeLabels(text) {
  let out = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote !== null) {
      out += char;
      if (char === '\\' && i + 1 < text.length) out += text[++i];
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      continue;
    }
    if (char === '[' || char === '(' || char === '{') {
      depth += 1;
      out += char;
      continue;
    }
    if (char === ']' || char === ')' || char === '}') {
      depth = Math.max(0, depth - 1);
      out += char;
      continue;
    }
    if (char === '|' && depth === 0) {
      const end = text.indexOf('|', i + 1);
      if (end !== -1) {
        out += ' ';
        i = end;
        continue;
      }
    }
    out += char;
  }
  return out
    .replace(/--\s+[^>-]+?\s+-->/g, ' --> ')
    .replace(/==\s+[^>=]+?\s+==>/g, ' ==> ')
    .replace(/-[.]\s+[^.>-]+?\s+[.]->/g, ' -.-> ');
}

function maskMermaidStructures(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"' || char === "'") {
      const quote = char;
      out += ' ';
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) i += 2;
        else if (text[i] === quote) break;
        else i += 1;
      }
      out += ' ';
      continue;
    }
    if (char === '[' || char === '(' || char === '{') {
      let depth = 1;
      out += ' ';
      i += 1;
      while (i < text.length && depth > 0) {
        const inner = text[i];
        if (inner === '"' || inner === "'") {
          const quote = inner;
          i += 1;
          while (i < text.length) {
            if (text[i] === '\\' && i + 1 < text.length) i += 2;
            else if (text[i] === quote) break;
            else i += 1;
          }
        } else if (inner === '[' || inner === '(' || inner === '{') {
          depth += 1;
        } else if (inner === ']' || inner === ')' || inner === '}') {
          depth -= 1;
        }
        i += 1;
      }
      out += ' ';
      i -= 1;
      continue;
    }
    out += char;
  }
  return out;
}

function parseMermaidBlock(text, startLine, block, ctx) {
  const statements = splitMermaidStatements(text, startLine);
  const edgeIds = new Set();
  for (const statement of statements) {
    const trimmed = statement.text.trim();
    if (trimmed === '' || trimmed.startsWith('%%') || MERMAID_KEYWORD.test(trimmed)) continue;
    const withoutClasses = stripEdgeLabels(trimmed.replace(/:::[\w-]+/g, ''));
    for (const match of maskMermaidStructures(withoutClasses).matchAll(EDGE_ID)) edgeIds.add(match[1]);
  }
  for (const statement of statements) {
    const trimmed = statement.text.trim();
    if (trimmed === '' || trimmed.startsWith('%%')) continue;
    const subgraph = trimmed.match(SUBGRAPH_DEF);
    if (subgraph) {
      block.subgraphs.add(subgraph[1]);
      continue;
    }
    if (MERMAID_KEYWORD.test(trimmed)) continue;
    const withoutClasses = stripEdgeLabels(trimmed.replace(/:::[\w-]+/g, ''));
    const nodeMatches = [...withoutClasses.matchAll(NODE_DEF)];
    for (const match of nodeMatches) {
      if (edgeIds.has(match[1]) && match[2].startsWith('@{')) continue;
      block.defs.push({ id: match[1], line: statement.line, cited: citations(match[2], ctx).length > 0 });
    }
    const withoutNodeDefs = withoutClasses.replace(NODE_DEF, (match) => ' '.repeat(match.length));
    for (const match of withoutNodeDefs.matchAll(ASYMMETRIC_NODE_DEF)) {
      block.defs.push({ id: match[1], line: statement.line, cited: citations(match[2], ctx).length > 0 });
    }
    // Drop node labels and edge operators, then read the remaining node ids.
    const edges = withoutClasses
      .replace(NODE_DEF, ' ')
      .replace(ASYMMETRIC_NODE_DEF, ' ')
      .replace(/\|[^|]*\|/g, ' ')
      .replace(ARROW, ' ');
    for (const part of edges.split(/\s+/)) {
      const id = part.trim();
      if (id !== '' && NODE_ID.test(id)) block.refs.push({ id, line: statement.line });
    }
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
    if (block.subgraphs.has(ref.id) || defined.has(ref.id) || reported.has(ref.id)) continue;
    reported.add(ref.id);
    problems.push({ file, line: ref.line, kind: 'node-no-citation' });
  }
}

function checkFlowchartLabels(file, lines, problems, ctx) {
  let block = null;
  let content = '';
  let contentStart = 0;
  lines.forEach((text, index) => {
    if (block === null) {
      if (MERMAID_OPEN.test(text)) {
        block = { defs: [], refs: [], subgraphs: new Set() };
        content = '';
        contentStart = index + 2;
      }
      return;
    }
    if (FENCE.test(text)) {
      parseMermaidBlock(content, contentStart, block, ctx);
      closeMermaidBlock(file, block, problems);
      block = null;
      content = '';
      return;
    }
    content += `${text}\n`;
  });
  if (block !== null) {
    parseMermaidBlock(content, contentStart, block, ctx);
    closeMermaidBlock(file, block, problems);
  }
}

function checkDuplicationSections(file, lines, problems, ctx) {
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
      heading = index + 1;
      keys = new Set();
      if (!text.startsWith('###')) heading = null;
      return;
    }
    if (heading === null) return;
    for (const match of citations(text, ctx)) {
      keys.add(`${canonicalCitationPath(ctx.root, match[1])}:${match[2]}-${match[3] ?? match[2]}`);
    }
  });
  flush();
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed === null) return usage();
  const { artifactDir, root } = parsed;
  if (!isDirectory(artifactDir)) {
    process.stderr.write(`artifact directory not found: ${artifactDir}\n`);
    return 2;
  }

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

  const ctx = { root, lineCounts: new Map() };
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
      checkFlowchartLabels(file, lines, problems, ctx);
    }
    if (file === '02-duplication-report.md') checkDuplicationSections(file, lines, problems, ctx);
  }

  const ok = problems.length === 0;
  process.stdout.write(`${JSON.stringify({ ok, problems })}\n`);
  return ok ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
