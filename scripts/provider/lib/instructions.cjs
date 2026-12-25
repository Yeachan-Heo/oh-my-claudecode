'use strict';
// Project instructions of a provider worker: the files the host would load with the project source
// on (one CLAUDE.md, CLAUDE.local.md and AGENTS.md per directory of the chain from the working
// directory up to the file-system root, plus the nested .claude/CLAUDE.md and .claude/AGENTS.md of
// each directory), the files those files import with the @path syntax (never a token inside a
// Markdown code range: the host does not evaluate an import there), and the filters that decide
// what may be carried into the system-prompt append of the session.
//
// `--setting-sources user` (settings.cjs) sets the instruction files of the project aside together
// with the project settings: with the flag the host loads none of them. The worker reads the files
// itself (projectInstructions) and the caller hands the text to the session in the append of the
// system prompt. What is read is exactly what the host would read with the project source on, plus
// filters judged on the resolved path of every file before it is opened at all: the resolved target
// must be a text document, must not look like a secret file, must not lie inside a secrets
// directory, and an import target must lie inside the task working directory or the config
// directory (the containment judged the way the platform names its paths, both separators and no
// letter-case boundary on Windows; a chain file whose directory lies above the task working
// directory is bounded by the directory it sits in instead: its resolved target must lie inside that
// directory (it is the machine rules chain). When a Read deny or ask rule is configured in any settings source, no import is read at all, and a
// chain file is carried only when it is reached without a link and no Read rule can cover it by a
// conservative segment test (readRuleCovers): the pre-read does not reproduce the rule matching of
// the host, so it refuses whatever it cannot prove. Every refusal is one line into `warnings` with
// the path itself, why it refused and what to do instead, and no file content; the start never fails on an instruction file. Whatever
// cannot be judged refuses (fail closed): an exception, a path that cannot be resolved, opened or
// read, a Markdown structure that cannot be read; each refuses the one file or import it concerns
// with one line and never lets it through.

const { constants: fsConstants, existsSync, fstatSync, openSync, readSync, closeSync, readlinkSync, realpathSync, statSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, isAbsolute, join, resolve, win32: win32Path } = require('node:path');
const { pathWithin, physicalPath } = require('./pathform.cjs');

// The two canonical names per directory first, then AGENTS.md, then the nested .claude files the
// host context discovery reads as well (.claude/CLAUDE.md is where the documented local setup of
// docs/REFERENCE.md writes the project instructions); the order of the names in one directory is a
// decision written down here, not a host measurement.
const INSTRUCTION_NAMES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/CLAUDE.md', '.claude/AGENTS.md'];

// Allowlist of a text document: a resolved path must end with one of these extensions to be carried
// at all (a chain file, an import target or a link target alike). A file with a different extension
// or none is refused with one line.
const DOCUMENT_EXTENSIONS = ['.md', '.markdown', '.txt'];

// Names that look like secrets, judged on the base name of the resolved path. The extension
// allowlist already refuses most of them (an .env or an ssh key has no .md extension); this set
// additionally refuses secret names behind an allowed extension (an .env.md, secrets.md,
// server.key.txt) and names that carry a secret token as a marked word (my-credentials.md,
// sa_key.txt, kubeconfig.txt, passwd.md, apikey.md, privatekey.md, secretkey.md, .envrc.md,
// cert.pem.md). A token must open at the start of the base name or after a character that is no
// letter or digit, and must close at the end of the base name or before such a character, so
// ordinary documents (AGENTS.md, README.md, a rules file of the config directory) still pass. The
// ssh-key token covers the key names only (id_rsa, id_dsa, id_ecdsa, id_ed25519), so ordinary
// documents whose name merely carries an id (task-id-7.md, device-id.md, session-id.md) pass too.
const SECRET_NAME_RE = /(?:^|\/)(?:[^/]*[^/a-z0-9])?(env|credentials?|netrc|npmrc|htpasswd|tokens?|passwords?|secrets?|keys?|id_rsa|id_dsa|id_ecdsa|id_ed25519|kubeconfig|service[-_]?account|passwd|apikey|privatekey|secretkey|envrc|pem)(?:[^/a-z0-9][^/]*)?$/i;

// No instruction file is carried from a path with a vault-named segment: a segment that lowercased,
// without its leading dots, carries the word "safe" as a marked word (no letter directly before it
// and no letter directly after it), so a vault directory named "Safe", "safe" or ".safe" alike, and
// the look-alike segments safe.bak, old-safe and .safe2 are all refused, while an ordinary word that
// merely contains safe (safeguard) still passes.
const vaultNamedSegment = (segment) => {
  const s = String(segment).toLowerCase().replace(/^\.+/, '');
  return /(?:^|[^a-z])safe(?![a-z])/.test(s);
};

// The @path import depth the host documents
// ("a maximum depth of four hops": the chain file is hop 0, so the imports up to the fourth hop
// are carried and the fifth is summarized in one line)
const IMPORT_DEPTH = 4;

// A file bigger than this is not read at all and not carried (one line into `warnings`).
const FILE_LIMIT = 1024 * 1024;

// On the fallback road (the caller passed their own --append-system-prompt-file, so the append goes
// as one --append-system-prompt argument) the sections together stop at TOTAL_LIMIT_ARG BYTES OF
// UTF-8 (not characters: outside ASCII a character is up to 4 bytes, and the bound that matters is
// the byte limit of one execve argument, 131072 on Linux). The cap is that byte limit less a
// 16 KiB reserve for the other appends of the starter; the worker rule and the caller text are
// subtracted by their real byte size on top (ARG_BYTE_LIMIT below), the reserve is the headroom.
const TOTAL_LIMIT_ARG = 131072 - 16 * 1024;

// The longest one execve argument the fallback road can carry, in bytes of UTF-8: the kernel bound
// of one argument string is 131072 bytes including its terminating NUL (MAX_ARG_STRLEN on Linux),
// so the text itself holds 131071. The starter counts everything that goes into the one argument
// against it (the caller text, the instruction sections with the separators between them, the
// worker rule) and refuses the start with a readable line when the sum is over, instead of
// letting spawn fail with E2BIG.
const ARG_BYTE_LIMIT = 131072 - 1;

// The total budget of the file road (the append file carries no execve bound). The number of
// instruction files is unbounded (imports), the file sits in the state directory and the host reads
// it whole once, so this road stops at a total too: 8 MiB, 8x the per-file limit, hundreds of
// ordinary files (real layouts are tens of KB), still small for one host read.
const TOTAL_LIMIT_FILE = 8 * 1024 * 1024;

