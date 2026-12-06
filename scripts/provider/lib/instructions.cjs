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
// directory, must not be covered by a carried project deny or ask rule, nor by a deny or ask rule of
// the user settings file or of the host managed settings file (the child loads the user file itself
// through the user source and the host applies managed settings above every other level, so the
// host judges the same rules at tool time; an ask rule cannot be confirmed by this pre-read, so the
// file is skipped), and an import target must lie inside the task working directory or the config
// directory (the containment judged the way the platform names its paths, both separators and no
// letter-case boundary on Windows; a chain file whose directory lies above the task working
// directory keeps the old rule and needs no area check: it is the machine rules chain). Every
// refusal is one line into `warnings` with the path itself and no file content;
// the start never fails on an instruction file.

const { constants: fsConstants, existsSync, fstatSync, openSync, readSync, closeSync, readlinkSync, realpathSync, statSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, isAbsolute, join, posix: posixPath, resolve, win32: win32Path } = require('node:path');
const { canonicalPath, canonicalPattern, matchForms, pathWithin } = require('./pathform.cjs');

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
// the text with the Markdown code ranges blanked (withoutCodeRanges below): the host does not
// evaluate an import inside a code block or a code span, so an example there must not queue a file.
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
// The directory and its ancestors up to the root of the file system, the directory first.
function chainDirectories(dir) {
  const chain = [];
  for (let d = resolve(dir); ; d = dirname(d)) { chain.push(d); if (dirname(d) === d) break; }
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
    warnings.push(`instruction file ${file} cannot be read (${(e && e.code) || 'error'}); skipped`);
    return null;
  }
  try {
    const st = fstatSync(fd);
    // The descriptor is judged before anything is read: the file it was opened on must still be the
    // file the filters validated, against the identity recorded at the validation and against the
    // validated path itself, so a retarget after the validation refuses here instead of carrying
    // the replacement.
    if (validated && (st.dev !== validated.dev || st.ino !== validated.ino)) { warnings.push(`instruction file ${file} no longer resolves to the file the filters judged; skipped`); return null; }
    if (validated) {
      let location = null;
      try { location = process.platform === 'linux' ? readlinkSync(`/proc/self/fd/${fd}`).replace(/ \(deleted\)$/, '') : realpathSync(file); } catch { location = null; }
      if (location !== file) { warnings.push(`instruction file ${file} no longer resolves to the file the filters judged; skipped`); return null; }
    }
    if (!st.isFile()) { warnings.push(`instruction file ${file} is not a regular file; skipped`); return null; }
    if (!st.size) return null; // empty: silently, like the host
    if (st.size > FILE_LIMIT) { warnings.push(`instruction file ${file} is ${st.size} bytes, larger than ${FILE_LIMIT}; not carried`); return null; }
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, null);
    const text = buf.toString('utf8', 0, n);
    if (text.includes('\0')) { warnings.push(`instruction file ${file} contains a NUL byte; skipped`); return null; }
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

