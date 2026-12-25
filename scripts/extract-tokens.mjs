// Deterministic design-token extraction for the design-extract skill.
//
// Reads literal values only: custom properties declared in :root (CSS),
// `colors` and `spacing` objects in tailwind/theme config files, and
// tokens.json. Project code is never executed.
//
// Writes <out>/10_design/tokens.json (W3C-style $value and $type with an omc
// block) and <out>/90_evidence/conflicts.md. When sources disagree, the higher
// confidence wins; on equal confidence the first source in path order is kept.
// A token that is also the prefix of other tokens is stored at <name>.DEFAULT.
// A tokens.json file that cannot be parsed is listed in conflicts.md and skipped.
// A nested git checkout or submodule is listed there too and not read.
//
// Confidence scheme adapted from claude-octopus (MIT),
// .claude/skills/extract-skill/SKILL.md.

import console from 'node:console';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { stripLeadingUtf8Bom } from './lib/utf8-bom.mjs';
import { assertWriteInside } from './lib/atomic-write.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const CONFIDENCE = { code: 0.95, css: 0.9 };
const SKIP_DIRS = new Set(['.claude', '.git', '.next', '.omc', '.worktrees', 'build', 'coverage', 'dist', 'node_modules', 'out']);
const MAX_DEPTH = 8;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const TAILWIND_GROUPS = { colors: 'color', spacing: 'space' };

const KEY = /[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/y;
const STRING = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/y;

function sourceKindOf(name) {
  if (name.endsWith('.css')) return 'css';
  if (/^tailwind\.config\.(?:c|m)?[jt]s$/.test(name)) return 'tailwind';
  if (/^theme\.(?:c|m)?(?:[jt]s|json)$/.test(name)) return 'theme';
  if (name === 'tokens.json') return 'tokens-json';
  return null;
}

function listFiles(project, outRoot, unreadable) {
  const files = [];
  const visit = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === project) throw error; // an unreadable --project stops the run
      unreadable.push({ file: relative(project, dir).split(sep).join('/'), reason: `cannot list directory (${error.code ?? 'unknown error'})` });
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && full !== outRoot) {
          // A nested checkout or submodule is another repository, not source of this project. It is listed, not read.
          if (existsSync(join(full, '.git'))) {
            unreadable.push({ file: relative(project, full).split(sep).join('/'), reason: 'nested git checkout or submodule, not read' });
          } else if (depth < MAX_DEPTH) {
            visit(full, depth + 1);
          }
        }
      } else if (entry.isFile() && sourceKindOf(entry.name) !== null) {
        files.push(full);
      }
    }
  };
  visit(project, 0);
  return files.sort();
}

function segmentsOf(name) {
  return name.split('-').filter((part) => part !== '');
}

function cssCandidates(text) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const found = [];
  for (const [, selectors, body] of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    // The rule counts when its selector list has :root (or html:root) as one selector, e.g. ":root, [data-theme=light]".
    const list = selectors.slice(selectors.lastIndexOf(';') + 1).split(',').map((selector) => selector.trim());
    if (!list.some((selector) => selector === ':root' || selector === 'html:root')) continue;
    for (const [, name, raw] of body.matchAll(/--([\w-]+)\s*:\s*([^;]+?)\s*(?:;|$)/g)) {
      found.push({ segments: segmentsOf(name), value: raw });
    }
  }
  return found;
}

function matchAt(re, src, index) {
  re.lastIndex = index;
  return re.exec(src);
}

function unescapeText(text) {
  return text.replace(/\\(.)/g, '$1');
}

function unquote(text) {
  const first = text[0];
  return first === "'" || first === '"' ? unescapeText(text.slice(1, -1)) : text;
}

function skipTrivia(src, index) {
  let i = index;
  while (i < src.length) {
    if (/\s/.test(src[i])) i += 1;
    else if (src.startsWith('//', i)) {
      const end = src.indexOf('\n', i);
      i = end < 0 ? src.length : end + 1;
    } else if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else break;
  }
  return i;
}

