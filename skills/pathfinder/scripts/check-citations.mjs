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
const CITATION = /(?<![\w./$-])(\/?[A-Za-z0-9_.@+$][\w./()\[\]@+$-]*):(\d+)(?:-(\d+))?/g;
const MERMAID_OPEN = /^\s*(`{3,}|~{3,})[ \t]*mermaid[ \t]*$/;
const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}#{1,3}\s/;
const MERMAID_KEYWORD = /^(flowchart|graph|subgraph|end|classDef|class|style|linkStyle|click|direction)(?![\w-])/;
const NODE_ID = /^[A-Za-z0-9_](?:(?:[\w.]|-(?!-))*[A-Za-z0-9_])?$/;
const EDGE_ID = /(?<![\w@-])([A-Za-z0-9_](?:(?:[\w.]|-(?!-))*[A-Za-z0-9_])?)@(?=\s*(?:<|--|==|-[.]|~~|[ox]))/g;
const ARROW = /(?:<|(?<![\w-])[ox])?(?:--+|==+|-[\\.]+-?)(?:>|o|x)?|~{3,}|&/g;
const SUBGRAPH_DEF = /^subgraph(?![\w-])\s+([A-Za-z0-9_](?:(?:[\w.]|-(?!-))*[A-Za-z0-9_])?)/;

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
    // A host and port (`0.0.0.0:3000`) and an address and port match the pattern too: a path of digits and dots is no file.
    if (/^[\d.]+$/.test(path)) return false;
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
    if (char === '"') {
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
    if (char === '"') {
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
  const masked = maskInlineContexts(out);
  const spans = [];
  const patterns = [
    /(?<!-)--\s+[\s\S]+?\s+(--+>|---+(?![->])|--+[ox](?![\w-]))/g,
    /(?<!=)==\s+[\s\S]+?\s+(={2,}>|={3,}(?![=>]))/g,
    /(?<![-.])-[.]\s+[\s\S]+?\s+([.]->|[.]-(?!>))/g,
  ];
  for (const pattern of patterns) {
    for (const match of masked.matchAll(pattern)) {
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        replacement: ` ${match[1]} `,
      });
    }
  }
  spans.sort((left, right) => right.start - left.start);
  let stripped = out;
  for (const span of spans) {
    stripped = stripped.slice(0, span.start) + span.replacement + stripped.slice(span.end);
  }
  return stripped;
}

function consumeQuoted(text, start) {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === '\\' && index + 1 < text.length) index += 2;
    else if (text[index] === '"') return index + 1;
    else index += 1;
  }
  return text.length;
}

function consumeDelimited(text, start) {
  const stack = [matchingDelimiter(text[start])];
  let index = start + 1;
  while (index < text.length && stack.length > 0) {
    const char = text[index];
    if (char === '"') {
      index = consumeQuoted(text, index);
      continue;
    }
    if (char === '[' || char === '(' || char === '{') {
      stack.push(matchingDelimiter(char));
      index += 1;
      continue;
    }
    if (char === ']' || char === ')' || char === '}') {
      if (stack[stack.length - 1] !== char) return index;
      stack.pop();
      index += 1;
      continue;
    }
    index += 1;
  }
  return index;
}

function maskInlineContexts(text) {
  let masked = '';
  for (let index = 0; index < text.length; ) {
    const char = text[index];
    if (char === '"') {
      const end = consumeQuoted(text, index);
      masked += ' '.repeat(end - index);
      index = end;
      continue;
    }
    if (char === '[' || char === '(' || char === '{') {
      const end = consumeDelimited(text, index);
      masked += ' '.repeat(end - index);
      index = end;
      continue;
    }
    masked += char;
    index += 1;
  }
  return masked;
}

function maskMermaidStructures(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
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
        if (inner === '"') {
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

function matchingDelimiter(char) {
  return char === '[' ? ']' : char === '(' ? ')' : '}';
}

function parseNodeShape(text, start) {
  const stack = [];
  let index = start;
  if (text.startsWith('@{', start)) {
    stack.push('}');
    index += 2;
  } else if (text[start] === '[' || text[start] === '(' || text[start] === '{') {
    stack.push(matchingDelimiter(text[start]));
    index += 1;
  } else {
    return null;
  }
  while (index < text.length && stack.length > 0) {
    const char = text[index];
    if (char === '"') {
      index += 1;
      while (index < text.length) {
        if (text[index] === '\\' && index + 1 < text.length) index += 2;
        else if (text[index] === '"') {
          index += 1;
          break;
        } else {
          index += 1;
        }
      }
      continue;
    }
    if (char === '[' || char === '(' || char === '{') {
      stack.push(matchingDelimiter(char));
      index += 1;
      continue;
    }
    if (char === ']' || char === ')' || char === '}') {
      if (stack[stack.length - 1] !== char) return null;
      stack.pop();
      index += 1;
      continue;
    }
    index += 1;
  }
  if (stack.length > 0) return null;
  return { label: text.slice(start, index), end: index };
}

function parseAsymmetricShape(text, start) {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === '"') {
      index += 1;
      while (index < text.length) {
        if (text[index] === '\\' && index + 1 < text.length) index += 2;
        else if (text[index] === '"') {
          index += 1;
          break;
        } else {
          index += 1;
        }
      }
      continue;
    }
    if (text[index] === ']') return { label: text.slice(start, index + 1), end: index + 1 };
    index += 1;
  }
  return null;
}

function findNodeDefs(text) {
  const defs = [];
  for (let index = 0; index < text.length; ) {
    if (!/[A-Za-z0-9_]/.test(text[index])) {
      index += 1;
      continue;
    }
    const start = index;
    const idMatch = text.slice(index).match(/^[A-Za-z0-9_](?:(?:[\w.]|-(?!-))*[A-Za-z0-9_])?/);
    if (idMatch === null) {
      index += 1;
      continue;
    }
    const id = idMatch[0];
    index = start + id.length;
    let shapeStart = index;
    while (shapeStart < text.length && /\s/.test(text[shapeStart])) shapeStart += 1;
    const shape = parseNodeShape(text, shapeStart) ?? (text[shapeStart] === '>' ? parseAsymmetricShape(text, shapeStart) : null);
    if (shape === null) continue;
    defs.push({ id, label: shape.label, start, end: shape.end });
    index = shape.end;
  }
  return defs;
}

function maskNodeDefs(text, defs) {
  let out = '';
  let last = 0;
  for (const def of defs) {
    out += text.slice(last, def.start) + ' '.repeat(def.end - def.start);
    last = def.end;
  }
  return out + text.slice(last);
}

function isLabelFreeProperty(label) {
  return label.startsWith('@{') && !/\blabel\s*:/i.test(label);
}

function stripMermaidFrontmatter(text) {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return { text, skippedLines: 0 };
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end === -1) return { text, skippedLines: 0 };
  return { text: lines.slice(end + 1).join('\n'), skippedLines: end + 1 };
}

function parseMermaidBlock(text, startLine, block, ctx) {
  const body = stripMermaidFrontmatter(text);
  const statements = splitMermaidStatements(body.text, startLine + body.skippedLines);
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
    const nodeMatches = findNodeDefs(withoutClasses);
    for (const match of nodeMatches) {
      if (edgeIds.has(match.id) && match.label.startsWith('@{')) continue;
      block.defs.push({
        id: match.id,
        line: statement.line,
        cited: citations(match.label, ctx).length > 0,
        labelFree: isLabelFreeProperty(match.label),
      });
    }
    const withoutNodeDefs = maskNodeDefs(withoutClasses, nodeMatches);
    // Drop node labels and edge operators, then read the remaining node ids.
    const edges = withoutNodeDefs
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
  const defsById = new Map();
  for (const def of block.defs) {
    defined.add(def.id);
    if (!defsById.has(def.id)) defsById.set(def.id, []);
    defsById.get(def.id).push(def);
  }
  for (const defs of defsById.values()) {
    const concrete = defs.filter((def) => !def.labelFree);
    if (concrete.length === 0) {
      problems.push({ file, line: defs[0].line, kind: 'node-no-citation' });
      continue;
    }
    for (const def of concrete) {
      if (!def.cited) problems.push({ file, line: def.line, kind: 'node-no-citation' });
    }
  }
  const reported = new Set();
  for (const ref of block.refs) {
    if (block.subgraphs.has(ref.id) || defined.has(ref.id) || reported.has(ref.id)) continue;
    reported.add(ref.id);
    problems.push({ file, line: ref.line, kind: 'node-no-citation' });
  }
}

function parseBlockquoteLine(line) {
  let rest = line;
  let depth = 0;
  for (;;) {
    const match = rest.match(/^ {0,3}>[ \t]?(.*)$/);
    if (match === null) return { raw: line, content: rest, depth };
    depth += 1;
    rest = match[1];
  }
}

function stripBlockquotePrefixes(line, count) {
  let rest = line;
  for (let i = 0; i < count; i += 1) {
    const match = rest.match(/^ {0,3}>[ \t]?(.*)$/);
    if (match === null) return rest;
    rest = match[1];
  }
  return rest;
}

function parseListItemPrefix(line) {
  let rest = line;
  let width = 0;
  for (;;) {
    const match = rest.match(/^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/);
    if (match === null) return { content: rest, width };
    width += match[1].length;
    rest = match[2];
  }
}

function checkFlowchartLabels(file, lines, problems, ctx) {
  let block = null;
  let outerFenceChar = null;
  let outerFenceLength = 0;
  let outerFenceDepth = 0;
  let outerFenceListIndent = 0;
  let fenceChar = null;
  let fenceLength = 0;
  let fenceDepth = 0;
  let fenceListIndent = 0;
  let blockContent = '';
  let contentStart = 0;
  let flowchartBlocks = 0;
  let listIndent = 0;
  const closeBlock = () => {
    parseMermaidBlock(blockContent, contentStart, block, ctx);
    closeMermaidBlock(file, block, problems);
    block = null;
    fenceChar = null;
    fenceLength = 0;
    fenceDepth = 0;
    fenceListIndent = 0;
    blockContent = '';
  };
  lines.map(parseBlockquoteLine).forEach((node, index) => {
    const bqCandidate = (depth) => (depth > 0 ? stripBlockquotePrefixes(node.raw, depth) : node.raw);
    if (block !== null) {
      if (fenceDepth > 0 && node.depth < fenceDepth) {
        closeBlock();
      } else {
        const candidate = bqCandidate(fenceDepth);
        if (fenceListIndent > 0 && candidate.trim() !== '' && !candidate.startsWith(' '.repeat(fenceListIndent))) {
          closeBlock();
        } else {
          const lineCandidate = fenceListIndent > 0 ? candidate.slice(fenceListIndent) : candidate;
          const fence = lineCandidate.match(FENCE_LINE);
          if (fence && fence[1][0] === fenceChar && fence[1].length >= fenceLength && fence[2].trim() === '') {
            closeBlock();
          } else {
            blockContent += `${lineCandidate}\n`;
          }
          return;
        }
      }
    }
    if (outerFenceChar !== null) {
      if (outerFenceDepth > 0 && node.depth < outerFenceDepth) {
        outerFenceChar = null;
        outerFenceLength = 0;
        outerFenceDepth = 0;
        outerFenceListIndent = 0;
      } else {
        const candidate = bqCandidate(outerFenceDepth);
        if (outerFenceListIndent > 0 && candidate.trim() !== '' && !candidate.startsWith(' '.repeat(outerFenceListIndent))) {
          outerFenceChar = null;
          outerFenceLength = 0;
          outerFenceDepth = 0;
          outerFenceListIndent = 0;
        } else {
          const lineCandidate = outerFenceListIndent > 0 ? candidate.slice(outerFenceListIndent) : candidate;
          const fence = lineCandidate.match(FENCE_LINE);
          if (fence && fence[1][0] === outerFenceChar && fence[1].length >= outerFenceLength && fence[2].trim() === '') {
            outerFenceChar = null;
            outerFenceLength = 0;
            outerFenceDepth = 0;
            outerFenceListIndent = 0;
          }
          return;
        }
      }
    }
    const nodeText = node.content;
    const listItem = parseListItemPrefix(nodeText);
    const leadingSpaces = nodeText.match(/^ */)[0].length;
    if (listItem.width > 0) listIndent = listItem.width;
    else if (nodeText.trim() !== '' && leadingSpaces < listIndent) listIndent = 0;
    const listPrefixWidth =
      listItem.width > 0 ? listItem.width : listIndent > 0 && leadingSpaces >= listIndent ? listIndent : 0;
    const containerText = listPrefixWidth > 0 ? nodeText.slice(listPrefixWidth) : nodeText;
    const fence = containerText.match(FENCE_LINE);
    if (!fence) return;
    const open = containerText.match(MERMAID_OPEN);
    if (open) {
      block = { defs: [], refs: [], subgraphs: new Set() };
      flowchartBlocks += 1;
      fenceChar = open[1][0];
      fenceLength = open[1].length;
      fenceDepth = node.depth;
      fenceListIndent = listPrefixWidth;
      blockContent = '';
      contentStart = index + 2;
    } else {
      outerFenceChar = fence[1][0];
      outerFenceLength = fence[1].length;
      outerFenceDepth = node.depth;
      outerFenceListIndent = listPrefixWidth;
    }
  });
  if (block !== null) {
    parseMermaidBlock(blockContent, contentStart, block, ctx);
    closeMermaidBlock(file, block, problems);
  }
  return flowchartBlocks;
}

function checkDuplicationSections(file, lines, problems, ctx) {
  let heading = null;
  let keys = new Set();
  const flush = () => {
    if (heading !== null && keys.size < 2) problems.push({ file, line: heading, kind: 'duplication-needs-two' });
  };
  let fenceChar = null;
  let fenceLength = 0;
  lines.forEach((text, index) => {
    const fence = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceChar === null) {
      if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
        fenceChar = fence[1][0];
        fenceLength = fence[1].length;
        return;
      }
    } else {
      if (fence && fence[1][0] === fenceChar && fence[1].length >= fenceLength && fence[2].trim() === '') {
        fenceChar = null;
        fenceLength = 0;
      }
      return;
    }
    if (HEADING.test(text)) {
      flush();
      heading = index + 1;
      keys = new Set();
      if (!text.replace(/^ {0,3}/, '').startsWith('###')) heading = null;
      return;
    }
    if (heading === null) return;
    for (const match of citations(text, ctx)) {
      const start = Number(match[2]);
      const end = match[3] === undefined ? start : Number(match[3]);
      keys.add(`${canonicalCitationPath(ctx.root, match[1])}:${start}-${end}`);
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
      if (checkFlowchartLabels(file, lines, problems, ctx) === 0) {
        problems.push({ file, line: 0, kind: 'no-flowchart' });
      }
    }
    if (file === '02-duplication-report.md') checkDuplicationSections(file, lines, problems, ctx);
  }

  const ok = problems.length === 0;
  process.stdout.write(`${JSON.stringify({ ok, problems })}\n`);
  return ok ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
