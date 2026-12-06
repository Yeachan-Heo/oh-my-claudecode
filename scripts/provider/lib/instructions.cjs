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
// the start never fails on an instruction file. Whatever cannot be judged refuses (fail closed): an
// exception, a rule beyond its bounds, a path that cannot be resolved, opened or read, a predicate
// of the caller that fails; each refuses the one import it concerns with one line and never lets it
// through.

const { constants: fsConstants, existsSync, fstatSync, openSync, readSync, closeSync, readlinkSync, realpathSync, statSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, isAbsolute, join, posix: posixPath, resolve, win32: win32Path } = require('node:path');
const { canonicalPath, canonicalPattern, matchForms, pathWithin, physicalPath } = require('./pathform.cjs');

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
// covers the path when its pattern matches the path or a directory above it (the host judges the
// path and every ancestor directory, so a rule on a directory covers what lies below it) and letter
// case is no difference (the host matcher ignores it on every platform): /abs and //abs count from the root, ~/x from the home,
// ./x from the worker directory, a pattern without a separator matches at any depth. The pattern is
// compiled the way the host judges it at tool time: * (any run without a separator), ** (any run),
// ? (one character), a character class ([a-z], a leading ! or ^ negates it) and a brace group
// ({old,new}, nested groups allowed, alternatives separated by commas) match like their
// counterparts at tool time; \x is the literal x, every other character matches literally. A class
// or a group that never closes matches its own spelling only (like an unmatched glob character in
// gitignore), and a pattern with a class out of order ([z-a], which the host reads as never matching) covers nothing. The matching itself never recurses on the rule or on the path (an automaton simulated over the path, see matchesGlob), and everything else that can go wrong fails closed: an exception, a rule that is no text, a list that is no list, a rule or a judgement beyond its bounds all count as covered. A negated rule (a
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
// The bounds of the glob matching. A rule is data of a file the checkout may carry, so neither the
// time nor the memory of the judgement may depend on how the rule is written: the nesting of brace
// groups, the number of states one rule compiles to, the characters scanned while a rule is read and
// the steps one judgement takes are all capped, and a rule or a judgement that exceeds a cap throws
// GlobLimit, which coveredByDeny reads as covered (the import is refused, never let through).
const GLOB_BRACE_DEPTH = 64;
const GLOB_STATE_LIMIT = 200000;
const GLOB_SCAN_LIMIT = 4000000;
const GLOB_WORK_LIMIT = 8000000;
const GLOB_CACHE_LIMIT = 256;
class GlobLimit extends Error {}
// A character class that no regular expression can express (a range out of order, [z-a]): the host
// reads such a class as one that never matches, so the whole rule covers nothing; this is a defined
// reading, not a failure.
class GlobUnmatchable extends Error {}
const chargeScan = (ctx, size) => {
  ctx.scan += size;
  if (ctx.scan > GLOB_SCAN_LIMIT) throw new GlobLimit('glob rule too large to read');
};
// One character class, p[start] === '[': the content up to the closing bracket, a ] first in the
// content is a member, and a comma or a brace inside is a member too. A leading ! or ^ is read both
// ways: the host matches rules with the gitignore package, which takes the ! or ^ as a member (the
// class holds the ! or ^ and the rest), while the gitignore text negates; a deny rule covers more
// when in doubt, so the class of a leading ! or ^ is any single character without a separator (the
// union of both readings). Returns the regular-expression source and the index behind the closing
// bracket, or null when the class never closes.
const classAt = (p, start, ctx) => {
  const k = classScan(p, start);
  chargeScan(ctx, (k ? k.end : p.length) - start);
  return k;
};
const classScan = (p, start) => {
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
const braceAt = (p, start, ctx, depth) => {
  if (depth >= GLOB_BRACE_DEPTH) throw new GlobLimit('glob rule nests too many brace groups');
  const raw = [''];
  let nest = 0;
  let i = start + 1;
  for (; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') { raw[raw.length - 1] += c + (p[i + 1] === undefined ? '' : p[i + 1]); if (p[i + 1] !== undefined) i += 1; continue; }
    if (c === '[') {
      const k = classAt(p, i, ctx);
      if (k) { raw[raw.length - 1] += p.slice(i, k.end); i = k.end - 1; continue; }
    } else if (c === '{') nest += 1;
    else if (c === '}') {
      if (nest === 0) {
        chargeScan(ctx, i - start);
        const alts = raw.length > 1 ? raw.map((alt) => parseGlob(alt, ctx, depth + 1)) : [];
        alts.push(parseGlob(p.slice(start, i + 1), ctx, depth + 1, true));
        return { alts, end: i + 1 };
      }
      nest -= 1;
    } else if (c === ',' && nest === 0) { raw.push(''); continue; }
    raw[raw.length - 1] += c;
  }
  chargeScan(ctx, p.length - start);
  return null;
};
// A whole pattern, or one brace alternative of it, as a list of tokens: a character test (a
// literal, ? or a class), * (a run without a separator), ** (any run), **/ (any number of whole
// directories) and a brace group; everything else is literal. Runs of wildcards that read the same
// as one are merged while the list is built (** after or before * is **, **/ twice is **/ once).
// A class that no regular expression can express throws GlobUnmatchable (the rule covers nothing,
// as the host reads it), and a rule that exceeds a bound throws GlobLimit. With `literal` the
// braces are plain characters (the host reading of a group). The recursion goes only as deep as the
// brace groups nest, which GLOB_BRACE_DEPTH caps.
const parseGlob = (p, ctx, depth, literal = false) => {
  const tokens = [];
  const push = (token) => {
    ctx.size += 1;
    if (ctx.size > GLOB_STATE_LIMIT) throw new GlobLimit('glob rule too large to compile');
    const last = tokens[tokens.length - 1];
    if (last) {
      const run = (kind) => kind === 'star' || kind === 'any';
      if (run(token.kind) && run(last.kind)) { if (token.kind === 'any') tokens[tokens.length - 1] = token; return; }
      if (token.kind === 'dirs' && last.kind === 'dirs') return;
    }
    tokens.push(token);
  };
  const char = (source) => {
    let re = ctx.classes.get(source);
    if (!re) {
      try { re = new RegExp(`^${source}$`, 'i'); } catch { throw new GlobUnmatchable('class out of order'); }
      ctx.classes.set(source, re);
    }
    push({ kind: 'char', re });
  };
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') { i += 1; if (i < p.length) char(escapeLiteral(p[i])); continue; }
    if (p.startsWith('**/', i)) { push({ kind: 'dirs' }); i += 2; continue; }
    if (p.startsWith('**', i)) { push({ kind: 'any' }); i += 1; continue; }
    if (c === '*') { push({ kind: 'star' }); continue; }
    if (c === '?') { char('[^/]'); continue; }
    if (c === '[') { const k = classAt(p, i, ctx); if (k) { char(k.source); i = k.end - 1; } else char('\\['); continue; }
    if (c === '{' && !literal) { const k = braceAt(p, i, ctx, depth); if (k) { push({ kind: 'brace', alts: k.alts }); i = k.end - 1; } else char('\\{'); continue; }
    char(escapeLiteral(c));
  }
  return tokens;
};
// The states of the matcher. A rule compiles to a flat automaton, built from the end of the rule
// backwards so every state knows the state that follows it: a character test, a run without a
// separator (STAR: stays on while the character is no separator), an any run (ANY: stays on),
// a directory run (DIRS_S and DIRS_W: S may leave to what follows at once and, on a separator, stays
// at S, on any other character goes to W, which skips the rest of its directory name and returns to
// S behind the next separator), a split into the alternatives of a brace group, and the end.
const G_CHAR = 0;
const G_STAR = 1;
const G_ANY = 2;
const G_DIRS_S = 3;
const G_DIRS_W = 4;
const G_SPLIT = 5;
const G_END = 6;
const compileGlob = (pattern) => {
  const ctx = { size: 0, scan: 0, classes: new Map() };
  const tokens = parseGlob(pattern, ctx, 0);
  const kinds = [];
  const arg = [];
  const out = [];
  const add = (kind, a, o) => { kinds.push(kind); arg.push(a); out.push(o); return kinds.length - 1; };
  const build = (list, follow) => {
    let next = follow;
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i];
      if (t.kind === 'char') next = add(G_CHAR, t.re, next);
      else if (t.kind === 'star') next = add(G_STAR, null, next);
      else if (t.kind === 'any') next = add(G_ANY, null, next);
      else if (t.kind === 'dirs') {
        const s = add(G_DIRS_S, null, next);
        const w = add(G_DIRS_W, s, -1);
        arg[s] = w;
        next = s;
      } else next = add(G_SPLIT, t.alts.map((alt) => build(alt, next)), -1);
    }
    return next;
  };
  const start = build(tokens, add(G_END, null, -1));
  const n = kinds.length;
  return { kinds, arg, out, start, scratch: { a: new Int32Array(n), b: new Int32Array(n), mark: new Int32Array(n), stack: new Int32Array(n), stamp: 0 } };
};
// Whether the whole of `text` matches the compiled rule. The automaton is simulated over the text
// with the set of states it can be in: one pass over the text, no backtracking and no recursion, so
// the steps are at most the states of the rule times the characters of the text however the rule is
// written (a stack of nested calls overflowed on a rule of thousands of stars, and a regular
// expression with one nested group per **/ backtracked exponentially). `work.left` is the shared
// budget of the steps of one judgement; running out of it throws GlobLimit. With `directories` the
// rule also matches when it names a directory above the text: every directory above a path is a
// prefix of it that ends before a separator (the file-system root excluded, a run of separators
// alone is no directory), so one pass over the text answers for the text and for all of them.
const matchesGlob = (prog, text, work, directories = false) => {
  const { kinds, arg, out, start } = prog;
  const sc = prog.scratch;
  const mark = sc.mark;
  const stack = sc.stack;
  let cur = sc.a;
  let nxt = sc.b;
  let stamp = 0;
  const fresh = () => { sc.stamp += 1; if (sc.stamp > 0x3fffffff) { mark.fill(0); sc.stamp = 1; } stamp = sc.stamp; };
  // Adds state s0 and every state reachable from it without consuming a character.
  const close = (s0, list, count) => {
    let sp = 0;
    if (mark[s0] !== stamp) { mark[s0] = stamp; stack[sp++] = s0; }
    while (sp > 0) {
      const s = stack[--sp];
      list[count++] = s;
      const kind = kinds[s];
      if (kind === G_SPLIT) {
        for (const o of arg[s]) if (mark[o] !== stamp) { mark[o] = stamp; stack[sp++] = o; }
      } else if (kind === G_STAR || kind === G_ANY || kind === G_DIRS_S) {
        const o = out[s];
        if (mark[o] !== stamp) { mark[o] = stamp; stack[sp++] = o; }
      }
    }
    return count;
  };
  const atEnd = (list, size) => { for (let j = 0; j < size; j++) if (kinds[list[j]] === G_END) return true; return false; };
  fresh();
  let count = close(start, cur, 0);
  let named = false; // a character that is no separator has been read
  for (let i = 0; i < text.length && count > 0; i++) {
    work.left -= count;
    if (work.left < 0) throw new GlobLimit('glob judgement exceeded its step budget');
    const c = text[i];
    const separator = c === '/';
    if (directories && separator && named && atEnd(cur, count)) return true; // the part before this separator is a directory the rule names
    if (!separator) named = true;
    fresh();
    let m = 0;
    for (let j = 0; j < count; j++) {
      const s = cur[j];
      const kind = kinds[s];
      if (kind === G_CHAR) { if (arg[s].test(c)) m = close(out[s], nxt, m); }
      else if (kind === G_STAR) { if (!separator) m = close(s, nxt, m); }
      else if (kind === G_ANY) m = close(s, nxt, m);
      else if (kind === G_DIRS_S) m = close(separator ? s : arg[s], nxt, m);
      else if (kind === G_DIRS_W) m = close(separator ? arg[s] : s, nxt, m);
    }
    const swap = cur; cur = nxt; nxt = swap;
    count = m;
  }
  return atEnd(cur, count);
};
// The compiled rules, by pattern text: a rule is read once however many candidates are judged
// against it (a failed reading is remembered too). The cache is small and starts over when full.
const globCache = new Map();
const globFor = (pattern) => {
  let entry = globCache.get(pattern);
  if (!entry) {
    try { entry = { prog: compileGlob(pattern) }; } catch (error) { entry = { error }; }
    if (globCache.size >= GLOB_CACHE_LIMIT) globCache.clear();
    globCache.set(pattern, entry);
  }
  if (entry.error) throw entry.error;
  return entry.prog;
};
// Fail closed: whatever goes wrong while a path is judged against the rules (an exception, a rule
// that is not text or not a list, a rule that cannot be read within the bounds of the glob matching,
// a step budget that runs out) the path counts as covered, so the import is refused and never read.
function coveredByDeny(path, deny, options) {
  try { return judgeAgainstRules(path, deny, options || {}); } catch { return true; }
}
function judgeAgainstRules(path, deny, { home, platform = process.platform }) {
  if (!Array.isArray(deny)) return true; // a list that is not there as a list cannot be judged
  // The path and the patterns are brought to one spelling before they meet (pathform.cjs): on
  // Windows the judged path is a backslash path with a drive letter and the carried rules are
  // slash-spelled //C:/repo/** forms, so both go through the canonical form, and the letter case
  // is no difference there. The host judges a path through the ignore package, which also asks
  // for every ancestor directory of the path (a rule that names a directory covers what lies below
  // it, a rule on private/* covers private/sub/notes.md) and which ignores letter case on every
  // platform, so the judged forms are the path and each of its ancestor directories (the
  // file-system root excluded) and the patterns are compiled case-insensitively.
  const forms = matchForms(path, platform);
  const anchored = (spec) => {
    if (spec.startsWith('//')) {
      // The host drops one of the two slashes, cuts a trailing /** and then reads the rest as a
      // gitignore pattern: with no separator left it names a directory (or a file) at any depth,
      // so Read(//secrets/**) covers every secrets directory below the root (Windows spells its
      // drive roots another way and keeps the anchored reading).
      const rest = spec.slice(2);
      const core = (rest.endsWith('/**') ? rest.slice(0, -3) : rest).replace(/\/+$/, '');
      if (platform !== 'win32' && core !== '' && !core.includes('/')) return { pattern: `/**/${rest}`, home: false };
      return { pattern: spec.slice(1), home: false };
    }
    if (spec.startsWith('/')) return { pattern: spec, home: false };
    if (spec.startsWith('~/')) return { pattern: posixPath.join(canonicalPath(home || homedir(), platform), spec.slice(1)), home: false };
    return null;
  };
  const work = { left: GLOB_WORK_LIMIT }; // one budget of steps for the whole judgement
  let covered = false;
  for (const rule of deny) {
    if (typeof rule !== 'string') { covered = true; continue; } // a rule that is no text cannot be judged
    const bare = rule.trim();
    if (WHOLE_TOOL_RULES.has(bare) || WHOLE_READ_STAR.test(bare)) { covered = true; continue; } // a bare Read (or Read(*)) covers every path
    const m = /^Read\(([\s\S]*)\)$/.exec(bare);
    if (!m) {
      if (/^Read\s*\(/.test(bare)) covered = true; // a Read rule that does not parse (an unclosed parenthesis) cannot be judged
      continue; // the rule of another tool
    }
    let negated = false;
    let matched = false;
    try {
      let spec = canonicalPattern(m[1].trim(), platform);
      negated = spec.startsWith('!') ? (spec = spec.slice(1), true) : false;
      const a = anchored(spec);
      if (!a) continue; // a relative pattern without an anchor is not judged here (the carried list anchors it, the rest is not a path rule)
      // The host cuts a trailing /** before it matches, so X/** names X itself as well.
      const patterns = a.pattern.length > 3 && a.pattern.endsWith('/**') ? [a.pattern, a.pattern.slice(0, -3)] : [a.pattern];
      matched = patterns.some((p) => { const prog = globFor(p); return forms.some((form) => matchesGlob(prog, form, work, true)); });
    } catch (error) {
      matched = !(error instanceof GlobUnmatchable); // a class the host reads as never matching covers nothing; every other failure covers
    }
    if (matched && !negated) covered = true; // a negated rule carves nothing out of the anchored rules of the list
  }
  return covered;
}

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
// The inline reading of the same lexer, ported the same way: the grammar of the inline rules of
// marked 16.4.2 (gfm off) composed the way the library composes it (the rules below equal the
// library rules source for source), and the tokenizer methods for escape, tag, link, reflink and
// nolink, em and strong, code span, line break, autolink and text in the order of the library with
// the same state (the text a token keeps, the text token that absorbs its neighbor, the character
// before an emphasis run). The host scans the text of every inline token of type text, each on its
// own (an import token needs a start of text or a white space in front of it, so the start of a
// text token counts: `**@a.md**` and a text after a code span or a tag are imports, `\@a.md` is
// not), and skips the code span, escape, html, break and image or link destinations. What these
// tokens are, and so what stays hidden, is decided by the library rules here too: a backslash
// before a backtick makes it a literal one, a span closes on a run of its own length only, a tag
// or a link destination hides what it holds.
// Divides the square of the text length charged for a candidate link (see miInlineTokens).
const MI_LINK_DIVISOR = 256;
// The expressions below are spelled as the library spells them, so that the port stays easy to
// compare with its source line for line.
/* eslint-disable no-useless-escape, no-control-regex */
const miEdit = (regex, flags = '') => {
  let source = typeof regex === 'string' ? regex : regex.source;
  const obj = {
    replace: (name, val) => { source = source.replace(name, (typeof val === 'string' ? val : val.source).replace(/(^|[^\[])\^/g, '$1')); return obj; },
    get: () => new RegExp(source, flags),
  };
  return obj;
};
const MI_PUNCT = /[\p{P}\p{S}]/u;
const MI_PUNCT_SPACE = /[\s\p{P}\p{S}]/u;
const MI_NOT_PUNCT_SPACE = /[^\s\p{P}\p{S}]/u;
const MI_BLOCK_LABEL = /(?!\s*\])(?:\\[\s\S]|[^\[\]\\])+/;
const MI_INLINE_LABEL = /(?:\[(?:\\[\s\S]|[^\[\]\\])*\]|\\[\s\S]|`+[^`]*?`+(?!`)|[^\[\]\\`])*?/;
const MI_COMMENT = miEdit(/<!--(?:-?>|[\s\S]*?(?:-->|$))/).replace('(?:-->|$)', '-->').get();
const MI_REFLINK = miEdit(/^!?\[(label)\]\[(ref)\]/).replace('label', MI_INLINE_LABEL).replace('ref', MI_BLOCK_LABEL).get();
const MI_NOLINK = miEdit(/^!?\[(ref)\](?:\[\])?/).replace('ref', MI_BLOCK_LABEL).get();
const MI_EM_LDELIM = /^(?:\*+(?:((?!\*)punct)|[^\s*]))|^_+(?:((?!_)punct)|([^\s_]))/;
const MI_EM_RDELIM_AST = '^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)'
  + '|[^*]+(?=[^*])'
  + '|(?!\\*)punct(\\*+)(?=[\\s]|$)'
  + '|notPunctSpace(\\*+)(?!\\*)(?=punctSpace|$)'
  + '|(?!\\*)punctSpace(\\*+)(?=notPunctSpace)'
  + '|[\\s](\\*+)(?!\\*)(?=punct)'
  + '|(?!\\*)punct(\\*+)(?!\\*)(?=punct)'
  + '|notPunctSpace(\\*+)(?=notPunctSpace)';
const MI = {
  escape: /^\\([!"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])/,
  code: /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/,
  br: /^( {2,}|\\)\n(?!\s*$)/,
  text: /^(`+|[^`])(?:(?= {2,}\n)|[\s\S]*?(?:(?=[\\<!\[`*_]|\b_|$)|[^ ](?= {2,}\n)))/,
  punctuation: miEdit(/^((?![*_])punctSpace)/, 'u').replace(/punctSpace/g, MI_PUNCT_SPACE).get(),
  blockSkip: miEdit(/link|precode-code|html/, 'g')
    .replace('link', /\[(?:[^\[\]`]|(?<a>`+)[^`]+\k<a>(?!`))*?\]\((?:\\[\s\S]|[^\\\(\)]|\((?:\\[\s\S]|[^\\\(\)])*\))*\)/)
    .replace('precode-', '(?<!`)()')
    .replace('code', /(?<b>`+)[^`]+\k<b>(?!`)/)
    .replace('html', /<(?! )[^<>]*?>/)
    .get(),
  emStrongLDelim: miEdit(MI_EM_LDELIM, 'u').replace(/punct/g, MI_PUNCT).get(),
  emStrongRDelimAst: miEdit(MI_EM_RDELIM_AST, 'gu')
    .replace(/notPunctSpace/g, MI_NOT_PUNCT_SPACE)
    .replace(/punctSpace/g, MI_PUNCT_SPACE)
    .replace(/punct/g, MI_PUNCT)
    .get(),
  emStrongRDelimUnd: miEdit('^[^_*]*?\\*\\*[^_*]*?_[^_*]*?(?=\\*\\*)'
    + '|[^_]+(?=[^_])'
    + '|(?!_)punct(_+)(?=[\\s]|$)'
    + '|notPunctSpace(_+)(?!_)(?=punctSpace|$)'
    + '|(?!_)punctSpace(_+)(?=notPunctSpace)'
    + '|[\\s](_+)(?!_)(?=punct)'
    + '|(?!_)punct(_+)(?!_)(?=punct)', 'gu')
    .replace(/notPunctSpace/g, MI_NOT_PUNCT_SPACE)
    .replace(/punctSpace/g, MI_PUNCT_SPACE)
    .replace(/punct/g, MI_PUNCT)
    .get(),
  anyPunctuation: miEdit(/\\(punct)/, 'gu').replace(/punct/g, MI_PUNCT).get(),
  autolink: miEdit(/^<(scheme:[^\s\x00-\x1f<>]*|email)>/)
    .replace('scheme', /[a-zA-Z][a-zA-Z0-9+.-]{1,31}/)
    .replace('email', /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+(@)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+(?![-_])/)
    .get(),
  tag: miEdit('^comment'
    + '|^</[a-zA-Z][\\w:-]*\\s*>'
    + '|^<[a-zA-Z][\\w-]*(?:attribute)*?\\s*/?>'
    + '|^<\\?[\\s\\S]*?\\?>'
    + '|^<![a-zA-Z]+\\s[\\s\\S]*?>'
    + '|^<!\\[CDATA\\[[\\s\\S]*?\\]\\]>')
    .replace('comment', MI_COMMENT)
    .replace('attribute', /\s+[a-zA-Z:_][\w.:-]*(?:\s*=\s*"[^"]*"|\s*=\s*'[^']*'|\s*=\s*[^\s"'=<>`]+)?/)
    .get(),
  link: miEdit(/^!?\[(label)\]\(\s*(href)(?:(?:[ \t]*(?:\n[ \t]*)?)(title))?\s*\)/)
    .replace('label', MI_INLINE_LABEL)
    .replace('href', /<(?:\\.|[^\n<>\\])+>|[^ \t\n\x00-\x1f]*/)
    .replace('title', /"(?:\\"?|[^"\\])*"|'(?:\\'?|[^'\\])*'|\((?:\\\)?|[^)\\])*\)/)
    .get(),
  reflink: MI_REFLINK,
  nolink: MI_NOLINK,
  reflinkSearch: miEdit('reflink|nolink(?!\\()', 'g').replace('reflink', MI_REFLINK).replace('nolink', MI_NOLINK).get(),
};
/* eslint-enable no-useless-escape, no-control-regex */
// The index of the bracket that closes the group opened before `str`, -1 when the text has no
// closing bracket, -2 when it has more opening ones than closing ones (findClosingBracket).
const miClosingParen = (str) => {
  if (str.indexOf(')') === -1) return -1;
  let level = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '\\') i += 1;
    else if (str[i] === '(') level += 1;
    else if (str[i] === ')') {
      level -= 1;
      if (level < 0) return i;
    }
  }
  return level > 0 ? -2 : -1;
};
// The text the em and strong rules look at: the reflinks of the document, the escaped characters
// and the links, code spans and tags are replaced by filler of the same length (an astral character
// behind a backslash makes the filler one unit shorter and the host search resumes one unit late;
// the lastIndex of the loop below does the same). Each pass reads the text once.
function miMask(src, links) {
  let masked = src;
  if (links.size > 0) {
    const re = MI.reflinkSearch;
    re.lastIndex = 0;
    let out = '';
    let copied = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      if (links.has(m[0].slice(m[0].lastIndexOf('[') + 1, -1))) {
        out += `${masked.slice(copied, m.index)}[${'a'.repeat(m[0].length - 2)}]`;
        copied = m.index + m[0].length;
      }
    }
    masked = out + masked.slice(copied);
  }
  let re = MI.anyPunctuation;
  re.lastIndex = 0;
  let out = '';
  let copied = 0;
  let m;
  while ((m = re.exec(masked)) !== null) {
    out += `${masked.slice(copied, m.index)}++`;
    copied = m.index + m[0].length;
    re.lastIndex = m.index + 2 * m[0].length - 2;
  }
  masked = out + masked.slice(copied);
  re = MI.blockSkip;
  re.lastIndex = 0;
  out = '';
  copied = 0;
  while ((m = re.exec(masked)) !== null) {
    const offset = m[2] ? m[2].length : 0;
    out += `${masked.slice(copied, m.index + offset)}[${'a'.repeat(m[0].length - offset - 2)}]`;
    copied = re.lastIndex;
  }
  return out + masked.slice(copied);
}
// The em or strong token that starts `src`, or undefined (the emStrong method of the library).
function miEmStrong(src, masked, prevChar, state) {
  let match = MI.emStrongLDelim.exec(src);
  if (!match) return undefined;
  if (match[3] && /[\p{L}\p{N}]/u.test(prevChar)) return undefined; // _ cannot sit between two alphanumerics
  const nextChar = match[1] || match[2] || '';
  if (nextChar && prevChar && !MI.punctuation.exec(prevChar)) return undefined;
  const lLength = [...match[0]].length - 1;
  let delimTotal = lLength;
  let midDelimTotal = 0;
  const endReg = match[0][0] === '*' ? MI.emStrongRDelimAst : MI.emStrongRDelimUnd;
  endReg.lastIndex = 0;
  const tail = masked.slice(-1 * src.length + lLength);
  while ((match = endReg.exec(tail)) != null) {
    const rDelim = match[1] || match[2] || match[3] || match[4] || match[5] || match[6];
    if (!rDelim) continue; // a single * in __abc*abc__
    let rLength = [...rDelim].length;
    if (match[3] || match[4]) { // another left delimiter
      delimTotal += rLength;
      continue;
    } else if (match[5] || match[6]) { // a left or a right delimiter
      if (lLength % 3 && !((lLength + rLength) % 3)) {
        midDelimTotal += rLength;
        continue;
      }
    }
    delimTotal -= rLength;
    if (delimTotal > 0) continue;
    rLength = Math.min(rLength, rLength + delimTotal + midDelimTotal);
    const lastCharLength = [...match[0]][0].length;
    const raw = src.slice(0, lLength + match.index + lastCharLength + rLength);
    if (Math.min(lLength, rLength) % 2) return { type: 'em', raw, tokens: miInlineTokens(raw.slice(1, -1), [], state) };
    return { type: 'strong', raw, tokens: miInlineTokens(raw.slice(2, -2), [], state) };
  }
  return undefined;
}
// The link or image token that starts `src` (the link method of the library): the label is read
// again as inline text, the destination and the title are not text.
function miLink(src, state) {
  const cap = MI.link.exec(src);
  if (!cap) return undefined;
  const trimmedUrl = cap[2].trim();
  if (/^</.test(trimmedUrl)) {
    if (!/>$/.test(trimmedUrl)) return undefined; // commonmark requires matching angle brackets
    const rtrimSlash = mdRtrim(trimmedUrl.slice(0, -1), '\\');
    if ((trimmedUrl.length - rtrimSlash.length) % 2 === 0) return undefined; // the closing bracket cannot be escaped
  } else {
    const lastParenIndex = miClosingParen(cap[2]);
    if (lastParenIndex === -2) return undefined; // more open parentheses than closed ones
    if (lastParenIndex > -1) {
      const start = cap[0].indexOf('!') === 0 ? 5 : 4;
      cap[0] = cap[0].substring(0, start + cap[1].length + lastParenIndex).trim();
    }
  }
  return miOutputLink(cap, state);
}
// A link or an image token over the match `cap` (outputLink of the library).
function miOutputLink(cap, state) {
  return { type: cap[0].charAt(0) === '!' ? 'image' : 'link', raw: cap[0], tokens: miInlineTokens(cap[1].replace(/\\([[\]])/g, '$1'), [], state) };
}
// The reflink, nolink or plain bracket that starts `src` (the reflink method of the library): a
// label without a definition is the single character that opens it, taken as text.
function miReflink(src, state) {
  const cap = MI.reflink.exec(src) || MI.nolink.exec(src);
  if (!cap) return undefined;
  const linkString = (cap[2] || cap[1]).replace(/\s+/g, ' ');
  if (!state.links.has(linkString.toLowerCase())) {
    const text = cap[0].charAt(0);
    return { type: 'text', raw: text, text };
  }
  return miOutputLink(cap, state);
}
// The inline tokens of `src` appended to `tokens`, `state` the block reading (the definitions of
// the document, the depth and the work). Past the depth limit or the work budget the rest is left
// unread and `state.unread` says so; every attempt that can read on to the end of the text is
// charged the length of the text, so the work of a text of many openers stays bounded.
function miInlineTokens(src, tokens, state) {
  if (state.depth >= MD_DEPTH_LIMIT) { state.unread = true; return tokens; }
  if (!mdCharge(state, src.length)) return tokens;
  state.depth += 1;
  try {
    return miRead(src, tokens, state);
  } finally { state.depth -= 1; }
}
function miRead(src, tokens, state) {
  const masked = miMask(src, state.links);
  let keepPrevChar = false;
  let prevChar = '';
  const push = (token) => {
    src = src.substring(token.raw.length);
    tokens.push(token);
  };
  while (src) {
    if (!keepPrevChar) prevChar = '';
    keepPrevChar = false;
    const first = src[0];
    if (first === '[' || first === '!' || first === '<' || first === '`' || first === '*' || first === '_') {
      // An attempt may read on to the end of the text, and the destination and title of a link
      // are searched from every shorter end of the destination (the square of the text in the
      // worst case), so a candidate link is charged for that.
      const link = (first === '[' || first === '!') && src.includes('](');
      if (!mdCharge(state, link ? Math.ceil((src.length * src.length) / MI_LINK_DIVISOR) + src.length : src.length)) break;
    }
    let cap;
    let token;
    if ((cap = MI.escape.exec(src))) { push({ type: 'escape', raw: cap[0] }); continue; }
    if ((cap = MI.tag.exec(src))) { push({ type: 'html', raw: cap[0] }); continue; }
    if ((token = miLink(src, state))) { push(token); continue; }
    if ((token = miReflink(src, state))) {
      src = src.substring(token.raw.length);
      const last = tokens.at(-1);
      if (token.type === 'text' && last && last.type === 'text') last.text += token.text;
      else tokens.push(token);
      continue;
    }
    if ((token = miEmStrong(src, masked, prevChar, state))) { push(token); continue; }
    if ((cap = MI.code.exec(src))) { push({ type: 'codespan', raw: cap[0] }); continue; }
    if ((cap = MI.br.exec(src))) { push({ type: 'br', raw: cap[0] }); continue; }
    if ((cap = MI.autolink.exec(src))) { push({ type: 'link', raw: cap[0], tokens: [{ type: 'text', text: cap[1] }] }); continue; }
    cap = MI.text.exec(src);
    src = src.substring(cap[0].length);
    if (cap[0].slice(-1) !== '_') prevChar = cap[0].slice(-1); // the character before a run of underscores
    keepPrevChar = true;
    const last = tokens.at(-1);
    if (last && last.type === 'text') last.text += cap[0];
    else tokens.push({ type: 'text', raw: cap[0], text: cap[0] });
  }
  return tokens;
}
// The text of every text token of an inline token list, nested tokens (emphasis, link and image
// labels) in their place.
function miTexts(tokens, out) {
  for (const token of tokens) {
    if (token.type === 'text') out.push(token.text);
    if (token.tokens) miTexts(token.tokens, out);
  }
  return out;
}
// The text the host scans for imports, one string per inline text token, in the order of the
// document. A paragraph and a heading are scanned through their inline tokens; a text token of a
// list item is scanned as it stands as well (the host scans the text of a text token, then its
// inline tokens).
function scannedTexts(tokens, out, state) {
  for (const token of tokens) {
    if (token.type === 'text' || token.type === 'paragraph' || token.type === 'heading') {
      if (token.type === 'text') out.push(token.text);
      miTexts(miInlineTokens(token.text, [], state), out);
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
  const state = { top: true, depth: 0, links: new Set(), work: MD_WORK_FACTOR * source.length + MD_WORK_FLOOR, unread: false };
  const tokens = mdBlocks(source, [], state);
  const texts = scannedTexts(tokens, [], state);
  if (state.unread && notes) notes.push('a part of it lies beyond the nesting or work limit of the Markdown reading and was not read for imports');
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
    if (notes) notes.push('its Markdown structure could not be read, so no import was taken from it');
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
  // Every candidate path text is judged once, before any disk work: a text already queued (or already
  // counted beyond the depth limit) stands for the same file, so a file that repeats one import many
  // times costs one candidate, not one existence check and one path resolution per repeat. The host
  // keeps the same set of the paths it has visited and has no other limit on the number of imports.
  // The queue is ordered by depth, so the first occurrence of a text is the shallowest one.
  const queued = new Set();
  const enqueue = (file, depth, chain, above) => {
    if (queued.has(file)) return false;
    queued.add(file);
    queue.push({ file, depth, chain, above });
    return true;
  };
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
  const realCwd = physicalPath(cwd);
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
  // The imports of one file; a part of the file the reading could not take in (past its nesting or
  // work limit, or a failed reading) is one warning line with the path, never silent.
  const importsOf = (file, text, real) => {
    const notes = [];
    const found = instructionImports(text, dirname(real), home, undefined, notes);
    for (const note of notes) warnings.push(`instruction file ${file}: ${note}`);
    return found;
  };
  // A rule predicate of the caller is judged inside a guard: no predicate means no rule of that
  // source (false); a value that is not a function cannot be judged and covers every path; a
  // predicate that throws, or answers with anything the guard cannot read as a plain yes or no,
  // covers the path too. The import is refused, never read.
  const guard = (fn) => {
    if (fn === null || fn === undefined) return () => false;
    if (typeof fn !== 'function') return () => true;
    return (p) => { try { return fn(p) !== false; } catch { return true; } }; // only a plain false lets the path pass
  };
  const denyF = guard(denyFn);
  const askF = guard(askFn);
  const userDenyF = guard(userDenyFn);
  const userAskF = guard(userAskFn);
  const managedDenyF = guard(managedDenyFn);
  const managedAskF = guard(managedAskFn);
  // The chain walks the physical working directory (realCwd), like the host: a working directory
  // named through a link must not carry the instruction files of the ancestors of the link.
  for (const dir of chainDirectories(realCwd).reverse()) { // root first, like the host lists the files it loads
    for (const name of INSTRUCTION_NAMES) enqueue(join(dir, name), 0, true, aboveTask(dir));
  }
  let total = 0; // bytes of UTF-8 of the sections carried so far, against the budget
  const beyondDepth = []; // the import targets beyond the depth limit, summarized in one line
  for (let i = 0; i < queue.length; i++) {
    const { file, depth, chain, above } = queue[i];
    let real = null;
    try {
      if (!existsSync(file)) continue; // a missing file: silently, like the host (no refusal line for what is not there)
      real = realpathSync(file);
    } catch (e) {
      // A file that exists but cannot be resolved is not judged on a guessed path: it is refused.
      warnings.push(`instruction file ${file} cannot be resolved (${(e && e.code) || 'error'}); skipped`);
      continue;
    }
    let text = null;
    try {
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
      const read = readInstructionFile(real, warnings, id); // the validated target is opened, never the queue path
      if (read === null || !read.trim()) continue; // null: nothing to read; empty after the byte order mark: no section
      const section = instructionsText([{ file, text: read }]);
      const sectionBytes = Buffer.byteLength(section, 'utf8');
      const joinBytes = entries.length ? 1 : 0; // instructionsText joins the sections with a blank line: one byte more than the trailing newlines of the single sections
      if (total + joinBytes + sectionBytes > budget) { warnings.push(`instruction file ${file} not carried: its section is ${sectionBytes} bytes and the append would exceed the ${budget}-byte total limit${execveNote}`); continue; }
      entries.push({ file, text: read });
      total += joinBytes + sectionBytes;
      text = read;
    } catch (e) {
      // Any failure while the file is judged, opened or read (a matcher that gave up, a read error, a
      // resource limit) refuses this file and leaves the rest of the run alone.
      warnings.push(`instruction file ${file} could not be judged (${(e && e.code) || 'error'}); not carried`);
      seen.add(real);
      continue;
    }
    if (text === null) continue;
    let found = [];
    try { found = importsOf(file, text, real); } catch (e) {
      // The imports of a carried file that cannot be read are not followed.
      warnings.push(`instruction file ${file}: its imports could not be read (${(e && e.code) || 'error'}), so none was taken from it`);
    }
    if (depth >= IMPORT_DEPTH) {
      try {
        for (const imp of found) if (!queued.has(imp) && queued.add(imp) && existsSync(imp)) beyondDepth.push(imp);
      } catch (e) {
        warnings.push(`instruction file ${file}: its imports beyond the depth limit could not be counted (${(e && e.code) || 'error'}); none was followed`);
      }
      continue;
    }
    for (const imp of found) enqueue(imp, depth + 1, false, false);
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