// An import token: @ then the path, after white space, at the start of a line or after an opening
// parenthesis; never in the middle of a word, so an e-mail address is no import. The scan runs on
// the text the host reads (scannedText below): the host does not evaluate an import inside a code
// block, a code span, raw html or a link definition, so an example there must not queue a file.
const IMPORT_RE = /(?:^|(?<=[\s(]))@(\S+)/g;

// The task directory of a real working directory path: the part before the LAST team marker, or the
// directory itself when no marker is present (a plain task directory of a team without worktrees,
// or a worktree layout whose state is outside the repository). The marker is /.omc/team/, and on
// Windows also its backslash spelling, because the real path there carries backslash separators.
const taskDirectory = (realCwd, platform = process.platform) => {
  const posix = realCwd.lastIndexOf('/.omc/team/');
  const marker = platform === 'win32' ? Math.max(posix, realCwd.lastIndexOf('\\.omc\\team\\')) : posix;
  return marker > 0 ? realCwd.slice(0, marker) : realCwd;
};
// The directory and its ancestors, the directory first, the way the host lists them: it climbs from
// its physical working directory (the real path of the process directory) while the directory is
// not the file system root, so the root itself is not part of the chain. A directory is taken as
// given (resolved lexically); a caller that works from a link path passes the physical path (see
// physicalPath).
function chainDirectories(dir) {
  const chain = [];
  for (let d = resolve(dir); dirname(d) !== d; d = dirname(d)) chain.push(d);
  return chain;
}

// Text of one instruction file, or null when there is nothing to carry: a missing file (silently,
// the host skips it too), a directory or unreadable (one line into `warnings`), an empty file
// (silently), a file bigger than FILE_LIMIT (one line, not read, not carried: a file of instructions
// is carried whole or not at all), or a file whose text carries a NUL byte (one line; the byte would
// refuse the session start). The file is opened once: the type and the size come from the descriptor
// (fstat on the descriptor, not a second call by the name), and the open() itself uses O_NONBLOCK so
// a FIFO swap in a race window cannot hang the start (an endless open() on a FIFO was measured).
// The link target is not judged here: the filters of projectInstructions judge the resolved path
// before the file is opened at all, and `validated` (the device and inode of that path at the
// validation) judges the descriptor itself. The identity alone is not enough: between the
// validation and the open() the entry `file` itself can have been swapped (a plain file replaced by
// a link to another target, a path segment retargeted), so the stat and the open above follow the
// new target while the filters judged only the old path string. The descriptor therefore also
// confirms its own location: on Linux the kernel names it under /proc/self/fd (a deleted file with
// its suffix), elsewhere the resolved path is judged again through realpath after the open. A
// mismatch refuses with one line instead of carrying the replacement.
function readInstructionFile(file, warnings, validated) {
  let fd = null;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_CLOEXEC);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null; // a missing file: silently, like the host
    warnings.push(`instruction file ${file} cannot be read (${(e && e.code) || 'error'}); skipped; make it readable for the worker user or remove it`);
    return null;
  }
  try {
    const st = fstatSync(fd);
    // The descriptor is judged before anything is read: the file it was opened on must still be the
    // file the filters validated, against the identity recorded at the validation and against the
    // validated path itself, so a retarget after the validation refuses here instead of carrying
    // the replacement.
    if (validated && (st.dev !== validated.dev || st.ino !== validated.ino)) { warnings.push(`instruction file ${file} no longer resolves to the file the filters judged (it changed while the worker started); skipped; keep the instruction files unchanged while a worker starts and start it again`); return null; }
    if (validated) {
      let location = null;
      try { location = process.platform === 'linux' ? readlinkSync(`/proc/self/fd/${fd}`).replace(/ \(deleted\)$/, '') : realpathSync(file); } catch { location = null; }
      if (location !== file) { warnings.push(`instruction file ${file} no longer resolves to the file the filters judged (it changed while the worker started); skipped; keep the instruction files unchanged while a worker starts and start it again`); return null; }
    }
    if (!st.isFile()) { warnings.push(`instruction file ${file} is not a regular file; skipped; point the name at a plain text file, not a directory, pipe or device`); return null; }
    if (!st.size) return null; // empty: silently, like the host
    if (st.size > FILE_LIMIT) { warnings.push(`instruction file ${file} is ${st.size} bytes, larger than ${FILE_LIMIT}; not carried; shorten the file below the limit`); return null; }
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, null);
    const text = buf.toString('utf8', 0, n);
    if (text.includes('\0')) { warnings.push(`instruction file ${file} contains a NUL byte; skipped; it is not a text file, remove the NUL byte`); return null; }
    return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  } finally { try { closeSync(fd); } catch { /* already closed */ } }
}

// The resolved-path filters. isDocument: the extension allowlist. hasSecretName: a file whose
// resolved base name looks like a secret (SECRET_NAME_RE). inVaultDirectory: a resolved path with a
// vault-named segment, the segments split at the separators the platform writes (the slash, and the
// backslash on Windows). withinArea: the resolved path lies inside one of the allowed roots
// (pathWithin of pathform.cjs), the roots themselves resolved through their links (a worker directory or a
// HOME given through a symlink must not refuse its own imports). The judgements take the platform
// the paths are spelled in, default the platform of this process: native Windows workers are a
// supported layout (experimental, the docs say so), and realpath and resolve return backslash
// paths there, so a judgement spelled for the slash alone would refuse every import.
const isDocument = (path) => DOCUMENT_EXTENSIONS.some((r) => path.toLowerCase().endsWith(r));
const hasSecretName = (path) => SECRET_NAME_RE.test(path);
const inVaultDirectory = (path, platform = process.platform) => path.split(platform === 'win32' ? /[\\/]/ : '/').some(vaultNamedSegment);
// The containment itself (pathWithin) lives in pathform.cjs with the other path comparisons.
const withinArea = (path, area, platform = process.platform) => Array.isArray(area) && area.some((root) => {
  let k;
  try { k = realpathSync(root); } catch { k = (platform === 'win32' ? win32Path.resolve : resolve)(root); }
  return pathWithin(path, k, platform);
});