// A ' or " string ends at its line end unless the line ends in a backslash; a template literal may span lines.
function skipString(src, index) {
  const quote = src[index];
  for (let j = index + 1; j < src.length; j += 1) {
    if (src[j] === '\\') j += src.startsWith('\r\n', j + 1) ? 2 : 1;
    else if (src[j] === quote) return j + 1;
    else if (src[j] === '\n' && quote !== '`') return j;
  }
  return src.length;
}

// A `/` opens a regex literal, not a division, after a character that cannot end an operand. Returns the index past it, or -1.
function regexEnd(src, index) {
  let p = index - 1;
  while (p >= 0 && /\s/.test(src[p])) p -= 1;
  if (p >= 0 && !/[(,=:[!&|?{};+\-*%<>~^]/.test(src[p])) return -1;
  let inClass = false;
  for (let j = index + 1; j < src.length && src[j] !== '\n'; j += 1) {
    const c = src[j];
    if (c === '\\') j += 1;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      j += 1;
      while (j < src.length && /[a-z]/i.test(src[j])) j += 1;
      return j;
    }
  }
  return -1;
}

// Moves past one object entry: stops at the depth-0 comma or closing brace that ends it.
function skipEntry(src, index) {
  let depth = 0;
  let i = index;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      i = skipString(src, i);
      continue;
    }
    if (src.startsWith('//', i) || src.startsWith('/*', i)) {
      i = skipTrivia(src, i);
      continue;
    }
    if (c === '/') {
      const end = regexEnd(src, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === '}' && depth === 0) return i;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) return i;
    i += 1;
  }
  return i;
}

// Parses a JavaScript or JSON object literal made only of string values and nested objects.
// Entries with any other value (identifiers, calls, template strings) are skipped, never evaluated.
function parseObject(src, start) {
  const entries = [];
  let i = start + 1;
  for (;;) {
    i = skipTrivia(src, i);
    if (i >= src.length) return null;
    const c = src[i];
    if (c === '}') return { entries, end: i + 1 };
    if (c === ',') {
      i += 1;
      continue;
    }
    const entryStart = i;
    const key = matchAt(KEY, src, i);
    if (!key) {
      i = skipEntry(src, entryStart);
      continue;
    }
    let j = skipTrivia(src, i + key[0].length);
    if (src[j] !== ':') {
      i = skipEntry(src, entryStart);
      continue;
    }
    j = skipTrivia(src, j + 1);
    let entry = null;
    let next = j;
    if (src[j] === '{') {
      const child = parseObject(src, j);
      if (!child) return null;
      entry = { key: unquote(key[0]), children: child.entries };
      next = child.end;
    } else {
      const str = matchAt(STRING, src, j);
      if (str) {
        entry = { key: unquote(key[0]), value: unescapeText(str[1] ?? str[2]) };
        next = j + str[0].length;
      }
    }
    const after = entry ? skipTrivia(src, next) : -1;
    if (entry && (src[after] === ',' || src[after] === '}')) {
      entries.push(entry);
      i = after;
    } else {
      i = skipEntry(src, entryStart);
    }
  }
}

function entriesToCandidates(entries, prefix) {
  const found = [];
  for (const entry of entries) {
    const own = entry.key === 'DEFAULT' ? [] : segmentsOf(entry.key);
    const segments = [...prefix, ...own];
    if ('value' in entry) {
      if (segments.length > 0) found.push({ segments, value: entry.value });
    } else {
      found.push(...entriesToCandidates(entry.children, segments));
    }
  }
  return found;
}

