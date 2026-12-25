/**
 * Code skeleton of a large source file for OMC_READ_SKELETON. Imports, signatures and class members stay as they are; a
 * function body longer than five lines is replaced by a marker that gives the original line range and the Read offset and
 * limit that show it. Line numbers in the markers refer to the original file. The skeleton is parsed again, and it is used
 * only when it has as many error nodes as the original.
 *
 * The approach follows headroom's code compression (Apache-2.0): imports and signatures kept, a body cut at five lines, and
 * a syntax check after the cut. The code is written for this project; no code or text was copied.
 */

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, sep } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from './secret-literals.mjs';

const require = createRequire(import.meta.url);

const MAX_BODY_LINES = 5;
// A skeleton is used only when it is at most this share of the file, and only for a file up to MAX_SOURCE_CHARS.
const MAX_SKELETON_SHARE = 0.75;
const MAX_SOURCE_CHARS = 1_000_000;

// ast-grep language name by extension. A file of any other extension is not skeletonized.
const LANG_BY_EXT = {
  '.ts': 'TypeScript',
  '.tsx': 'Tsx',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
};

// Node kinds whose `body` field is elided: JS and TS functions, methods and arrow functions with a block body; Python defs.
const JS_BODY_KINDS = new Set(['function_declaration', 'generator_function_declaration', 'method_definition', 'arrow_function']);
const PY_BODY_KINDS = new Set(['function_definition']);

let sgModule;
function loadSg() {
  if (sgModule === undefined) {
    try {
      sgModule = require('@ast-grep/napi');
    } catch {
      sgModule = null;
    }
  }
  return sgModule;
}

/** The ast-grep language of a file path, or null when the skeleton does not cover the file. */
export function skeletonLanguage(filePath) {
  return LANG_BY_EXT[extname(filePath).toLowerCase()] ?? null;
}

function countErrors(root) {
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.kind() === 'ERROR') count++;
    for (const child of node.children()) stack.push(child);
  }
  return count;
}

// Walks the tree and collects the outermost bodies to elide. A body inside an elided body is not visited.
function collectElisions(node, lang, out) {
  for (const child of node.children()) {
    const kind = child.kind();
    const isPython = lang === 'Python';
    const candidate = isPython ? PY_BODY_KINDS.has(kind) : JS_BODY_KINDS.has(kind);
    const body = candidate ? child.field('body') : null;
    if (body && (isPython || body.kind() === 'statement_block')) {
      const range = body.range();
      const startLine = range.start.line;
      const endLine = range.end.line;
      if (endLine - startLine + 1 > MAX_BODY_LINES) {
        out.push({ startLine, endLine, startCol: range.start.column, endCol: range.end.column });
        continue;
      }
    }
    collectElisions(child, lang, out);
  }
}

function jsMarker(startLine, endLine) {
  const from = startLine + 1;
  const to = endLine + 1;
  const length = to - from + 1;
  return `{ /* … ${length} lines elided (L${from}-L${to}); Read offset=${from} limit=${length} */ }`;
}

/**
 * The skeleton of a source file, or null when there is nothing to elide, the language is not covered, the file is over
 * MAX_SOURCE_CHARS, the ast-grep runtime is missing, the skeleton is more than MAX_SKELETON_SHARE of the file's size, or the
 * skeleton has more error nodes than the original.
 *
 * @param {string} filePath - Path whose extension picks the language.
 * @param {string} source - File content.
 * @param {string} displayName - Path shown in the first line of the skeleton.
 * @returns {string | null}
 */
export function codeSkeleton(filePath, source, displayName) {
  const lang = skeletonLanguage(filePath);
  if (lang === null || source.length > MAX_SOURCE_CHARS) return null;
  const sg = loadSg();
  if (!sg) return null;

  const root = sg.parse(sg.Lang[lang], source).root();
  const elisions = [];
  collectElisions(root, lang, elisions);
  if (elisions.length === 0) return null;

  const lines = source.split('\n');
  const out = [];
  let cursor = 0;
  for (const { startLine, endLine, startCol, endCol } of elisions) {
    // A body that starts on the line where the previous elided body ended is left in full: that line is already emitted.
    if (startLine < cursor) continue;
    out.push(...lines.slice(cursor, startLine));
    if (lang === 'Python') {
      const indent = lines[startLine].slice(0, startCol);
      out.push(`${indent}...  # lines ${startLine + 1}-${endLine + 1}; Read offset=${startLine + 1} limit=${endLine - startLine + 1}`);
      cursor = endLine + 1;
    } else {
      const head = lines[startLine].slice(0, startCol);
      const tail = lines[endLine].slice(endCol);
      out.push(`${head}${jsMarker(startLine, endLine)}${tail}`);
      cursor = endLine + 1;
    }
  }
  out.push(...lines.slice(cursor));

  const header =
    lang === 'Python'
      ? `# skeleton of ${displayName}; line numbers in markers refer to the original`
      : `// skeleton of ${displayName}; line numbers in markers refer to the original`;
  const text = [header, ...out].join('\n');

  if (text.length > source.length * MAX_SKELETON_SHARE) return null;
  if (countErrors(sg.parse(sg.Lang[lang], text).root()) !== countErrors(root)) return null;
  return text;
}

// The real path of the first entry that exists, from the given path upwards. A link counts as an entry.
function existingAncestor(path) {
  for (let probe = path; ; probe = dirname(probe)) {
    try {
      lstatSync(probe);
      return probe;
    } catch (error) {
      if (dirname(probe) === probe) throw error;
    }
  }
}

// The real skeleton folder must lie inside the real state root, so a link in the state tree cannot send the copy elsewhere.
// Checked before the folder is created or a file is written: a folder outside the state root throws, and the caller treats it
// like any other write error.
function assertSkeletonDirInStateRoot(stateRoot, dir) {
  const root = realpathSync(stateRoot);
  const real = realpathSync(existingAncestor(dir));
  if (real !== root && !real.startsWith(root + sep)) throw new Error(`skeleton folder lies outside the state root: ${dir}`);
}

/**
 * Writes the skeleton of a file under the OMC state root and returns its path, or null when there is nothing to skeletonize.
 * The file name is the first twelve hex digits of the skeleton's SHA-256, so the same skeleton keeps the same path.
 *
 * @param {string} absolutePath - File to read.
 * @param {string} stateRoot - OMC state root; the file goes to `<stateRoot>/state/skeleton/`.
 * @param {string} displayName - Path shown in the skeleton header.
 * @returns {string | null}
 */
export function writeReadSkeleton(absolutePath, stateRoot, displayName) {
  const skeleton = codeSkeleton(absolutePath, readFileSync(absolutePath, 'utf-8'), displayName);
  if (skeleton === null) return null;
  // The copy is written to disk, so the stored secret literals (secret-mask.mjs) are masked in it first.
  const text = maskStoredSecretsIn(skeleton, loadSecretLiterals().literals);
  const sha12 = createHash('sha256').update(text).digest('hex').slice(0, 12);
  const dir = join(stateRoot, 'state', 'skeleton');
  assertSkeletonDirInStateRoot(stateRoot, dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${sha12}${extname(absolutePath).toLowerCase()}`);
  atomicWriteFileSync(file, text);
  return file;
}