// A resolved or requested path covered by a carried project deny (or ask) rule. The carried rules
// (anchorProjectRules in settings.cjs) hold path rules of Read/Edit/Write/MultiEdit in the
// //absolute-glob form, the bare Read and a Read(*) held as written (both cover every path: the
// host reads a * specifier like no specifier) and rules that were never anchored (a home
// rule like Read(~/.ssh/**), a non-path rule, a negation). Only a Read rule covers a read here,
// whatever its spelling: the host judges an Edit rule at edit time and a Write(path) rule matches
// nothing at tool time (the host checks file permissions against Read and Edit rules only), and a
// bare Edit, Write or MultiEdit covers only its own tool, so a path rule of another tool protects
// no read of the pre-read either. A rule
// covers the path when its pattern matches: /abs and //abs count from the root, ~/x from the home,
// ./x from the worker directory, a pattern without a separator matches at any depth. The pattern is
// compiled the way the host judges it at tool time: * (any run without a separator), ** (any run),
// ? (one character), a character class ([a-z], a leading ! or ^ negates it) and a brace group
// ({old,new}, nested groups allowed, alternatives separated by commas) match like their
// counterparts at tool time; \x is the literal x, every other character matches literally. A class
// or a group that never closes matches its own spelling only (like an unmatched glob character in
// gitignore), and a pattern that cannot be compiled covers nothing, as before. A negated rule (a
// leading !) never releases here: the host reads a ! pattern relative to the current directory even
// when /, ~/ or // follows the !, so a negation carves nothing out of the anchored rules the list
// holds. The whole-tool spellings of the path rules (a rule without a specifier): the host judges a
// bare `Read` in `permissions.deny` as covering every read at tool time, while a bare Edit, Write
// or MultiEdit covers only its own tool, so only the bare Read (and a Read(*), the same rule to the
// host) covers every path here; a bare tool without paths (Bash, WebFetch) protects no read and
// covers nothing here.
const WHOLE_TOOL_RULES = new Set(['Read']);
const WHOLE_READ_STAR = /^Read\(\*\)$/; // the host reads a * specifier like no specifier (Tool(*) == Tool)
const escapeLiteral = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const escapeClassMember = (c) => c.replace(/[\\\]^-]/g, '\\$&');
// One character class, p[start] === '[': the content up to the closing bracket, a ] first in the
// content is a member, and a comma or a brace inside is a member too. A leading ! or ^ is read both
// ways: the host matches rules with the gitignore package, which takes the ! or ^ as a member (the
// class holds the ! or ^ and the rest), while the gitignore text negates; a deny rule covers more
// when in doubt, so the class of a leading ! or ^ is any single character without a separator (the
// union of both readings). Returns the regular-expression source and the index behind the closing
// bracket, or null when the class never closes.
const classAt = (p, start) => {
  let i = start + 1;
  let negated = false;
  if (p[i] === '!' || p[i] === '^') { negated = true; i += 1; }
  let body = '';
  for (; i < p.length; i++) {
    const c = p[i];
    if (c === ']' && body !== '') return { source: negated ? '[^/]' : `[${body}]`, end: i + 1 };
    if (c === ']') { body += '\\]'; continue; } // a ] first in the content is a member
    if (c === '\\') {
      const next = p[i + 1];
      if (next === undefined) return null;
      body += escapeClassMember(next); // \x is the literal x: never a regular-expression class escape such as \d
      i += 1;
      continue;
    }
    body += c;
  }
  return null;
};
// One brace group, p[start] === '{': the alternatives are the parts between the top-level commas,
// each parsed on its own (a nested group belongs to one alternative). A comma or a brace inside a
// character class, and an escaped comma or brace, belong to the alternative and split or close
// nothing. The host takes braces literally (the gitignore package has no alternation), so the
// group always holds the literal reading of its whole text as one more alternative, and a group
// without a top-level comma (a single word or a {1..3} range, which the host does not know either)
// is that literal reading alone. Returns the alternatives and the index behind the closing brace,
// or null when the group never closes.
const braceAt = (p, start, flags, lists) => {
  const raw = [''];
  let depth = 0;
  let i = start + 1;
  for (; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') { raw[raw.length - 1] += c + (p[i + 1] === undefined ? '' : p[i + 1]); if (p[i + 1] !== undefined) i += 1; continue; }
    if (c === '[') {
      const k = classAt(p, i);
      if (k) { raw[raw.length - 1] += p.slice(i, k.end); i = k.end - 1; continue; }
    } else if (c === '{') depth += 1;
    else if (c === '}') {
      if (depth === 0) {
        const alts = raw.length > 1 ? raw.map((alt) => parseGlob(alt, flags, lists)) : [];
        alts.push(parseGlob(p.slice(start, i + 1), flags, lists, true));
        return { alts, end: i + 1 };
      }
      depth -= 1;
    } else if (c === ',' && depth === 0) { raw.push(''); continue; }
    raw[raw.length - 1] += c;
  }
  return null;
};
// A whole pattern, or one brace alternative of it, as a list of tokens: a character test (a
// literal, ? or a class), * (a run without a separator), ** (any run), **/ (any number of whole
// directories) and a brace group; everything else is literal. A class that cannot be compiled
// throws, which covers nothing, as before. Every list gets an id for the memo of the matcher. With
// `literal` the braces are plain characters (the host reading of a group).
const parseGlob = (p, flags, lists, literal = false) => {
  const list = { id: lists.length, tokens: [] };
  lists.push(list);
  const char = (source) => list.tokens.push({ kind: 'char', re: new RegExp(`^${source}$`, flags) });
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') { i += 1; if (i < p.length) char(escapeLiteral(p[i])); continue; }
    if (p.startsWith('**/', i)) { list.tokens.push({ kind: 'dirs' }); i += 2; continue; }
    if (p.startsWith('**', i)) { list.tokens.push({ kind: 'any' }); i += 1; continue; }
    if (c === '*') { list.tokens.push({ kind: 'star' }); continue; }
    if (c === '?') { char('[^/]'); continue; }
    if (c === '[') { const k = classAt(p, i); if (k) { char(k.source); i = k.end - 1; } else char('\\['); continue; }
    if (c === '{' && !literal) { const k = braceAt(p, i, flags, lists); if (k) { list.tokens.push({ kind: 'brace', alts: k.alts }); i = k.end - 1; } else char('\\{'); continue; }
    char(escapeLiteral(c));
  }
  return list;
};
// Whether the whole of `text` matches the parsed pattern. A backtracking matcher that remembers
// the (list, token, position) states that failed: a list always continues the same way (an
// alternative of a brace group continues behind the group), so a failed state fails again, and
// the work is polynomial in the pattern and the text however many ** or **/ the pattern holds (a
// regular expression with one nested group per **/ backtracked exponentially).
const matchesGlob = (root, text) => {
  const failed = new Set();
  const end = text.length;
  const run = (list, ti, pos, next) => {
    if (ti === list.tokens.length) return next(pos);
    const key = `${list.id}:${ti}:${pos}`;
    if (failed.has(key)) return false;
    const token = list.tokens[ti];
    let ok = false;
    if (token.kind === 'char') ok = pos < end && token.re.test(text[pos]) && run(list, ti + 1, pos + 1, next);
    else if (token.kind === 'star') {
      for (let k = pos; !ok; k++) {
        if (run(list, ti + 1, k, next)) ok = true;
        else if (k >= end || text[k] === '/') break;
      }
    } else if (token.kind === 'any') {
      for (let k = pos; k <= end && !ok; k++) ok = run(list, ti + 1, k, next);
    } else if (token.kind === 'dirs') {
      for (let k = pos; ;) {
        if (run(list, ti + 1, k, next)) { ok = true; break; }
        const slash = text.indexOf('/', k);
        if (slash < 0) break;
        k = slash + 1;
      }
    } else {
      for (const alt of token.alts) if (run(alt, 0, pos, (after) => run(list, ti + 1, after, next))) { ok = true; break; }
    }
    if (!ok) failed.add(key);
    return ok;
  };
  return run(root, 0, 0, (pos) => pos === end);
};
function coveredByDeny(path, deny, { home, platform = process.platform } = {}) {
  if (!Array.isArray(deny)) return false;
  const homeDir = home || homedir();
  // The path and the patterns are brought to one spelling before they meet (pathform.cjs): on
  // Windows the judged path is a backslash path with a drive letter and the carried rules are
  // slash-spelled //C:/repo/** forms, so both go through the canonical form, and the letter case
  // is no difference there.
  const forms = matchForms(path, platform);
  const flags = platform === 'win32' ? 'i' : '';
  const anchored = (spec) => {
    if (spec.startsWith('//')) return { pattern: spec.slice(1), home: false };
    if (spec.startsWith('/')) return { pattern: spec, home: false };
    if (spec.startsWith('~/')) return { pattern: posixPath.join(canonicalPath(homeDir, platform), spec.slice(1)), home: false };
    return null;
  };
  let covered = false;
  for (const rule of deny) {
    if (typeof rule !== 'string') continue;
    if (WHOLE_TOOL_RULES.has(rule) || WHOLE_READ_STAR.test(rule)) { covered = true; continue; } // a bare Read (or Read(*)) covers every path
    const m = /^Read\((.*)\)$/.exec(rule);
    if (!m) continue;
    let spec = canonicalPattern(m[1].trim(), platform);
    const negated = spec.startsWith('!') ? (spec = spec.slice(1), true) : false;
    const a = anchored(spec);
    if (!a) continue; // a relative pattern without an anchor is not judged here (the carried list anchors it, the rest is not a path rule)
    let matched = false;
    try { const list = parseGlob(a.pattern, flags, []); matched = forms.some((form) => matchesGlob(list, form)); } catch { matched = false; }
    if (matched && !negated) covered = true; // a negated rule carves nothing out of the anchored rules of the list
  }
  return covered;
}