// The Markdown block reading of the host, ported rule for rule: the host reads an instruction file
// with the block lexer of its bundled marked (gfm off) and scans for imports the text of the text
// tokens only; the tokens of fenced and indented code, of raw html and of link definitions carry no
// scanned text, and a block quote or a list item is read again as a document of its own. The
// grammar below is the block grammar of that lexer and the functions after it are its tokenizer
// methods for the same blocks (space, code, fences, heading, hr, block quote, list, html, def,
// setext heading, paragraph, text), kept in the same order and with the same state (a lexer reads
// the lines of a list item as text lines and the lines of a block quote and of the top level as
// paragraphs, and a finished list leaves the paragraph mode on). Carrying the lexer rather than a
// model of Markdown is what keeps the nesting of quotes, items, fences and code, the lazy lines
// and the tabs the way the host reads them, shape for shape.
const MD_TAGS = 'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul';
const MD_BULLET = '(?:[*+-]|\\d{1,9}[.)])';
const MD_HR = ' {0,3}((?:-[\\t ]*){3,}|(?:_[ \\t]*){3,}|(?:\\*[ \\t]*){3,})(?:\\n+|$)';
const MD_PARAGRAPH = '([^\\n]+(?:\\n(?!' + [
  MD_HR,
  ' {0,3}#{1,6}(?:\\s|$)',
  ' {0,3}>',
  ' {0,3}(?:`{3,}(?=[^`\\n]*\\n)|~{3,})[^\\n]*\\n',
  ' {0,3}(?:[*+-]|1[.)]) ',
  `</?(?:${MD_TAGS})(?: +|\\n|/?>)|<(?:script|pre|style|textarea|!--)`,
  ' +\\n',
].join('|') + ')[^\\n]+)*)';
const MD_INTERRUPT = [
  `${MD_BULLET} `,
  '(?: {4}| {0,3}\\t)',
  ' {0,3}(?:`{3,}|~{3,})',
  ' {0,3}>',
  ' {0,3}#{1,6}',
  ' {0,3}<[^\\n>]+>\\n',
].join('|');
const MD = {
  newline: /^(?:[ \t]*(?:\n|$))+/,
  code: /^((?: {4}| {0,3}\t)[^\n]+(?:\n(?:[ \t]*(?:\n|$))*)?)+/,
  fences: /^ {0,3}(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})([^\n]*)(?:\n|$)(?:|([\s\S]*?)(?:\n|$))(?: {0,3}\1[~`]* *(?=\n|$)|$)/,
  heading: /^ {0,3}(#{1,6})(?=\s|$)(.*)(?:\n+|$)/,
  hr: new RegExp(`^${MD_HR}`),
  blockquote: new RegExp(`^( {0,3}> ?(${MD_PARAGRAPH}|[^\\n]*)(?:\\n|$))+`),
  list: new RegExp(`^( {0,3}${MD_BULLET})([ \\t][^\\n]+?)?(?:\\n|$)`),
  html: new RegExp('^ {0,3}(?:'
    + '<(script|pre|style|textarea)[\\s>][\\s\\S]*?(?:</\\1>[^\\n]*\\n+|$)'
    + '|<!--(?:-?>|[\\s\\S]*?(?:-->|$))[^\\n]*(\\n+|$)'
    + '|<\\?[\\s\\S]*?(?:\\?>\\n*|$)'
    + '|<![A-Z][\\s\\S]*?(?:>\\n*|$)'
    + '|<!\\[CDATA\\[[\\s\\S]*?(?:\\]\\]>\\n*|$)'
    + `|</?(${MD_TAGS})(?: +|\\n|/?>)[\\s\\S]*?(?:(?:\\n[ \\t]*)+\\n|$)`
    + '|<(?!script|pre|style|textarea)([a-z][\\w-]*)(?: +[a-zA-Z:_][\\w.:-]*(?: *= *"[^"\\n]*"| *= *\'[^\'\\n]*\'| *= *[^\\s"\'=<>`]+)?)*? */?>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n[ \\t]*)+\\n|$)'
    + '|</(?!script|pre|style|textarea)[a-z][\\w-]*\\s*>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n[ \\t]*)+\\n|$)'
    + ')', 'i'),
  def: /^ {0,3}\[((?!\s*\])(?:\\[\s\S]|[^[\]\\])+)\]: *(?:\n[ \t]*)?([^<\s][^\s]*|<.*?>)(?:(?: +(?:\n[ \t]*)?| *\n[ \t]*)("(?:\\"?|[^"\\])*"|'[^'\n]*(?:\n[^'\n]+)*\n?'|\([^()]*\)))? *(?:\n+|$)/,
  lheading: new RegExp(`^(?!${MD_INTERRUPT})((?:.|\\n(?!\\s*?\\n|${MD_INTERRUPT}))+?)\\n {0,3}(=+|-+) *(?:\\n+|$)`),
  paragraph: new RegExp(`^${MD_PARAGRAPH}`),
  text: /^[^\n]+/,
};
// The two bounds of the block reading, shared by every way down into a container (a block quote or a
// list item read as a document of its own, and the second reading of a block quote or a list that a
// lazy line extends): the deepest nesting that is read, and the work, counted in characters handed
// to a reading and drawn from one budget of the whole file (a multiple of its size plus a floor).
// Content past either bound is left unread (nothing in it is imported, the same safe side as a file
// that cannot be read at all) and the reading says so in `state.unread`, which the caller turns into
// a warning; a file of nothing but markers or of alternating nested and lazy lines can neither
// exhaust the stack nor take unbounded time.
const MD_DEPTH_LIMIT = 100;
const MD_WORK_FACTOR = 16;
const MD_WORK_FLOOR = 1 << 20;
const mdCharge = (state, size) => {
  state.work -= size;
  if (state.work >= 0) return true;
  state.unread = true;
  return false;
};
// A second reading of a block quote or a list over `src` (the lines of a lazy continuation joined to
// the container read so far); one level deeper, drawn from the same budget; undefined past a bound.
const mdAgain = (state, src, read) => {
  if (state.depth >= MD_DEPTH_LIMIT) { state.unread = true; return undefined; }
  if (!mdCharge(state, src.length)) return undefined;
  state.depth += 1;
  try {
    return read(src, state);
  } finally { state.depth -= 1; }
};
const mdRtrim = (text, ch) => {
  let end = text.length;
  while (end > 0 && text[end - 1] === ch) end -= 1;
  return text.slice(0, end);
};
const mdFirstLine = (text) => {
  const end = text.indexOf('\n');
  return end < 0 ? text : text.slice(0, end);
};
// The first line break after which the lines of a paragraph stop extending a setext heading: one
// followed by a blank line or by a block that interrupts it.
const MD_SETEXT_STOP = new RegExp(`\\n(?=\\s*?\\n|${MD_INTERRUPT})`);
const MD_SETEXT_BAR = new RegExp(`^(?:${MD_INTERRUPT})`);
// Block quote: the lines of the quote up to a line without the marker, read as a document of their
// own with the markers peeled; the lines after it continue an open paragraph, a nested quote or a
// nested list, and end the quote behind a code block. The second reading of a nested quote or list
// goes through mdAgain, so it shares the depth and the work bound of every other way down.
function mdBlockquote(src, state) {
  const cap = MD.blockquote.exec(src);
  if (!cap) return undefined;
  let lines = mdRtrim(cap[0], '\n').split('\n');
  let pos = 0; // the lines before it are read
  let raw = '';
  let text = '';
  const tokens = [];
  while (pos < lines.length) {
    let inQuote = false;
    const current = [];
    let i;
    for (i = pos; i < lines.length; i += 1) {
      if (/^ {0,3}>/.test(lines[i])) { current.push(lines[i]); inQuote = true; } else if (!inQuote) current.push(lines[i]);
      else break;
    }
    pos = i;
    const currentRaw = current.join('\n');
    const currentText = currentRaw
      .replace(/\n {0,3}((?:=+|-+) *)(?=\n|$)/g, '\n    $1') // a setext continuation must not underline
      .replace(/^ {0,3}>[ \t]?/gm, '');
    raw = raw ? `${raw}\n${currentRaw}` : currentRaw;
    text = text ? `${text}\n${currentText}` : currentText;
    const top = state.top;
    state.top = true;
    mdBlocks(currentText, tokens, state, true);
    state.top = top;
    if (pos >= lines.length) break;
    const last = tokens.at(-1);
    if (last && last.type === 'code') break;
    if (last && last.type === 'blockquote') {
      const next = mdAgain(state, `${last.raw}\n${lines.slice(pos).join('\n')}`, mdBlockquote);
      if (!next) { raw += `\n${lines.slice(pos).join('\n')}`; break; } // past a bound: the rest is taken into the quote unread
      tokens[tokens.length - 1] = next;
      raw = raw.substring(0, raw.length - last.raw.length) + next.raw;
      text = text.substring(0, text.length - last.text.length) + next.text;
      break;
    } else if (last && last.type === 'list') {
      const newText = `${last.raw}\n${lines.slice(pos).join('\n')}`;
      const next = mdAgain(state, newText, mdList);
      if (!next) { raw += `\n${lines.slice(pos).join('\n')}`; break; }
      tokens[tokens.length - 1] = next;
      raw = raw.substring(0, raw.length - last.raw.length) + next.raw;
      text = text.substring(0, text.length - last.raw.length) + next.raw;
      lines = newText.substring(next.raw.length).split('\n');
      pos = 0;
    }
  }
  return { type: 'blockquote', raw, tokens, text };
}
// List: the items of one bullet, each item the lines that are indented to its content, plus the
// lazy lines of its paragraph, up to the line that starts a fence, a heading, html, a bullet or a
// thematic break below the content column; the item is read as a document of its own.
function mdList(src, state) {
  let cap = MD.list.exec(src);
  if (!cap) return undefined;
  let bull = cap[1].trim();
  const ordered = bull.length > 1;
  const list = { type: 'list', raw: '', items: [] };
  bull = ordered ? `\\d{1,9}\\${bull.slice(-1)}` : `\\${bull}`;
  const itemRegex = new RegExp(`^( {0,3}${bull})((?:[\t ][^\\n]*)?(?:\\n|$))`);
  while (src) {
    let endEarly = false;
    let raw = '';
    let contents = '';
    cap = itemRegex.exec(src);
    if (!cap) break;
    if (MD.hr.test(src)) break;
    raw = cap[0];
    src = src.substring(raw.length);
    let line = mdFirstLine(cap[2]).replace(/^\t+/, (tabs) => ' '.repeat(3 * tabs.length));
    let nextLine = mdFirstLine(src);
    let blank = !line.trim();
    let indent = 0;
    if (blank) indent = cap[1].length + 1;
    else {
      indent = cap[2].search(/[^ ]/);
      indent = indent > 4 ? 1 : indent;
      contents = line.slice(indent);
      indent += cap[1].length;
    }
    if (blank && /^[ \t]*$/.test(nextLine)) {
      raw += `${nextLine}\n`;
      src = src.substring(nextLine.length + 1);
      endEarly = true;
    }
    if (!endEarly) {
      const bound = Math.min(3, indent - 1);
      const nextBullet = new RegExp(`^ {0,${bound}}(?:[*+-]|\\d{1,9}[.)])((?:[ \t][^\\n]*)?(?:\\n|$))`);
      const hr = new RegExp(`^ {0,${bound}}((?:- *){3,}|(?:_ *){3,}|(?:\\* *){3,})(?:\\n+|$)`);
      const fencesBegin = new RegExp(`^ {0,${bound}}(?:\`\`\`|~~~)`);
      const headingBegin = new RegExp(`^ {0,${bound}}#`);
      const htmlBegin = new RegExp(`^ {0,${bound}}<(?:[a-z].*>|!--)`, 'i');
      while (src) {
        const rawLine = mdFirstLine(src);
        nextLine = rawLine;
        const noTabs = nextLine.replace(/\t/g, '    ');
        if (fencesBegin.test(nextLine) || headingBegin.test(nextLine) || htmlBegin.test(nextLine) || nextBullet.test(nextLine) || hr.test(nextLine)) break;
        if (noTabs.search(/[^ ]/) >= indent || !nextLine.trim()) {
          contents += `\n${noTabs.slice(indent)}`;
        } else {
          if (blank) break;
          if (line.replace(/\t/g, '    ').search(/[^ ]/) >= 4) break;
          if (fencesBegin.test(line) || headingBegin.test(line) || hr.test(line)) break;
          contents += `\n${nextLine}`;
        }
        if (!blank && !nextLine.trim()) blank = true;
        raw += `${rawLine}\n`;
        src = src.substring(rawLine.length + 1);
        line = noTabs.slice(indent);
      }
    }
    list.items.push({ raw, text: contents, tokens: [] });
    list.raw += raw;
  }
  const lastItem = list.items.at(-1);
  if (!lastItem) return undefined;
  lastItem.raw = lastItem.raw.trimEnd();
  lastItem.text = lastItem.text.trimEnd();
  list.raw = list.raw.trimEnd();
  for (const item of list.items) {
    state.top = false;
    item.tokens = mdBlocks(item.text, [], state);
  }
  return list;
}
// The block tokens of `src` appended to `tokens`: { type } plus `text` for the tokens whose text the
// host scans (paragraph, text, heading) and, for the containers (block quote and list), the `raw`
// source that the lexer measures to cut the next block and the `tokens` or `items` inside.
function mdBlocks(src, tokens, state, clipped = false) {
  if (state.depth >= MD_DEPTH_LIMIT) { state.unread = true; state.top = true; return tokens; }
  if (!mdCharge(state, src.length)) { state.top = true; return tokens; }
  state.depth += 1;
  try {
    return mdBlockTokens(src, tokens, state, clipped);
  } finally { state.depth -= 1; }
}
function mdBlockTokens(src, tokens, state, clipped) {
  let cap;
  const total = src.length;
  // A setext heading that fails to match at a line fails at every later line of the same unbroken
  // run of lines too (it would find the same underline), so those attempts are skipped: the lines
  // of a long list item are read one at a time and each attempt would scan the whole run again.
  // The one exception is a line separator the dot of the heading rule does not match (U+2028 and
  // U+2029, which the host does not treat as line ends): a heading cannot reach across it, so a
  // line behind the line that holds it may match again and the skip ends with that line. The
  // offset up to which the attempts are skipped, and the offset where the run ends.
  let setextSkipTo = -1;
  let setextRunEnd = -1;
  while (src) {
    if ((cap = MD.newline.exec(src)) && cap[0].length > 0) {
      src = src.substring(cap[0].length);
      const last = tokens.at(-1);
      if (cap[0].length === 1 && last !== undefined) {
        if (last.type === 'blockquote' || last.type === 'list') last.raw += '\n';
      } else tokens.push({ type: 'space' });
      continue;
    }
    if ((cap = MD.code.exec(src))) {
      src = src.substring(cap[0].length);
      const last = tokens.at(-1);
      if (last && (last.type === 'paragraph' || last.type === 'text')) { // indented code cannot interrupt a paragraph
        last.text += `\n${mdRtrim(cap[0].replace(/^(?: {1,4}| {0,3}\t)/gm, ''), '\n')}`;
      } else tokens.push({ type: 'code' });
      continue;
    }
    if ((cap = MD.fences.exec(src))) {
      src = src.substring(cap[0].length);
      tokens.push({ type: 'code' });
      continue;
    }
    if ((cap = MD.heading.exec(src))) {
      src = src.substring(cap[0].length);
      let text = cap[2].trim();
      if (/#$/.test(text)) {
        const trimmed = mdRtrim(text, '#');
        if (!trimmed || / $/.test(trimmed)) text = trimmed.trim();
      }
      tokens.push({ type: 'heading', text });
      continue;
    }
    if ((cap = MD.hr.exec(src))) {
      src = src.substring(cap[0].length);
      tokens.push({ type: 'hr' });
      continue;
    }
    let token = mdBlockquote(src, state);
    if (token) { src = src.substring(token.raw.length); tokens.push(token); continue; }
    token = mdList(src, state);
    if (token) { src = src.substring(token.raw.length); tokens.push(token); continue; }
    if ((cap = MD.html.exec(src))) {
      src = src.substring(cap[0].length);
      tokens.push({ type: 'html' });
      continue;
    }
    if ((cap = MD.def.exec(src))) {
      src = src.substring(cap[0].length);
      const last = tokens.at(-1);
      if (last && (last.type === 'paragraph' || last.type === 'text')) {
        last.text += `\n${cap[0]}`;
      } else if (!state.links.has(cap[1].toLowerCase().replace(/\s+/g, ' '))) {
        state.links.add(cap[1].toLowerCase().replace(/\s+/g, ' '));
        tokens.push({ type: 'def' });
      }
      continue;
    }
    const at = total - src.length;
    if (at > setextSkipTo) {
      cap = MD.lheading.exec(src);
      if (cap) {
        src = src.substring(cap[0].length);
        tokens.push({ type: 'heading', text: cap[1] });
        continue;
      }
      if (!MD_SETEXT_BAR.test(src)) { // a line that starts a block of its own fails for that reason alone
        if (at > setextRunEnd) {
          const stop = src.search(MD_SETEXT_STOP);
          setextRunEnd = stop < 0 ? Infinity : at + stop;
        }
        setextSkipTo = setextRunEnd;
        const separator = src.slice(0, Math.min(setextRunEnd - at, src.length)).search(/[\u2028\u2029]/);
        if (separator >= 0) {
          const lineEnd = src.indexOf('\n', separator);
          if (lineEnd >= 0 && at + lineEnd < setextSkipTo) setextSkipTo = at + lineEnd;
        }
      }
    }
    if (state.top && (cap = MD.paragraph.exec(src))) {
      const text = cap[1].endsWith('\n') ? cap[1].slice(0, -1) : cap[1];
      const last = tokens.at(-1);
      if (clipped && last && last.type === 'paragraph') {
        last.text += `\n${text}`;
      } else tokens.push({ type: 'paragraph', text });
      clipped = false;
      src = src.substring(cap[0].length);
      continue;
    }
    cap = MD.text.exec(src);
    src = src.substring(cap[0].length);
    const last = tokens.at(-1);
    if (last && last.type === 'text') {
      last.text += `\n${cap[0]}`;
    } else tokens.push({ type: 'text', text: cap[0] });
  }
  state.top = true;
  return tokens;
}
// The text the host scans for imports. A text token of a list item is scanned as it stands (the host
// scans the text of a text token, spans included). The inline Markdown of a paragraph or a heading is
// not read (the inline lexer is not ported): such a text is scanned only when it holds nothing that
// starts an inline construct of the host lexer, because then the host lexer reads it as plain text
// (consecutive plain pieces are one text token) and scanning the text as it stands is exactly what
// the host does. What starts a construct: an angle bracket (html, autolink), a bracket (link, image,
// reference), a backtick (code span), an asterisk or an underscore that is not between two letters or
// digits (emphasis), a backslash before a punctuation character or a line end (escape, break). A text
// with one of them hides all its tokens (an omission, never an import the host would not take), and
// the reading says so when such a text holds a token the host may import.
const INLINE_MARKUP = /[<[`*]|\\[\n!-/:-@[-`{-~]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/u;
const INLINE_CANDIDATE = /(?:^|[\s(*_[])@\S/;
function scannedTexts(tokens, out, state) {
  for (const token of tokens) {
    if (token.type === 'text') out.push(token.text);
    else if (token.type === 'paragraph' || token.type === 'heading') {
      if (!INLINE_MARKUP.test(token.text)) out.push(token.text);
      else if (INLINE_CANDIDATE.test(token.text)) state.inlineSkipped = true;
    } else if (token.type === 'blockquote') scannedTexts(token.tokens, out, state);
    else if (token.type === 'list') for (const item of token.items) scannedTexts(item.tokens, out, state);
  }
  return out;
}
// The text the import scan runs on: the text tokens of the document the way the host lexer reads
// it, one per line group, joined with LF. A line ends at CRLF, CR or LF (the host normalizes them
// the same way).
function scannedText(text, notes) {
  const source = text.replace(/\r\n|\r/g, '\n');
  const state = { top: true, depth: 0, links: new Set(), work: MD_WORK_FACTOR * source.length + MD_WORK_FLOOR, unread: false, inlineSkipped: false };
  const tokens = mdBlocks(source, [], state);
  const texts = scannedTexts(tokens, [], state);
  if (state.unread && notes) notes.push('a part of it lies beyond the nesting or work limit of the Markdown reading and was not read for imports; split the file or flatten the nesting so the imports are read');
  if (state.inlineSkipped && notes) notes.push('an @ token in a paragraph or heading with inline markup (a backtick, asterisk, underscore, bracket, angle bracket or backslash) was not followed; put the import in a paragraph or heading without such characters, or in a list item');
  return texts.join('\n');
}
// The @path imports of one file's text, resolved against the directory of the file (its real path);
// ~ expands to the home directory (the home of the worker) and absolute paths stay as written. The
// trailing punctuation of the prose around the token is cut in a linear pass from the end (an
// anchored regexp backtracked quadratically on a long punctuation run). Absoluteness is judged the
// way the platform judges it (a drive letter or a leading separator on Windows, a leading slash
// elsewhere, default the platform of this process), so a Windows token is not joined under the
// directory of its file; the joins use the same platform's spellings.
function instructionImports(text, fileDir, home, platform = process.platform, notes = null) {
  const windows = platform === 'win32';
  const absolute = windows ? win32Path.isAbsolute : isAbsolute;
  const joinPaths = windows ? win32Path.join : join;
  let scanned = '';
  try {
    scanned = scannedText(text, notes);
  } catch {
    // The reading failed (a resource limit of the engine): no import is taken from the file, and the
    // caller hears of it; an instruction file never refuses the start.
    if (notes) notes.push('its Markdown structure could not be read, so no import was taken from it; simplify the nesting of the file or inline the imported text');
  }
  const found = new Set(); // the host keeps one entry per path too: a repeated import is one candidate
  for (const m of scanned.matchAll(IMPORT_RE)) {
    const token = m[1];
    let end = token.length;
    while (end > 0 && ')[].,;:!?\'"?'.includes(token[end - 1])) end -= 1;
    if (!end) continue;
    const cut = token.slice(0, end);
    const target = cut.startsWith('~') ? joinPaths(home || homedir(), cut.slice(1)) : cut;
    found.add(absolute(target) ? target : joinPaths(fileDir, target));
  }
  return [...found];
}

// Whether a Read deny or ask rule may cover a file: the conservative segment test the pre-read
// uses instead of the rule matching of the host. The check assumes the host may expand braces,
// groups, alternatives, negation, quotes and line breaks, so any rule with such a character covers every file.
// A gitignore pattern matches a file only when its last component matches the name of the file or
// the name of a directory above it, and a directory match takes in all its content. So, whatever
// the anchor of the pattern:
// 1. a whole-tool rule (Read, Read(), Read(*), Read(**)), a rule that is no text, and a rule with
//    any of { } ( ) [ ] | ! @ + " ' ` \ or a control character (U+0000 to U+001F, U+007F, a line
//    break included) anywhere cover everything;
// 2. so does a last component (what follows the last slash, after the trailing slashes and any
//    trailing /** or /* are cut) that is ., .. or begins with ~, or whose literal prefix is empty (it
//    begins with * or ?), except `*.ext` (a star and a literal suffix with a dot): that covers a path
//    only when one of its segments ends with `.ext`;
// 3. otherwise the literal prefix of the last component (up to the first * or ?, or all of it) is
//    compared with every segment of the path of the file and of its real path, the name of the file
//    and the directories above it included, after each character is folded to upper case and then
//    to lower case (this equates every pair of characters the case-insensitive flag of the host
//    equates, and a few more, such as the Kelvin sign and k); a segment that begins with the prefix
//    (a leading white space of the segment is ignored) is a cover.
//    The anchor of the pattern (./, ../, /, //, ~/, a drive, a UNC path) is not looked at.
// What stays open: a rule whose last component names a link to a directory above the file, not the
// directory itself (//<link>, or a glob that matches only the link name), does not cover a file read
// by its physical path; so does any other alias of a path (a bind mount).
// `paths` are the path of the queue and the real path. Returns the first rule that may cover one of
// them, or null. An exception is the caller's to turn into a refusal (a file that cannot be judged
// is not carried).
const READ_FORM = /^\s*read\s*(?:\(([\s\S]*)\))?\s*$/i;
// eslint-disable-next-line no-control-regex
const SPECIAL = /[{}()[\]|!@+"'`\\\u0000-\u001f\u007f]/;
const fold = (s) => Array.from(s, (c) => c.toUpperCase().toLowerCase()).join('');
function readRuleCovers(rules, paths) {
  const segments = paths.flatMap((p) => fold(String(p).replace(/\\/g, '/')).split('/'));
  for (const rule of rules) {
    const m = rule && typeof rule.text === 'string' ? READ_FORM.exec(rule.text) : null;
    if (!m) return rule || { text: null, source: 'an unreadable source' };
    let spec = m[1] || '';
    if (SPECIAL.test(spec)) return rule;
    spec = spec.trim();
    for (let cut = true; cut;) { const t = spec.replace(/\/+$/, '').replace(/\/(\*\*|\*)$/, ''); cut = t !== spec; spec = t; }
    const last = spec.slice(spec.lastIndexOf('/') + 1);
    if (last === '.' || last === '..' || last.startsWith('~')) return rule;
    const suffix = /^\*(\.[^*?]+)$/.exec(last);
    if (suffix) {
      const ext = fold(suffix[1]);
      if (segments.some((seg) => seg.endsWith(ext) || seg.trimEnd().endsWith(ext))) return rule;
      continue;
    }
    const at = last.search(/[*?]/);
    const prefix = fold(at < 0 ? last : last.slice(0, at)); // an empty prefix begins every segment
    if (segments.some((seg) => seg.startsWith(prefix) || seg.trimStart().startsWith(prefix))) return rule;
  }
  return null;
}

// The instruction entries for a session that works in `cwd`: one entry per file the host would load
// with the project source on, in the order the host lists the files it loads (the chain of
// directories of the physical working directory, root first and without the root itself, the names
// of one directory in the order of INSTRUCTION_NAMES), then the files of the @path imports in the
// order they are found, deduplicated by path text before any disk work and by resolved path, with the
// import depth limit IMPORT_DEPTH (the imports beyond the depth are summarized in one line at the
// end). Options: home (the home of the worker), configDir (the config directory, an allowed area
// root; default the .claude directory of home), totalLimit (the total budget of the sections; null:
// the file-road budget TOTAL_LIMIT_FILE; a number: that many bytes, the fallback road; without it
// TOTAL_LIMIT_ARG), area (the allowed roots of an import or link target, default: the task working
// directory and the config directory), readRules (the Read deny and ask rules of the project, local,
// user and managed settings as { text, source }, see settings.cjs). Returns
// { entries, warnings }. Every refusal is one line into `warnings` with the path itself, why it
// refused and what to do instead, and no file content; the start never fails on an instruction file.
// With a Read deny or ask rule configured the pre-read does not reproduce the matching of the host:
// no import is read at all (one line per file that names an existing import says so), and a chain
// file is carried only when it is reached without a link and no rule can cover its path or its real
// path by the segment test of readRuleCovers; every other chain file leaves one line with the rule
// and its source, or the link, and what to do instead.
function projectInstructions(cwd, { home, configDir, totalLimit, area, readRules } = {}) {
  const warnings = [];
  const entries = [];
  const seen = new Set();
  const queue = [];
  // Every candidate path text is judged once, before any disk work: a text already queued (or already
  // counted beyond the depth limit) stands for the same file, so a file that repeats one import many
  // times costs one candidate, not one existence check and one path resolution per repeat. The host
  // keeps the same set of the paths it has visited and has no other limit on the number of imports.
  // The queue is ordered by depth, so the first occurrence of a text is the shallowest one.
  const queued = new Set();
  // A candidate is judged under the owner of the file that names it (see ownerOf): the same path named by a
  // repository file and by a user file is two candidates, so neither answer hides the other.
  const queueKey = (file, origin) => `${origin}\n${file}`;
  const enqueue = (file, depth, chain, above, chainDir, origin) => {
    const key = queueKey(file, origin);
    if (queued.has(key)) return false;
    queued.add(key);
    queue.push({ file, depth, chain, above, chainDir, origin });
    return true;
  };
  const configDirectory = configDir || join(home || homedir(), '.claude');
  // The instruction file the host loads through the user source (the child runs with
  // --setting-sources user): the user CLAUDE.md of the config directory. A chain or an import must
  // not queue it again as project instructions, or the append would repeat a prompt the session
  // already carries. Judged on the resolved path, like every candidate.
  const userInstructionFile = (() => { const f = join(configDirectory, 'CLAUDE.md'); try { return realpathSync(f); } catch { return resolve(f); } })();
  // The real path of the config directory (the owner test of ownerOf and the gate on repository files).
  const configReal = (() => { try { return realpathSync(configDirectory); } catch { return resolve(configDirectory); } })();
  // The config directory by its name: the real path of its parent and its own name as written. A file that a directory
  // names through this name (a home directory naming ~/.claude, say) is the user's; the name is compared, never the real
  // path of the directory that names the file, so a repository's .claude link to the config directory stays the repository's.
  const configNamed = (() => {
    const abs = resolve(configDirectory);
    const parentLex = dirname(abs);
    const name = parentLex === abs ? '' : abs.slice(parentLex.length + 1);
    let parent;
    try { parent = realpathSync(parentLex); } catch { parent = parentLex; }
    return join(parent, name);
  })();
  // The task directory of this worker run. A chain file whose directory lies inside it (the task
  // directory itself or a worktree below it) passes the task-area boundary like an import target; a
  // chain file above it (the machine rules chain) does not. Nested teams count from the LAST team
  // marker (/.omc/team/, its backslash spelling on Windows) through taskDirectory. Both judgements
  // run on the physical layout (realpath, resolve when realpath
  // fails): the marker is sought in the real path of the working directory and a chain directory is
  // judged by its real path, so a worktree directory or a chain directory given through a symlink
  // keeps the task directory of its target (a link into the task directory counts as inside, the
  // directories above it as above), never the unresolved link path. A working directory without the
  // marker (a plain task directory of a team without worktrees, or a worktree layout whose state is
  // outside the repository) is its own task directory.
  const realCwd = physicalPath(cwd);
  const taskDir = taskDirectory(realCwd);
  const aboveTask = (dir) => {
    let d;
    try { d = realpathSync(dir); } catch { d = resolve(dir); }
    return !pathWithin(d, taskDir);
  };
  // The repository of the working directory: the nearest directory of its real path that holds a .git directory. A
  // .git file (a submodule or a worktree) names a repository only when no repository lies above it; the nearest such
  // file is then the fallback. A directory that holds the config directory without lying in it (a home directory kept
  // as a dotfiles repository) is no repository here. Without one the task directory stands for it.
  // The home directory is never a repository: a dotfiles repository kept there would make the user rules of the home
  // directory files of the repository, and a link from the config directory out of the home directory would refuse them.
  const homeReal = home ? (() => { try { return realpathSync(home); } catch { return resolve(home); } })() : null;
  const repoRoot = (() => {
    let fileRepo = null;
    for (let d = realCwd; ; d = dirname(d)) {
      const holdsConfig = (pathWithin(configReal, d) && !pathWithin(d, configReal)) || d === homeReal;
      const git = join(d, '.git');
      if (!holdsConfig && existsSync(git)) {
        if (statSync(git).isDirectory()) return d;
        fileRepo = d; // the farthest .git file: a worktree or a submodule under a superproject names the superproject
      }
      if (dirname(d) === d) {
        const r = fileRepo !== null ? fileRepo : taskDir;
        return r === homeReal ? null : r;
      }
    }
  })();
  // A repository that lies inside the config directory: its own files are under its root, the rest of the config
  // directory is not. A repository above the config directory is no repository here (see repoRoot), so this is false
  // for it.
  // A path of the repository (none when the home directory or nothing stands for it).
  const inRepo = (p) => repoRoot !== null && pathWithin(p, repoRoot);
  const repoInConfig = repoRoot !== null && pathWithin(repoRoot, configReal);
  // The owner of a chain file, judged by the real directory that names it: the user (under the config directory
  // and outside the repository), the machine rules (above the task directory and outside the repository), or the
  // repository. An import has the owner of the file that names it, so a file of the repository never reaches the
  // config directory through an import, a link or an import chain.
  const ownerOf = (dir, above) => {
    let d;
    try { d = realpathSync(dir); } catch { d = resolve(dir); }
    if (pathWithin(d, configReal) && !inRepo(d)) return 'user';
    // The home directory is the machine's unless a repository holds it: its own CLAUDE.md is the user's rules, so an import
    // of the config directory from it is the machine's and not the repository's (a cwd = HOME with the config directory outside).
    return (above || d === homeReal) && !inRepo(d) ? 'machine' : 'repo';
  };
  // The owner of an import target: a target that lies in the repository (by its path or by its real path) is a file of
  // the repository whoever names it; any other target keeps the owner of the file that names it.
  const importOwner = (target, owner) => {
    const lexical = resolve(target);
    let real;
    try { real = realpathSync(target); } catch { real = lexical; }
    return inRepo(lexical) || inRepo(real) ? 'repo' : owner;
  };
  const budget = totalLimit === null ? TOTAL_LIMIT_FILE : (Number.isFinite(totalLimit) ? totalLimit : TOTAL_LIMIT_ARG);
  // The execve parenthetical of the budget line names the fallback road only; on the file road no
  // execve argument carries the append, so the line stays without it. The file road is totalLimit
  // null (the default) or the file-road budget constant itself (what the caller passes on the file
  // road); every other number is a fallback road that runs under the execve byte budget.
  const execveNote = totalLimit === null || totalLimit === TOTAL_LIMIT_FILE ? '' : ' (a single argument of execve holds 131072 bytes; the rest of it goes to the other appends of the worker)';
  const area2 = Array.isArray(area) && area.length ? area : [taskDir, configDirectory];
  // The imports of one file; a part of the file the reading could not take in (past its nesting or
  // work limit, or a failed reading) is one warning line with the path, never silent.
  const importsOf = (file, text, real) => {
    const notes = [];
    const found = instructionImports(text, dirname(real), home, undefined, notes);
    for (const note of notes) warnings.push(`instruction file ${file}: ${note}`);
    return found;
  };
  // The Read deny and ask rules of every settings source (the caller reads them, see settings.cjs):
  // a list of { text, source }. Anything but a plain no (undefined, null, false, an
  // empty list) counts as a rule that covers everything: a value the guard cannot read is a rule it
  // cannot rule out.
  const rules = readRules === undefined || readRules === null || readRules === false ? [] : (Array.isArray(readRules) ? readRules : [{ text: null, source: 'an unreadable source' }]);
  const readRuleHeld = rules.length > 0;
  // The chain walks the physical working directory (realCwd), like the host: a working directory
  // named through a link must not carry the instruction files of the ancestors of the link.
  for (const dir of chainDirectories(realCwd).reverse()) { // root first, like the host lists the files it loads
    const above = aboveTask(dir);
    const origin = ownerOf(dir, above);
    for (const name of INSTRUCTION_NAMES) {
      const file = join(dir, name);
      // A file named through the config directory name is the user's, whatever directory names it (see configNamed).
      const fileOrigin = !inRepo(file) && pathWithin(dirname(file), configNamed) ? 'user' : origin;
      enqueue(file, 0, true, above, dir, fileOrigin);
    }
  }
  let total = 0; // bytes of UTF-8 of the sections carried so far, against the budget
  const beyondDepth = []; // the import targets beyond the depth limit, summarized in one line
  for (let i = 0; i < queue.length; i++) {
    const { file, depth, chain, above, chainDir, origin } = queue[i];
    let real = null;
    try {
      if (!existsSync(file)) continue; // a missing file: silently, like the host (no refusal line for what is not there)
      real = realpathSync(file);
    } catch (e) {
      // A file that exists but cannot be resolved is not judged on a guessed path: it is refused.
      warnings.push(`instruction file ${file} cannot be resolved (${(e && e.code) || 'error'}); skipped; its path does not lead to a real file (a broken link or a missing permission), fix the link or the permission or remove the entry`);
      continue;
    }
    let text = null;
    try {
      // A file named by the repository does not reach a file of the config directory outside the task directory: a
      // link, ../, an absolute path or an import chain may not lead it there. The refusal names the path and is judged
      // before the seen check, so a file the machine rules already carried cannot hide it. It is not marked seen, so
      // the same file named by a user file is still judged on its own.
      if (real === userInstructionFile) { seen.add(real); continue; } // the host loads it through the user source; queued again it would duplicate the append
      if (origin === 'repo' && !pathWithin(real, taskDir) && pathWithin(real, configReal) && !(repoInConfig && inRepo(real))) { warnings.push(`instruction file ${file} not carried: it resolves to ${real}, a file of the config directory outside the task working directory, and a file of the repository may not reach it; skipped${chain ? '' : ' (the import text stays as written in the file)'}; move or copy the file into the working directory or inline its text`); continue; }
      if (seen.has(real)) continue;
      // The resolved path judged before the file is opened at all; every refusal is one line with the
      // path itself, no file content, and the start goes on (an instruction file never refuses the
      // start). The identity of the resolved path is recorded before the judgements: the descriptor
      // opened below must still carry this device and inode, so a file replaced after this point
      // refuses instead of carrying the replacement.
      let id = null;
      try { const st = statSync(real); id = { dev: st.dev, ino: st.ino }; } catch (e) {
        warnings.push(`instruction file ${file} cannot be examined (${(e && e.code) || 'error'}); skipped; fix the permissions of the file and its directories or remove it`);
        seen.add(real);
        continue;
      }
      // With a Read rule configured a chain file is carried only when no rule can cover it and it
      // is reached without a link: the host judges a rule on the path it reads, the pre-read does not
      // reproduce that judgement. The refusal does not mark the real path as seen, so the file
      // itself, reached by its own name, is still judged on its own.
      if (readRuleHeld) {
        if (real !== file) { warnings.push(`instruction file ${file} not carried: a Read deny or ask rule is configured and the file is reached through a link (it resolves to ${real}), which the pre-read does not judge against the rule; replace the link with the file itself or remove the Read rule`); continue; }
        const covering = readRuleCovers(rules, [file, real]);
        if (covering) { warnings.push(`instruction file ${file} not carried: the Read rule ${covering.text === null ? '(unreadable)' : covering.text.slice(0, 200)} from ${covering.source} may cover it (the pre-read judges a rule by a conservative segment test, not by the matching of the host); narrow the Read rule so it cannot cover the instruction file, or remove it`); continue; }
      }
      if (inVaultDirectory(real)) { warnings.push(`instruction file ${file} not carried: it lies inside a secrets directory; skipped; move the file out of the directory named safe or inline its text in an instruction file outside it`); seen.add(real); continue; }
      if (hasSecretName(real)) { warnings.push(`instruction file ${file} not carried: its resolved name looks like a secret file; skipped; rename the file (or the target of the link) to an ordinary document name or inline its text`); seen.add(real); continue; }
      if (!isDocument(real)) { warnings.push(`instruction file ${file} not carried: it is not a text document (the extensions ${DOCUMENT_EXTENSIONS.join(', ')}); skipped; use a file with one of these extensions or inline its text`); seen.add(real); continue; }
      // A chain file above the task directory is bounded by the directory it sits in (chainDir, physical like the
      // chain): its link target must stay there too, or a link to a file outside the task would carry that file.
      // This refusal does not mark the target as seen: a reference to the same target from inside the area is
      // judged on its own, like the Read-rule refusals above.
      if (chain && above) {
        // Only a file directly in the config directory (by its name, see configNamed) is the user's for this check;
        // a file deeper in the config directory keeps the link refusal.
        if (dirname(file) !== configNamed && !withinArea(real, [chainDir])) { warnings.push(`instruction file ${file} not carried: it lies outside the directory the link sits in (${chainDir}); skipped; move the file into that directory or inline its text`); continue; }
      } else if (!withinArea(real, area2)) { warnings.push(`instruction file ${file} not carried: it lies outside the task working directory and the config directory; skipped; move or copy the file into the working directory or inline its text`); seen.add(real); continue; }
      // From here the file is settled for this run: every later reference to the same resolved path is
      // skipped without reopening it (one warning per path, one open per path), also when the budget
      // is already full or the read itself refuses the file (a NUL byte, a size over the per-file
      // limit).
      seen.add(real);
      if (total >= budget) { warnings.push(`instruction file ${file} not carried: the ${budget}-byte total limit of the carried instructions is full; shorten the instruction files`); continue; }
      const read = readInstructionFile(real, warnings, id); // the validated target is opened, never the queue path
      if (read === null || !read.trim()) continue; // null: nothing to read; empty after the byte order mark: no section
      const section = instructionsText([{ file, text: read }]);
      const sectionBytes = Buffer.byteLength(section, 'utf8');
      const joinBytes = entries.length ? 1 : 0; // instructionsText joins the sections with a blank line: one byte more than the trailing newlines of the single sections
      if (total + joinBytes + sectionBytes > budget) { warnings.push(`instruction file ${file} not carried: its section is ${sectionBytes} bytes and the append would exceed the ${budget}-byte total limit${execveNote}; shorten this file or the others`); continue; }
      entries.push({ file, text: read });
      total += joinBytes + sectionBytes;
      text = read;
    } catch (e) {
      // Any failure while the file is judged, opened or read (a Read rule test that threw, a read error, a
      // resource limit) refuses this file and leaves the rest of the run alone.
      warnings.push(`instruction file ${file} could not be judged (${(e && e.code) || 'error'}); not carried; check that the file and its directories are readable and start the worker again`);
      seen.add(real);
      continue;
    }
    if (text === null) continue;
    let found = [];
    try { found = importsOf(file, text, real); } catch (e) {
      // The imports of a carried file that cannot be read are not followed.
      warnings.push(`instruction file ${file}: its imports could not be read (${(e && e.code) || 'error'}), so none was taken from it; inline the imported text in the file`);
    }
    if (readRuleHeld) {
      let named = 0;
      for (const imp of found) { try { if (existsSync(imp)) named += 1; } catch { named += 1; } }
      if (named) warnings.push(`instruction file ${file}: ${named} @path import(s) not read: a Read deny or ask rule is configured, so imports are not pre-read; inline the imported text in the instruction file or remove the rule`);
      continue;
    }
    if (depth >= IMPORT_DEPTH) {
      try {
        for (const imp of found) {
          const key = queueKey(imp, origin);
          if (!queued.has(key) && queued.add(key) && existsSync(imp)) beyondDepth.push(imp);
        }
      } catch (e) {
        warnings.push(`instruction file ${file}: its imports beyond the depth limit could not be counted (${(e && e.code) || 'error'}); none was followed; flatten the imports of this file`);
      }
      continue;
    }
    for (const imp of found) enqueue(imp, depth + 1, false, false, undefined, importOwner(imp, origin));
  }
  if (beyondDepth.length) warnings.push(`instruction imports beyond the import depth limit ${IMPORT_DEPTH}: ${beyondDepth.length} skipped (first: ${beyondDepth[0]}); flatten the imports so that no chain is deeper than ${IMPORT_DEPTH}`);
  return { entries, warnings };
}

// The text of the system-prompt append: one section per file, in the order of the entries. The
// header names the file the way the host names the files it loads ("Contents of <path> (project
// instructions)"), like the first context entry of a session with the project source on.
function instructionsText(entries) {
  return entries.map((e) => `Contents of ${e.file} (project instructions):\n\n${e.text.trimEnd()}`).join('\n\n') + '\n';
}

module.exports = {
  INSTRUCTION_NAMES,
  DOCUMENT_EXTENSIONS,
  SECRET_NAME_RE,
  IMPORT_DEPTH,
  FILE_LIMIT,
  TOTAL_LIMIT_ARG,
  ARG_BYTE_LIMIT,
  TOTAL_LIMIT_FILE,
  chainDirectories,
  taskDirectory,
  readInstructionFile,
  isDocument,
  hasSecretName,
  inVaultDirectory,
  withinArea,
  pathWithin,
  instructionImports,
  projectInstructions,
  readRuleCovers,
  instructionsText,
};