// A `colors:` or `spacing:` key, bare or quoted, followed by an object.
const GROUP_KEY = /(?:(['"])(colors|spacing)\1|\b(colors|spacing))\s*:\s*\{/y;

// Reads code only: comments, string and regex literals are skipped, so a commented-out or quoted block is never a token.
function tailwindCandidates(text) {
  const found = [];
  let i = 0;
  while (i < text.length) {
    const key = matchAt(GROUP_KEY, text, i);
    if (key) {
      const object = parseObject(text, i + key[0].length - 1);
      if (object) found.push(...entriesToCandidates(object.entries, [TAILWIND_GROUPS[key[2] ?? key[3]]]));
      i += key[0].length;
    } else if (text.startsWith('//', i) || text.startsWith('/*', i)) {
      i = skipTrivia(text, i);
    } else if (text[i] === '/' && regexEnd(text, i) >= 0) {
      i = regexEnd(text, i);
    } else if (text[i] === '"' || text[i] === "'" || text[i] === '`') {
      i = skipString(text, i);
    } else {
      i += 1;
    }
  }
  return found;
}

// A DTCG alias such as "{color.blue-500}" names another token; it is not a literal value.
const DTCG_ALIAS = /^\{[^{}]+\}$/;

function tokenJsonCandidates(text) {
  const found = [];
  const visit = (node, segments) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    if (typeof node.$value === 'string') {
      if (segments.length > 0 && !DTCG_ALIAS.test(node.$value)) {
        found.push({ segments, value: node.$value, type: typeof node.$type === 'string' ? node.$type : undefined });
      }
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (!key.startsWith('$')) visit(child, [...segments, ...segmentsOf(key)]);
    }
  };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('invalid JSON'); // the parser's message quotes the file, so only this fixed reason is recorded
  }
  visit(data, []);
  return found;
}

function candidatesFrom(kind, text, file) {
  const confidence = kind === 'css' ? CONFIDENCE.css : CONFIDENCE.code;
  const found = kind === 'css' ? cssCandidates(text) : kind === 'tokens-json' ? tokenJsonCandidates(text) : tailwindCandidates(text);
  return found
    .filter((candidate) => !candidate.segments.includes('__proto__'))
    // A reference such as var(--x) or hsl(var(--x)) is not a literal value, whatever the source.
    .filter((candidate) => !candidate.value.includes('var('))
    .map((candidate) => ({ ...candidate, source: kind === 'css' ? 'css-variable' : kind, confidence, file }));
}

function inferType(value) {
  if (/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value) || /^(?:rgb|rgba|hsl|hsla)\(/i.test(value)) return 'color';
  if (/^-?\d*\.?\d+(?:px|rem|em)$/.test(value)) return 'dimension';
  return undefined;
}

function leafOf(candidate) {
  const type = candidate.type ?? inferType(candidate.value);
  return {
    $value: candidate.value,
    ...(type === undefined ? {} : { $type: type }),
    omc: { source: candidate.source, confidence: candidate.confidence, file: candidate.file },
  };
}

function compareSegments(a, b) {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

// Returns the dotted path of the token that blocks this leaf, or null when the leaf was placed.
function insertLeaf(tree, winner) {
  const { segments } = winner;
  let node = tree;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (!Object.hasOwn(node, segment)) node[segment] = {};
    else if (node[segment].$value !== undefined) return segments.slice(0, i + 1).join('.');
    node = node[segment];
  }
  const last = segments[segments.length - 1];
  if (Object.hasOwn(node, last)) return segments.join('.');
  node[last] = leafOf(winner);
  return null;
}

function resolveTokens(candidates) {
  const groups = new Map();
  for (const candidate of candidates) {
    const key = JSON.stringify(candidate.segments);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }

  const winners = [];
  const conflicts = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.confidence - a.confidence); // stable: ties keep discovery order
    const [winner, ...rest] = group;
    for (const loser of rest) {
      if (loser.value !== winner.value) conflicts.push({ path: winner.segments.join('.'), reason: 'value', kept: winner, dropped: loser });
    }
    winners.push(winner);
  }

  winners.sort((a, b) => compareSegments(a.segments, b.segments));
  const prefixes = new Set();
  for (const winner of winners) {
    for (let i = 1; i < winner.segments.length; i += 1) prefixes.add(JSON.stringify(winner.segments.slice(0, i)));
  }
  const tree = {};
  for (const winner of winners) {
    const isPrefix = prefixes.has(JSON.stringify(winner.segments));
    const placed = isPrefix ? { ...winner, segments: [...winner.segments, 'DEFAULT'] } : winner;
    const blocker = insertLeaf(tree, placed);
    if (blocker !== null) conflicts.push({ path: winner.segments.join('.'), reason: 'shape', blocker, dropped: winner });
  }
  return { tree, conflicts };
}

