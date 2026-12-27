/* global Buffer */
/**
 * Marker reader of the generated-file guard. A file is generated when its name matches a known generator output, or when
 * its leading header comment carries a generator marker. The header is the comment lines before the first code line,
 * read from the first HEADER_BYTES bytes and at most HEADER_LINES lines. Any read error gives undefined, so the guard
 * never refuses a write because a file could not be read.
 */
import { closeSync, openSync, readSync, statSync } from 'fs';
import { extname } from 'path';

const HEADER_BYTES = 1024;
const HEADER_LINES = 40;
const MARKER_MAX_CHARS = 200;

const AUTO_GENERATED_FILENAME_PATTERNS = [
  { pattern: /\.pb\.go$/, label: '*.pb.go' },
  { pattern: /_pb2(?:_grpc)?\.py$/, label: '*_pb2.py' },
  { pattern: /\.pb\.cc$/, label: '*.pb.cc' },
  { pattern: /\.pb\.h$/, label: '*.pb.h' },
  { pattern: /^zz_generated.*\.go$/, label: 'zz_generated*.go' },
  { pattern: /\.g\.dart$/, label: '*.g.dart' },
  { pattern: /\.freezed\.dart$/, label: '*.freezed.dart' },
  { pattern: /\.generated\.[cm]?[jt]sx?$/, label: '*.generated.<js or ts>' },
];

const AUTO_GENERATED_HEADER_MARKERS = [
  /\bDO NOT EDIT\b/,
  /@generated\b/,
  /\bauto-?generated\b/i,
  /\bthis file is (?:auto-?)?generated\b/i,
  /\bdo not (?:edit|modify)\b.*\bby hand\b/i,
];

const C_STYLE = { line: ['//'], block: ['/*', '*/'] };
const HASH_STYLE = { line: ['#'], block: null };
const DASH_STYLE = { line: ['--'], block: null };
const SEMICOLON_STYLE = { line: [';'], block: null };
const MARKUP_STYLE = { line: [], block: ['<!--', '-->'] };

/** The comment syntax of each extension. A file with another extension is checked by name only. */
const COMMENT_STYLES = new Map([
  ...['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.go', '.java', '.kt', '.swift', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.dart', '.scala', '.proto']
    .map((ext) => [ext, C_STYLE]),
  ...['.py', '.rb', '.sh', '.bash', '.zsh', '.pl', '.yaml', '.yml', '.toml', '.r', '.ex', '.exs', '.nim']
    .map((ext) => [ext, HASH_STYLE]),
  ...['.sql', '.lua', '.hs', '.elm'].map((ext) => [ext, DASH_STYLE]),
  ...['.lisp', '.el', '.clj', '.cljs', '.scm'].map((ext) => [ext, SEMICOLON_STYLE]),
  ...['.html', '.htm', '.xml', '.svg'].map((ext) => [ext, MARKUP_STYLE]),
]);

/** The text of the comment lines before the first code line. Blank lines are skipped; a shebang is a hash comment. */
function leadingComments(text, style) {
  const comments = [];
  let closing = null;
  for (const raw of text.split(/\r?\n/, HEADER_LINES)) {
    const line = raw.trim();
    if (closing !== null) {
      const end = line.indexOf(closing);
      comments.push(end === -1 ? line : line.slice(0, end));
      if (end !== -1) closing = null;
      continue;
    }
    if (line === '') continue;
    if (style.block !== null && line.startsWith(style.block[0])) {
      const rest = line.slice(style.block[0].length);
      const end = rest.indexOf(style.block[1]);
      comments.push(end === -1 ? rest : rest.slice(0, end));
      if (end === -1) closing = style.block[1];
      continue;
    }
    const prefix = style.line.find((candidate) => line.startsWith(candidate));
    if (prefix === undefined) break;
    comments.push(line.slice(prefix.length));
  }
  return comments;
}

function headerMarker(text, style) {
  for (const comment of leadingComments(text, style)) {
    const body = comment.trim().replace(/^\*\s*/, '');
    if (AUTO_GENERATED_HEADER_MARKERS.some((marker) => marker.test(body))) {
      return `header says "${body.slice(0, MARKER_MAX_CHARS)}"`;
    }
  }
  return undefined;
}

function readHead(absPath) {
  const fd = openSync(absPath, 'r');
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const count = readSync(fd, buffer, 0, HEADER_BYTES, 0);
    return buffer.toString('utf8', 0, count);
  } finally {
    closeSync(fd);
  }
}

/**
 * The reason a file counts as generated, or undefined. The name is checked first and needs no read; then the leading
 * header comment. A missing file, a file that cannot be read, or any other error gives undefined (fail-open). A path that is
 * not a regular file (a directory, a FIFO, a device) is not opened, so a read cannot block.
 */
export function generatedFileMarker(absPath) {
  const name = absPath.split(/[\\/]/).pop(); // a Windows path is split on its backslashes on every platform
  const byName = AUTO_GENERATED_FILENAME_PATTERNS.find(({ pattern }) => pattern.test(name));
  if (byName) return `file name matches ${byName.label}`;
  const style = COMMENT_STYLES.get(extname(name).toLowerCase());
  if (style === undefined) return undefined;
  try {
    if (!statSync(absPath).isFile()) return undefined;
    return headerMarker(readHead(absPath), style);
  } catch {
    return undefined;
  }
}