// The index of the first backtick run of exactly the length of `run` in `line` at or after `from`
// (a longer or a shorter run does not close a span, even when it contains the opener text), -1 when
// there is none. `from` sits outside a run: at the start of a line, behind an opener or behind a closer.
const findRun = (line, run, from = 0) => {
  let i = from;
  while (i < line.length) {
    if (line[i] !== '`') { i += 1; continue; }
    let j = i;
    while (j < line.length && line[j] === '`') j += 1;
    if (j - i === run.length) return i;
    i = j;
  }
  return -1;
};
// One line with its inline code spans blanked: a run of backticks opens a span when the same run
// appears again later in the line; opener, content and closer become spaces, an unmatched run is an
// ordinary character. Returns the blanked line, the run left unmatched at its end (the span a
// later line may close) and its index. Of several unmatched runs the first stays open, whatever
// matched pairs follow it: those pairs sit inside the span it opens, and the closer carries the
// same run.
const blankInlineSpans = (line) => {
  let out = '';
  let i = 0;
  let open = null;
  let at = -1;
  while (i < line.length) {
    const c = line[i];
    if (c !== '`') { out += c; i += 1; continue; }
    let j = i;
    while (j < line.length && line[j] === '`') j += 1;
    const run = line.slice(i, j);
    const close = findRun(line, run, j);
    if (close < 0) {
      out += run;
      if (open === null) { open = run; at = i; }
      i = j;
      continue;
    }
    out += ' '.repeat(close + run.length - i);
    i = close + run.length;
  }
  return { text: out, open, at };
};
// The line as the output holds it while a span opened on it waits for its closer on a later line:
// everything from the opener on is inside that span, so it is blanked.
const holdOpen = (r) => r.text.slice(0, r.at) + ' '.repeat(r.text.length - r.at);
const blankLine = (text) => text.replace(/[^\n]/g, ' ');
// One pass over the lines. With the spans off, every unmatched backtick run stays an ordinary
// character of its line. With the spans on, the run opens an inline code span that a later line
// closes with the same run: while it stays open the lines are hidden, and a blank line or a fence
// (a fence interrupts a paragraph) ends the paragraph and the span with it, so the buffered lines
// go through a fresh pass with the spans off and their final state comes back for the caller to
// adopt. Returns { lines, fence, afterBlank, indentedBlock }.
function scanLines(lines, spans, afterBlank = true, indentedBlock = false) {
  const out = [];
  let fence = null;
  let span = null; // the backtick run of an open span
  let pending = null; // the original lines of the open span, re-scanned when it never closes
  let mark = 0; // the output index the span opened at
  let resumeAfter = true; // the after-blank state the span opened under
  let resumeIndented = false; // the indented-block state the span opened under
  const dropSpan = () => {
    out.length = mark;
    const again = scanLines(pending, false, resumeAfter, resumeIndented);
    out.push(...again.lines);
    fence = again.fence;
    afterBlank = again.afterBlank;
    indentedBlock = again.indentedBlock;
    span = null;
    pending = null;
  };
  for (const line of lines) {
    if (span !== null) {
      // Inline content of the open paragraph: the span closes on the line that carries the same
      // run again; a blank line or a fence ends the paragraph and the span with it; an indented
      // line is a lazy continuation like any other line of the paragraph.
      if (!line.trim() || /^[ \t]{0,3}(`{3,}|~{3,})/.test(line)) dropSpan();
      else {
        const close = findRun(line, span);
        if (close < 0) { pending.push(line); out.push(blankLine(line)); continue; }
        const rest = line.slice(close + span.length);
        const r = blankInlineSpans(rest);
        out.push(' '.repeat(close + span.length) + (r.open !== null ? holdOpen(r) : r.text));
        if (r.open !== null) {
          span = r.open;
          // The line already sits in `out` with everything before the closer blanked (it was inside
          // the closed span). Should this second span never close, dropSpan must cut that line and
          // re-scan it from a pending copy that keeps the closed part blanked; re-scanning the raw
          // line would surface the tokens the host reads inside the span (a mark behind the pushed
          // line leaves both versions in the output).
          pending = [' '.repeat(close + span.length) + rest];
          mark = out.length - 1;
          resumeAfter = false;
          resumeIndented = false;
        } else { span = null; pending = null; afterBlank = false; indentedBlock = false; }
        continue;
      }
    }
    if (fence) {
      const close = /^[ \t]{0,3}(`+|~+)[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) { fence = null; out.push(''); afterBlank = true; } else out.push(blankLine(line));
      continue;
    }
    const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (open) { fence = open[1]; out.push(''); afterBlank = false; indentedBlock = false; continue; }
    const indented = /^(?:\t| {4})/.test(line);
    if ((afterBlank || indentedBlock) && indented) { out.push(blankLine(line)); afterBlank = false; indentedBlock = true; continue; }
    if (indentedBlock && line.trim() === '') { out.push(blankLine(line)); continue; } // a blank line inside the block does not end it
    const stateAfter = afterBlank;
    const stateIndented = indentedBlock;
    indentedBlock = false;
    afterBlank = line.trim() === '';
    const r = blankInlineSpans(line);
    if (r.open !== null && spans) {
      span = r.open;
      pending = [line];
      mark = out.length;
      resumeAfter = stateAfter;
      resumeIndented = stateIndented;
      out.push(holdOpen(r));
      continue;
    }
    out.push(r.text);
  }
  if (span !== null) dropSpan(); // the text ends inside the span: it never closes
  return { lines: out, fence, afterBlank, indentedBlock };
}
// The Markdown container shapes of the import scan, read the way the host lexer reads them (the
// bundled marked of the SDK CLI, gfm off, whose block rules and block quote, list and block token
// methods this mirrors): a block quote line carries up to three spaces of indentation, a `>` and
// one optional space or tab; a list marker carries up to three spaces, a bullet (`-`, `+`, `*`) or
// an ordered marker (one to nine digits and `.` or `)`), and spaces behind it (a tab behind the
// marker counts as none and stays, widened to three columns; more than four spaces count as one).
const QUOTE_MARK = /^ {0,3}>[ \t]?/;
const LIST_MARK = /^ {0,3}(?:[*+-]|\d{1,9}[.)])(?=[ \t]|$)/;
const FENCE_MARK = /^[ \t]{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^[ \t]{0,3}(`+|~+)[ \t]*$/;
const HEADING_MARK = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const BREAK_MARK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/;
const SETEXT_MARK = /^ {0,3}(?:=+|-+)[ \t]*$/;
const leadingColumns = (rest) => {
  let columns = 0;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === ' ') columns += 1;
    else if (rest[i] === '\t') columns += 4;
    else break;
  }
  return columns;
};
// Whether `rest` starts, within `bound` spaces of indentation, one of the blocks that interrupt a
// paragraph and close the containers around it: a fence, an ATX heading, a thematic break, a
// setext underline of any run length, or a list marker (with whitespace or the line end behind it).
const blockStart = (rest, bound) => {
  const spaces = (/^ */.exec(rest) || [''])[0].length;
  if (spaces > bound) return false;
  const text = rest.slice(spaces);
  return /^(`{3,}|~{3,})/.test(text)
    || /^#{1,6}(?:[ \t]|$)/.test(text)
    || BREAK_MARK.test(text)
    || SETEXT_MARK.test(text)
    || /^(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/.test(text);
};
// The lines with the container prefixes of block quotes and list items stripped, so the code
// ranges inside the containers are detected on the container content like on a top-level block.
// The item column is the marker end plus one space when more than four follow, otherwise plus all
// of them, and the first line keeps the spaces beyond that strip. A continuation line of an open
// item loses the spaces up to the column (a tab counts as four columns); a line short of the
// column continues the open paragraph of the container and keeps its text, while a container
// whose last block is no paragraph closes (the host keeps the list of a quote alive behind a line
// without the markers, so a quote level in between is dropped and the item rules apply). A content
// line whose leading containers differ from the ones of the line before it starts a fresh block
// context: the result carries an empty line before it. A heading or a thematic break line gets an
// empty line behind it and a setext underline only ends the paragraph it underlines. The fence and
// after-blank states are kept in step with scanLines, which decides the code ranges on the
// stripped lines.
function stripContainers(lines) {
  const out = [];
  const stack = []; // the open containers, outer first: { quote: true } or { column }
  let lastKey = ''; // the leading containers of the last content line
  let fence = null;
  let afterBlank = true;
  let indentedBlock = false;
  const gap = () => { if (out.length && String(out[out.length - 1]).trim()) out.push(''); };
  const paraAt = (depth) => (depth === 0 ? !fence && !indentedBlock && !afterBlank : stack[depth - 1].para);
  // One line of the result. Without a kind the line is classified the way scanLines classifies its
  // input, so the states stay in step with the pass that runs on the stripped lines.
  const emit = (text, kind) => {
    if (kind === undefined) {
      if (fence) {
        const close = FENCE_CLOSE.exec(text);
        kind = close && close[1][0] === fence[0] && close[1].length >= fence[1] ? 'fence-close' : 'fence-inside';
      } else if (!text.trim()) kind = 'blank';
      else if (FENCE_MARK.test(text)) kind = 'fence-open';
      else if (HEADING_MARK.test(text)) kind = 'heading';
      else if (BREAK_MARK.test(text)) kind = 'break';
      else if (SETEXT_MARK.test(text) && paraAt(stack.length)) kind = 'break';
      else if (/^(?:\t| {4})/.test(text) && (afterBlank || indentedBlock)) kind = 'code';
      else kind = 'prose';
    }
    if (kind === 'fence-close') { fence = null; afterBlank = true; indentedBlock = false; }
    else if (kind === 'fence-open') { fence = FENCE_MARK.exec(text)[1]; afterBlank = false; indentedBlock = false; }
    else if (kind === 'blank') { if (!indentedBlock) afterBlank = true; }
    else if (kind !== 'fence-inside') { fence = null; afterBlank = false; indentedBlock = kind === 'code'; }
    out.push(text);
    if (kind === 'heading' || kind === 'break') { afterBlank = true; indentedBlock = false; out.push(''); }
    return kind;
  };
  for (const line of lines) {
    if (!line.trim()) {
      emit(line, 'blank');
      for (const level of stack) level.para = false;
      continue;
    }
    let rest = line;
    let base = 0; // the column the current rest begins at
    let depth = 0;
    while (depth < stack.length) {
      const level = stack[depth];
      if (level.quote) {
        const mark = QUOTE_MARK.exec(rest);
        if (!mark) break;
        base += mark[0].length;
        rest = rest.slice(mark[0].length);
        depth += 1;
        continue;
      }
      if (leadingColumns(rest) >= level.column - base) {
        rest = rest.replace(/\t/g, '    ').slice(level.column - base);
        base = level.column;
        depth += 1;
        continue;
      }
      break;
    }
    let lazy = false;
    if (depth < stack.length) {
      // A quote level the line does not carry the marker of is dropped in favor of the levels
      // behind it while they continue (the host re-reads the rest into the list the quote ends
      // with); the first level that fails decides between a lazy continuation and the close.
      while (depth < stack.length && stack[depth].quote && depth + 1 < stack.length) depth += 1;
      if (depth < stack.length) {
        const level = stack[depth];
        const bound = level.quote ? 3 : Math.min(3, level.column - 1);
        if (level.para && !blockStart(rest, bound)) lazy = true;
        else stack.length = depth;
      }
    }
    if (lazy) {
      const kind = emit(rest);
      if (stack.length) stack[stack.length - 1].para = kind === 'prose';
      lastKey = stack.map((level) => (level.quote ? 'q' : `i${level.column}`)).join('|');
      continue;
    }
    let content = null;
    const run = [];
    for (;;) {
      if (!rest.trim()) { emit(rest, 'blank'); break; }
      if (BREAK_MARK.test(rest) || (SETEXT_MARK.test(rest) && paraAt(stack.length))) { emit(rest); emit('', 'blank'); break; }
      const quote = QUOTE_MARK.exec(rest);
      if (quote) {
        base += quote[0].length;
        rest = rest.slice(quote[0].length);
        if (stack.length) stack[stack.length - 1].para = false;
        stack.push({ quote: true, para: false });
        continue;
      }
      const mark = LIST_MARK.exec(rest);
      if (mark) {
        const after = rest.slice(mark[0].length);
        const spaces = (/^ */.exec(after) || [''])[0].length;
        const strip = spaces > 4 ? 1 : spaces;
        const column = base + mark[0].length + strip;
        if (!after.slice(strip).trim()) { emit('', 'blank'); break; } // an item without content closes at its own empty line
        if (stack.length) stack[stack.length - 1].para = false;
        stack.push({ column, para: false });
        base += mark[0].length + strip;
        rest = after.slice(strip).replace(/^\t+/, (tabs) => ' '.repeat(3 * tabs.length));
        continue;
      }
      content = rest;
      break;
    }
    if (content !== null) {
      for (const level of stack) run.push(level.quote ? 'q' : `i${level.column}`);
      const key = run.join('|');
      if (key !== lastKey) gap();
      const kind = emit(content);
      if (stack.length) stack[stack.length - 1].para = kind === 'prose';
      lastKey = key;
    }
  }
  return out;
}
// The text with the Markdown code ranges blanked (every character a space, the line structure
// kept): a fenced code block (``` or ~~~, up to three spaces of indent, the closing fence of the
// same character at least as long), an indented code block and the inline code spans of the
// remaining lines, a span kept open across the lines until the same run closes it (a span never
// closes across a blank line or a fence: the paragraph ends there and the opener stays an ordinary
// character, its lines ordinary content, like the host reads them). An indented code block opens
// after a blank or missing line (a closing fence leaves that state on, so an indented line right
// behind it opens a block too) and stays open over its consecutive indented lines and the blank
// lines inside it, until a line that is neither ends it (a fence opens above it and ends it too),
// so a list item continued on the next line (no blank line before) stays prose. The container
// prefixes of block quotes and list items are stripped first (stripContainers above), so the same
// shapes are detected inside the containers, on the container content. The host does not evaluate
// an @import inside code, so the import scan runs on this text. A line ends at CRLF, CR or LF (the
// host normalizes them the same way): the lines carry no terminal carriage return, so a closing
// fence of a CRLF file is recognized, and the result is joined with LF.
function withoutCodeRanges(text) {
  return scanLines(stripContainers(text.split(/\r\n|\r|\n/)), true).lines.join('\n');
}
// The @path imports of one file's text, resolved against the directory of the file (its real path);
// ~ expands to the home directory (the home of the worker) and absolute paths stay as written. The
// trailing punctuation of the prose around the token is cut in a linear pass from the end (an
// anchored regexp backtracked quadratically on a long punctuation run). Absoluteness is judged the
// way the platform judges it (a drive letter or a leading separator on Windows, a leading slash
// elsewhere, default the platform of this process), so a Windows token is not joined under the
// directory of its file; the joins use the same platform's spellings.
function instructionImports(text, fileDir, home, platform = process.platform) {
  const out = [];
  const windows = platform === 'win32';
  const absolute = windows ? win32Path.isAbsolute : isAbsolute;
  const joinPaths = windows ? win32Path.join : join;
  for (const m of withoutCodeRanges(text).matchAll(IMPORT_RE)) {
    const token = m[1];
    let end = token.length;
    while (end > 0 && ')[].,;:!?\'"?'.includes(token[end - 1])) end -= 1;
    if (!end) continue;
    const cut = token.slice(0, end);
    const target = cut.startsWith('~') ? joinPaths(home || homedir(), cut.slice(1)) : cut;
    out.push(absolute(target) ? target : joinPaths(fileDir, target));
  }
  return out;
}

// The instruction entries for a session that works in `cwd`: one entry per file the host would load
// with the project source on, in the order the host lists the files it loads (the chain of
// directories root first, the names of one directory in the order of INSTRUCTION_NAMES), then the
// files of the @path imports in the order they are found, deduplicated by resolved path, with the
// import depth limit IMPORT_DEPTH (the imports beyond the depth are summarized in one line at the
// end). Options: home (the home of the worker), configDir (the config directory, an allowed area
// root; default the .claude directory of home), totalLimit (the total budget of the sections; null:
// the file-road budget TOTAL_LIMIT_FILE; a number: that many bytes, the fallback road; without it
// TOTAL_LIMIT_ARG), area (the allowed roots of an import or link target, default: the task working
// directory and the config directory), denyFn (a path covered by a carried project deny
// rule), askFn (a path covered by a carried project ask rule: this pre-read cannot confirm
// the read, so the file is skipped like a deny-covered one), userDenyFn and userAskFn (the same for
// the deny and ask rules of the user settings file, which the child loads itself through the user
// source), managedDenyFn and managedAskFn (the same for the deny and ask rules of the host managed
// settings file, which the host applies above every other level). Every rule predicate is judged on
// the resolved path and on the requested path (the host matches a symlinked path on either path).
// Returns { entries, warnings }. Every refusal is one line into `warnings` with the path
// itself and no file content; the start never fails on an instruction file.
function projectInstructions(cwd, { home, configDir, totalLimit, area, denyFn, askFn, userDenyFn, userAskFn, managedDenyFn, managedAskFn } = {}) {
  const warnings = [];
  const entries = [];
  const seen = new Set();
  const queue = [];
  const configDirectory = configDir || join(home || homedir(), '.claude');
  // The instruction file the host loads through the user source (the child runs with
  // --setting-sources user): the user CLAUDE.md of the config directory. A chain or an import must
  // not queue it again as project instructions, or the append would repeat a prompt the session
  // already carries. Judged on the resolved path, like every candidate.
  const userInstructionFile = (() => { const f = join(configDirectory, 'CLAUDE.md'); try { return realpathSync(f); } catch { return resolve(f); } })();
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
  const realCwd = (() => { try { return realpathSync(cwd); } catch { return resolve(cwd); } })();
  const taskDir = taskDirectory(realCwd);
  const aboveTask = (dir) => {
    let d;
    try { d = realpathSync(dir); } catch { d = resolve(dir); }
    return !pathWithin(d, taskDir);
  };
  const budget = totalLimit === null ? TOTAL_LIMIT_FILE : (Number.isFinite(totalLimit) ? totalLimit : TOTAL_LIMIT_ARG);
  // The execve parenthetical of the budget line names the fallback road only; on the file road no
  // execve argument carries the append, so the line stays without it. The file road is totalLimit
  // null (the default) or the file-road budget constant itself (what the caller passes on the file
  // road); every other number is a fallback road that runs under the execve byte budget.
  const execveNote = totalLimit === null || totalLimit === TOTAL_LIMIT_FILE ? '' : ' (a single argument of execve holds 131072 bytes; the rest of it goes to the other appends of the worker)';
  const area2 = Array.isArray(area) && area.length ? area : [taskDir, configDirectory];
  const denyF = typeof denyFn === 'function' ? denyFn : () => false;
  const askF = typeof askFn === 'function' ? askFn : () => false;
  const userDenyF = typeof userDenyFn === 'function' ? userDenyFn : () => false;
  const userAskF = typeof userAskFn === 'function' ? userAskFn : () => false;
  const managedDenyF = typeof managedDenyFn === 'function' ? managedDenyFn : () => false;
  const managedAskF = typeof managedAskFn === 'function' ? managedAskFn : () => false;
  for (const dir of chainDirectories(cwd).reverse()) { // root first, like the host lists the files it loads
    for (const name of INSTRUCTION_NAMES) queue.push({ file: join(dir, name), depth: 0, chain: true, above: aboveTask(dir) });
  }
  let total = 0; // bytes of UTF-8 of the sections carried so far, against the budget
  const beyondDepth = []; // the import targets beyond the depth limit, summarized in one line
  for (let i = 0; i < queue.length; i++) {
    const { file, depth, chain, above } = queue[i];
    if (!existsSync(file)) continue; // a missing file: silently, like the host (no refusal line for what is not there)
    const real = (() => { try { return realpathSync(file); } catch { return resolve(file); } })();
    if (seen.has(real)) continue;
    if (real === userInstructionFile) { seen.add(real); continue; } // the host loads it through the user source; queued again it would duplicate the append
    // The resolved path judged before the file is opened at all; every refusal is one line with the
    // path itself, no file content, and the start goes on (an instruction file never refuses the
    // start). The identity of the resolved path is recorded before any judgement a caller predicate
    // could race with: the descriptor opened below must still carry this device and inode, so a
    // file replaced after this point refuses instead of carrying the replacement.
    let id = null;
    try { const st = statSync(real); id = { dev: st.dev, ino: st.ino }; } catch (e) {
      warnings.push(`instruction file ${file} cannot be examined (${(e && e.code) || 'error'}); skipped`);
      seen.add(real);
      continue;
    }
    if (inVaultDirectory(real)) { warnings.push(`instruction file ${file} not carried: it lies inside a secrets directory; skipped`); seen.add(real); continue; }
    if (hasSecretName(real)) { warnings.push(`instruction file ${file} not carried: its resolved name looks like a secret file; skipped`); seen.add(real); continue; }
    if (!isDocument(real)) { warnings.push(`instruction file ${file} not carried: it is not a text document (the extensions ${DOCUMENT_EXTENSIONS.join(', ')}); skipped`); seen.add(real); continue; }
    // The rules are judged on the resolved path and on the requested path (the queue name): the
    // host matches a symlinked path on either path, so a rule that covers only the name the file
    // was asked by refuses here too.
    if (denyF(real) || denyF(file)) { warnings.push(`instruction file ${file} not carried: it is covered by a carried project deny rule; skipped`); seen.add(real); continue; }
    if (userDenyF(real) || userDenyF(file)) { warnings.push(`instruction file ${file} not carried: it is covered by a user deny rule; skipped`); seen.add(real); continue; }
    if (managedDenyF(real) || managedDenyF(file)) { warnings.push(`instruction file ${file} not carried: it is covered by a managed deny rule; skipped`); seen.add(real); continue; }
    if (askF(real) || askF(file)) { warnings.push(`instruction file ${file} not carried: it is covered by a carried project ask rule and the pre-read cannot confirm the read; skipped`); seen.add(real); continue; }
    if (userAskF(real) || userAskF(file)) { warnings.push(`instruction file ${file} not carried: it is covered by a user ask rule and the pre-read cannot confirm the read; skipped`); seen.add(real); continue; }
    if (managedAskF(real) || managedAskF(file)) { warnings.push(`instruction file ${file} not carried: it is covered by a managed ask rule and the pre-read cannot confirm the read; skipped`); seen.add(real); continue; }
    if ((!chain || !above) && !withinArea(real, area2)) { warnings.push(`instruction file ${file} not carried: it lies outside the task working directory and the config directory; skipped`); seen.add(real); continue; }
    // From here the file is settled for this run: every later reference to the same resolved path is
    // skipped without reopening it (one warning per path, one open per path), also when the budget
    // is already full or the read itself refuses the file (a NUL byte, a size over the per-file
    // limit).
    seen.add(real);
    if (total >= budget) { warnings.push(`instruction file ${file} not carried: the ${budget}-byte total limit of the carried instructions is full`); continue; }
    const text = readInstructionFile(real, warnings, id); // the validated target is opened, never the queue path
    if (text === null || !text.trim()) continue; // null: nothing to read; empty after the byte order mark: no section
    const section = instructionsText([{ file, text }]);
    const sectionBytes = Buffer.byteLength(section, 'utf8');
    const joinBytes = entries.length ? 1 : 0; // instructionsText joins the sections with a blank line: one byte more than the trailing newlines of the single sections
    if (total + joinBytes + sectionBytes > budget) { warnings.push(`instruction file ${file} not carried: its section is ${sectionBytes} bytes and the append would exceed the ${budget}-byte total limit${execveNote}`); continue; }
    entries.push({ file, text });
    total += joinBytes + sectionBytes;
    if (depth >= IMPORT_DEPTH) {
      for (const imp of instructionImports(text, dirname(real), home)) if (existsSync(imp)) beyondDepth.push(imp);
      continue;
    }
    for (const imp of instructionImports(text, dirname(real), home)) queue.push({ file: imp, depth: depth + 1, chain: false, above: false });
  }
  if (beyondDepth.length) warnings.push(`instruction imports beyond the import depth limit ${IMPORT_DEPTH}: ${beyondDepth.length} skipped (first: ${beyondDepth[0]})`);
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
  coveredByDeny,
  instructionImports,
  projectInstructions,
  instructionsText,
};