function describeSource(candidate) {
  return `\`${candidate.value.replace(/\s+/g, ' ')}\` (${candidate.source}, ${candidate.confidence}, ${candidate.file})`.replace(/\|/g, '\\|');
}

function renderConflicts(conflicts, unreadable) {
  const lines = ['# Token conflicts', '', 'Higher confidence wins. Equal confidence keeps the first source in path order.', ''];
  if (conflicts.length === 0) {
    lines.push('No conflicts.');
  } else {
    lines.push('| token | kept | dropped | reason |', '|---|---|---|---|');
    for (const conflict of conflicts) {
      const kept = conflict.reason === 'value' ? describeSource(conflict.kept) : `\`${conflict.blocker}\` is already a token`;
      lines.push(`| \`${conflict.path}\` | ${kept} | ${describeSource(conflict.dropped)} | ${conflict.reason} |`);
    }
  }
  if (unreadable.length > 0) {
    lines.push('', '## Unreadable sources', '', 'These sources were skipped or could not be read, so no token was taken from them. Read them by hand.', '');
    for (const { file, reason } of unreadable) lines.push(`- \`${file}\`: ${reason}`);
  }
  return `${lines.join('\n')}\n`;
}

function countLeaves(node) {
  if (node.$value !== undefined) return 1;
  return Object.values(node).reduce((sum, child) => sum + countLeaves(child), 0);
}

function collect(project, outRoot) {
  const candidates = [];
  const unreadable = [];
  for (const full of listFiles(project, outRoot, unreadable)) {
    const file = relative(project, full).split(sep).join('/');
    if (statSync(full).size > MAX_FILE_BYTES) {
      unreadable.push({ file, reason: 'larger than 2 MB' });
      continue;
    }
    try {
      const text = stripLeadingUtf8Bom(readFileSync(full, 'utf8'));
      candidates.push(...candidatesFrom(sourceKindOf(basename(full)), text, file));
    } catch (error) {
      unreadable.push({ file, reason: error.message.split('\n')[0] });
    }
  }
  return { candidates, unreadable };
}

// Refuses a path that is a link: writeFileSync would follow it and write outside the output folder.
function refuseLinkAt(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error(`refusing to write ${path}: it is a link`);
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { project: { type: 'string', default: '.' }, out: { type: 'string' } },
  });
  if (!values.out) throw new Error('usage: extract-tokens.mjs --project <dir> --out <dir>');
  const project = resolve(values.project);
  const outRoot = resolve(values.out);
  mkdirSync(outRoot, { recursive: true });
  const { candidates, unreadable } = collect(project, outRoot);
  const { tree, conflicts } = resolveTokens(candidates);

  const tokensPath = join(outRoot, '10_design', 'tokens.json');
  const conflictsPath = join(outRoot, '90_evidence', 'conflicts.md');
  // Both targets are checked before the first write, and nothing under the output folder is created before the checks.
  for (const path of [tokensPath, conflictsPath]) {
    assertWriteInside(outRoot, path);
    refuseLinkAt(path);
  }
  mkdirSync(join(outRoot, '10_design'), { recursive: true });
  mkdirSync(join(outRoot, '90_evidence'), { recursive: true });
  writeFileSync(tokensPath, `${JSON.stringify(tree, null, 2)}\n`);
  writeFileSync(conflictsPath, renderConflicts(conflicts, unreadable));
  console.log(`tokens: ${countLeaves(tree)}, conflicts: ${conflicts.length}, unreadable: ${unreadable.length}`);
}

const isMain = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`extract-tokens: ${error.message}`);
    process.exitCode = 1;
  }
}
