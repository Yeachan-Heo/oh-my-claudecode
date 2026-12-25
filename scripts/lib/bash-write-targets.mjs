// Write targets of a Bash command: the paths that the command writes, deletes, moves, re-owns, extracts into or recreates. The
// scanner reads the tokens of tokenizeBash and walks every simple command of a list (; && || | |& & newline), ( ) { } $( ) ` ` <( ),
// bash -c and sh -c (any shell, -lc too), eval with literal arguments, a script given to a shell as here-document or here-string,
// ssh with a remote command, and the wrappers of shell-wrappers.mjs. Covered: redirects, tee, dd of=, cp, install, ln, rsync, mv,
// rm and the other operand commands, sed -i, perl -i, find -delete and find -exec, tar and unzip extraction, mkfs and partition
// tools, awk -i inplace, ed, ex and red.
//
// What counts as a target is the judge's decision, not the scanner's. The /dev guard (dev-guard.mjs) passes a judge that keeps only
// the paths under /dev, followed through symbolic links; anyPathJudge keeps every path the command names, read from the working
// directory (the TDD guard uses it). The walk is the same for both: a finding is the next path the judge keeps, in command order.
//
// Known limits of anyPathJudge (the TDD guard, which keeps every path and then reads its extension): a copy, move, install, link or rsync into a
// directory reports the directory, find -exec and find -delete report the start directory, a tar or unzip member reports the directory it
// extracts into, and xargs reads only the first argument of the feeder before it. The guard refuses none of these writes to a source file.
// A relative path needs a working directory of the hook: an absolute POSIX path or a drive-letter path (C:\dir, C:/dir). A drive-letter path is kept in
// its Windows form; a Git Bash path (/c/dir) is read as a POSIX path and is not mapped to a drive.
//
// Not resolved (known limits, for both judges): variables and command substitutions inside the path, CDPATH, a cd later in the body
// of a condition or loop than its first command or on the line after elif, a cd run by env, nice, timeout or command time,
// scripts read from a file, interpreters (python -c ...), unknown wrappers, a script piped into a shell, wildcards, braces, ANSI-C
// escapes and tildes in the path, a here-document for sudo -i, sudo -s and su, coproc NAME { ...; }, a filter between a feeder and
// xargs, abbreviated long options of the wrappers with a value in the next word,
// tar --transform, --xform, bsdtar -s, --one-top-level, tar --exclude with a wildcard or naming a directory and any bsdtar --exclude,
// the commands of tar --rsh-command and --rmt-command (remote archives), wildcard or listed (-T) archive members, commands that are not
// listed (mdadm, ...).

import { lstatSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { tokenizeBash } from './shell-parse.mjs';
import { envSplitText } from './shell-options.mjs';
import { DEV_WRAPPERS, wrapperTakesValue } from './shell-wrappers.mjs';

const MAX_WRITE_DEPTH = 6; // nested bash -c, eval, ssh, here-documents and find -exec
const WRITE_SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh', 'ash']);
const WRITE_FEEDERS = new Set(['echo', 'printf', 'ls', 'find', 'readlink', 'realpath']); // commands whose arguments become the input of the next command in a pipe (xargs)
const FIND_REFERENCE = /^-(?:newer|anewer|cnewer|samefile|newer[acmBt][acmBt])$/; // find tests whose argument is a file to compare with, not a file found
const WRITE_REMOVES = new Set(['rm', 'unlink', 'rmdir']); // commands that remove their operands: kind 'removed', which leaves no content to write
const CRYPTSETUP_READ = new Set(['isLuks', 'luksDump', 'luksHeaderBackup', 'status', 'benchmark', 'tcryptDump', 'bitlkDump', 'fvault2Dump']); // the actions that only read a device (luksHeaderBackup writes only its --header-backup-file, which is checked; luksUUID reads too, without --uuid)
// A key source (random bytes and stdin) is exempt only at the key position of cryptsetup: the operand after the device, only in CRYPTSETUP_KEY_FILE_ACTIONS; the device itself is never exempt.
const CRYPTSETUP_KEY_SOURCE = new Set(['/dev/urandom', '/dev/random', '/dev/stdin']);
// The actions whose operand after the device is a key file; no other action has a key position.
const CRYPTSETUP_KEY_FILE_ACTIONS = new Set(['luksFormat', 'luksAddKey', 'luksRemoveKey', 'luksChangeKey']);

// The wrappers the scanner reads: DEV_WRAPPERS, and flock and runuser, whose -c TEXT is a shell text read as eval. They are not in DEV_WRAPPERS, which the
// role and verify guards unwrap too (unwrapCommand without a table), so the verdicts of those guards do not change with them.
const WRITE_WRAPPERS = {
  ...DEV_WRAPPERS,
  flock: { val: ['-E', '--conflict-exit-code', '-w', '--timeout', '--wait'], skip: 1, text: ['-c', '--command'] }, // flock [OPTION] FILE COMMAND, or FILE -c TEXT
  runuser: { val: ['-u', '--user', '-g', '--group', '-G', '--supp-group', '-s', '--shell', '-w', '--whitelist-environment'], skip: 1, text: ['-c', '--command', '--session-command'], anywhere: true, user: ['-u', '--user'] }, // the user is the first operand, unless -u names it; the last -c TEXT before -- is the command, wherever it stands
};

// su's options: the shell texts (-c, --command, --session-command; the last one counts) and the options with a value (su has no -u: the user is an operand).
const SU_SHELL_TEXT = { val: ['-w', '--whitelist-environment', '-g', '--group', '-G', '--supp-group', '-s', '--shell'], text: ['-c', '--command', '--session-command'] };

// The directory in force for the relative paths of the command being scanned (set per walk by bashWriteTargets and changedPath, followed through cd, pushd and
// popd): undefined when the hook gave none (relative paths are then not read), a path, or null after a cd that the scanner cannot follow.
let scanCwd;
const NO_DIR = Symbol('no directory yet');

// The judge of the walk in progress (the judge of the call) and the state of the walk: scanCwd, the directory in force for the relative
// paths (undefined when the hook gave none, null after a cd that the scanner cannot follow), emitted, the findings the walk has produced,
// and skipped, the findings of earlier walks that it passes over (bashWriteTargets runs one walk per finding).
let activeJudge = null;
let emitted = 0;
let skipped = 0;
// The content judge (contentWrites) is the one judge with a home directory. It follows a cd to ~, and it judges a word that find -exec or xargs
// gives a writer and that it cannot place as a write. The other judges keep the lists of b9a72328ed.
const isContentJudge = () => activeJudge.home !== undefined;

// A finding as the walk returns it: null when the walk passes over it (it is one of the earlier findings), else the finding itself.
function take(finding) {
  if (finding === null || finding === undefined) return null;
  return emitted++ < skipped ? null : finding;
}

// The path that the judge keeps for a write named by value, or null. The kinds: 'changed' (the path), 'metadata' (the path of a mode, owner, ACL or
// time change, see WRITE_METADATA), 'changedIn' (the path or the directory
// that a copy enters), 'lexical' (the text of an absolute path, no link resolved), 'written' (a redirect, tee or dd), 'moved' (the source of a mv,
// which the move takes away), 'feed' (a word that echo, printf, ls, find, readlink or realpath prints, or the start of find: only read, so no write
// unless a pipe hands it on), 'removed' (the target of rm, unlink or rmdir). The judge's `unknown` gets the kind too, and
// answers a relative path after a cd that cannot be followed; it is a finding only under strict.
function judged(kind, value, follow, resolve, strict) {
  const p = activeJudge.locate(value, follow, resolve, scanCwd);
  if (p === null) return resolve ? activeJudge.unknown(value, strict, scanCwd, kind) : null;
  return activeJudge.keep(kind, p) ? p : null;
}
const changed = (value, follow = true, strict = false) => judged('changed', value, follow, true, strict);
const changedIn = (value, follow = true, strict = false) => judged('changedIn', value, follow, true, strict);
const lexicalIn = (value) => judged('lexical', value, true, false, false);
const feedIn = (value) => judged('feed', value, true, true, false);
const written = (value) => judged('written', value, true, true, false);
const protectedDir = (cwd) => activeJudge.protectedDir(cwd);

// The directory that env -C TARGET starts its command in: TARGET (relative to base, or to the directory in force), null when it cannot be told.
function wrapperDir(target, base) {
  if (target === undefined || target.includes('\u0000') || target.startsWith('~')) return null;
  if (isAbsolutePath(target)) return absoluteDir(target);
  const from = base === undefined ? scanCwd : base;
  return typeof from === 'string' ? joinDir(from, target) : from;
}

// cd, pushd and popd: the directory in force for the relative paths that follow, until the end of the command (a group or a subshell is read as if it did not end).
function changeDir(name, args) {
  if (name === 'popd') { scanCwd = null; return; }
  let i = 0;
  while (i < args.length && args[i].startsWith('-') && args[i] !== '-') if (args[i++] === '--') break;
  const target = args[i];
  if (isContentJudge() && (target === '~' || target?.startsWith('~/')) && !/[\u0000*?[{]/.test(target)) { scanCwd = absoluteDir(activeJudge.home + target.slice(1)); return; } // only the content judge follows a home directory, and only a plain path: a NUL or a pattern leaves the directory unknown
  if (target === undefined || target === '-' || target.includes('\u0000') || /^[~+-]/.test(target)) scanCwd = null; // HOME, OLDPWD, a variable, a substitution, the stack of pushd
  else if (target === '') return;
  else if (isAbsolutePath(target)) scanCwd = absoluteDir(target);
  else if (typeof scanCwd === 'string') scanCwd = joinDir(scanCwd, target);
}

// Text of a word after quote removal; every expansion becomes a NUL, so "$HOME/dev/x" is not read as /dev/x and "/dev/$x" stays under /dev.
function partText(part) {
  if (part.kind === 'lit') return part.text.replace(/\\(.)/gs, '$1');
  if (part.kind === 'single' || part.kind === 'ansi') return part.text;
  if (part.kind === 'double') return part.parts.map((q) => (q.kind === 'lit' ? q.text.replace(/\\(?:\n|([$`"\\]))/g, '$1') : '\u0000')).join('');
  return '\u0000';
}
export const wordText = (word) => word.parts.map((p) => partText(p)).join('');
// Splits arguments into options and operands. valueOpts take a value (separate, attached to a short option, or after = in a long one).
function splitArgs(args, valueOpts = []) {
  const opts = [];
  const operands = [];
  const values = {};
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (literal || a === '-' || !a.startsWith('-')) { operands.push(a); continue; }
    if (a === '--') { literal = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(0, eq) : a;
      opts.push(name);
      if (eq > 0) values[name] = a.slice(eq + 1);
      else if (valueOpts.includes(name) && i + 1 < args.length) values[name] = args[++i];
      continue;
    }
    const short = valueOpts.find((o) => o.length === 2 && a.startsWith(o));
    if (short && a.length > 2) { opts.push(short); values[short] = a.slice(2); continue; }
    opts.push(a);
    if (valueOpts.includes(a) && i + 1 < args.length) values[a] = args[++i];
  }
  return { opts, operands, values };
}

// Every operand of these commands is a path they change (chmod, chown and chgrp also have a mode or owner operand, which is never /dev).
const WRITE_ACTS_ON_LINK = new Set(['rm', 'unlink', 'rmdir']); // they remove a symbolic link and leave what it points to
const WRITE_EVERY_OPERAND = {
  rm: [], unlink: [], rmdir: [], chattr: [], chmod: ['--reference'], chown: ['--reference', '--from'], chgrp: ['--reference'],
  setfacl: ['-m', '-x', '-M', '-X'], setfattr: ['-n', '-v', '-x'], shred: ['-n', '-s', '--iterations', '--size'],
  truncate: ['-s', '-r', '--size', '--reference'], touch: ['-d', '-t', '-r', '--date', '--time', '--reference'], mknod: ['-m', '--mode'], mkfifo: ['-m', '--mode'],
};

// touch, chown and chgrp change a symbolic link itself, not what it points to, with -h or --no-dereference; --dereference (chown and chgrp) turns that off
// again, and the last of them counts (measured with coreutils 9.4: --no-d and --d are the shortest prefixes, -h may sit in a cluster before a letter with a value).
const WRITE_NO_DEREF = new Set(['touch', 'chown', 'chgrp', 'chmod']); // chmod -h leaves both the link and its target alone
// The commands that change a file's mode, owner, ACL, attributes or times and never its content: their operands are the kind 'metadata', which a
// judge may leave out (anyPathJudge does: the TDD guard refuses content writes only).
const WRITE_METADATA = new Set(['chattr', 'chmod', 'chown', 'chgrp', 'setfacl', 'setfattr', 'touch']);
function changesLinkItself(opts, name) {
  let itself = false;
  for (const o of opts) {
    if (o.startsWith('--')) {
      if (longIs(o, '--no-dereference', 6)) itself = true;
      else if (name !== 'touch' && longIs(o, '--dereference', 3)) itself = false;
      continue;
    }
    for (const c of o.slice(1)) {
      if (name === 'touch' && 'dtr'.includes(c)) break; // the rest of the word is the value of that option
      if (c === 'h') itself = true;
    }
  }
  return itself;
}

const WRITE_GROUP_OPEN = new Set(['{', 'if', 'while', 'until', 'for', 'case']);
const WRITE_GROUP_CLOSE = new Set(['}', 'fi', 'done', 'esac']);
const WRITE_OPENERS = new Set(['{', 'if', 'while', 'until']); // the words that may follow a pipe and open a command list
const WRITE_LEADING = new Set(['then', 'do', 'else', 'elif', '{', '!', 'if', 'while', 'until']);
const baseName = (value) => String(value).replace(/\/+$/, '').split('/').pop();
const isAssignment = (value) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);

// The shell text of a text option (-c TEXT, -cTEXT, a c in a cluster, --command TEXT, --command=TEXT): { text, takesNext }, else undefined. A value letter
// before the c ends the cluster, and its value is the rest of the word.
const shellTextOption = (a, next, spec) => {
  if (a.startsWith('--')) {
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (!spec.text.some((o) => longIs(name, o, 3))) return undefined;
    return eq > 0 ? { text: a.slice(eq + 1), takesNext: false } : { text: next ?? '', takesNext: true };
  }
  for (let k = 1; k < a.length; k++) {
    if (spec.text.includes(`-${a[k]}`)) return k + 1 < a.length ? { text: a.slice(k + 1), takesNext: false } : { text: next ?? '', takesNext: true };
    if (spec.val.includes(`-${a[k]}`)) return undefined;
  }
  return undefined;
};

// The last shell text among the words from `from` up to the first --, the words of value options skipped (getopt keeps the last -c). Only words with a dash are read.
const lastShellText = (values, from, spec) => {
  let text;
  for (let k = from; k < values.length && values[k] !== '--';) {
    const sh = values[k].startsWith('-') ? shellTextOption(values[k], values[k + 1], spec) : undefined;
    if (sh !== undefined) { text = sh.text; k += sh.takesNext ? 2 : 1; } else k += wrapperTakesValue(spec.val, values[k]) ? 2 : 1;
  }
  return text;
};

// runuser -u USER, --user=USER, and a u in a cluster before any value letter: the option names the user, so the first operand is no user.
const userOptionIn = (a, spec) => {
  if (a.startsWith('--')) return spec.user.some((o) => longIs(a.split('=')[0], o, 3));
  for (let k = 1; k < a.length; k++) {
    if (spec.user.includes(`-${a[k]}`)) return true;
    if (spec.val.includes(`-${a[k]}`)) return false;
  }
  return false;
};

// The replace string of xargs -I STR, -iSTR, -i and --replace[=STR], also as a letter of a cluster (-rI {}, -rI{}, -ri): the rest of the word, or the next
// word for -I. undefined when the word names none.
const xargsReplaceOf = (a, next, spec) => {
  if (a.startsWith('--')) { const m = /^--replace(?:=(.*))?$/.exec(a); return m ? (m[1] || '{}') : undefined; }
  for (let k = 1; k < a.length; k++) {
    if (a[k] === 'I') return k + 1 < a.length ? a.slice(k + 1) : next;
    if (a[k] === 'i') return a.slice(k + 1) || '{}';
    if (spec.val.includes(`-${a[k]}`) || spec.opt?.includes(a[k])) return undefined;
  }
  return undefined;
};

// [name, ...args] without leading keywords, assignments and wrappers: { name, args, xargs, replace, delim }, or null when nothing is left.
// xargs: the command is fed by xargs; replace: the replace string of xargs -I, -i or --replace; delim: the value of xargs -d. env -S TEXT is a command line of its own: it
// comes back as eval with TEXT followed by the remaining arguments, but when TEXT starts with an option or with time (a program to env) its words go through env's options again.
export function unwrapCommand(values, keywords = new Set(), wrappers = DEV_WRAPPERS, also = []) { // keywords: indexes of the words that are a plain unquoted time at the start of a pipeline; wrappers: the table read (the scanner passes WRITE_WRAPPERS); also: receives the shell texts of flock and runuser besides the command they run
  let at = 0;
  let keyword = true; // still at the start of the command, where time is the keyword of the shell (only -p and -- follow it)
  let xargs = false;
  let replace;
  let delim; // the delimiter of xargs -d or --delimiter; undefined: the words of its input are read with the quote rules
  let dir; // the directory env -C or --chdir puts the wrapped command in (a path, null when unknown); undefined: the directory in force
  for (;;) {
    while (at < values.length && (isAssignment(values[at]) || WRITE_LEADING.has(values[at]) || values[at] === 'function')) { if (isAssignment(values[at])) keyword = false; at += values[at] === 'function' ? 2 : 1; } // function NAME { ...
    if (at >= values.length) return null;
    const name = baseName(values[at]);
    const spec = Object.hasOwn(wrappers, name) ? wrappers[name] : null;
    if (!spec) return { name, args: values.slice(at + 1), xargs, replace, dir, delim };
    if (name === 'flock' || name === 'runuser') { // the -c texts of every word after the wrapper (splitArgs: the last value of each): checked besides the command unwrapped below
      const { values: texts } = splitArgs(values.slice(at + 1), ['-c', '--command', '--session-command']);
      for (const k of ['-c', '--command', '--session-command']) if (texts[k] !== undefined) also.push(texts[k]);
    }
    const timeKeyword = keyword && name === 'time' && keywords.has(at);
    if (!timeKeyword) keyword = false;
    let i = at + 1;
    let split;
    let chdir; // the last -C or --chdir of this env: it counts alone and relative to the directory env started in
    let user = false; // runuser -u named the user
    if (spec.anywhere) { // runuser: the -c TEXT is read from every word before --, the last one counting, so an option after the user counts too
      const text = lastShellText(values, at + 1, spec);
      if (text !== undefined) return { name: 'eval', args: [text], xargs, replace, dir };
    }
    for (; i < values.length; i++) {
      const a = values[i];
      if (a === '--') { i++; break; }
      if (timeKeyword && a !== '-p') break;
      if (spec.assign && isAssignment(a)) continue;
      if (!a.startsWith('-') || (a === '-' && name !== 'env' && name !== 'runuser')) break; // for env and runuser a lone dash is an option (-i, -l)
      const sh = spec.text ? shellTextOption(a, values[i + 1], spec) : undefined; // flock -c TEXT, runuser -c TEXT: a shell text, and the words after it are its arguments
      if (sh !== undefined) return { name: 'eval', args: [sh.text], xargs, replace, dir }; // the words after the text are no part of it: runuser's user, or the arguments of the shell
      if (spec.user && userOptionIn(a, spec)) user = true; // runuser -u USER: the first operand is the command
      const envS = name === 'env' && !a.startsWith('--') ? /^-[^uCaS-]*S/.exec(a) : null; // -S inside a cluster, before any letter that takes a value
      if (envS || (name === 'env' && longIs(a.split('=')[0], '--split-string', 3))) { // the text to split follows, attached or as the next argument
        const eq = a.indexOf('=');
        split = envS ? (a.length > envS[0].length ? a.slice(envS[0].length) : values[++i]) : (eq > 0 ? a.slice(eq + 1) : values[++i]);
        continue;
      }
      if (name === 'env') { // -C DIR, -CDIR, --chdir=DIR and every prefix of --chdir (the value of a prefix in the next word is skipped here)
        const longC = a.startsWith('--') && longIs(a.split('=')[0], '--chdir', 3);
        const shortC = !a.startsWith('--') ? /^-[^uCaS]*C/.exec(a) : null;
        if (longC) chdir = a.includes('=') ? a.slice(a.indexOf('=') + 1) : values[i + 1];
        else if (shortC) chdir = a.length > shortC[0].length ? a.slice(shortC[0].length) : values[i + 1];
      }
      if (name === 'xargs') {
        const r = xargsReplaceOf(a, values[i + 1], spec);
        if (r !== undefined) replace = r;
        const d = xargsDelimiterOf(a, values[i + 1], spec);
        if (d !== undefined) delim = d;
      }
      if (wrapperTakesValue(spec.val, a)) i++;
      else if (!a.startsWith('--')) { // a cluster of short options: the first letter with a value takes the rest of the word, or the next word when it ends the cluster
        let k = 1;
        while (k < a.length && !spec.val.includes(`-${a[k]}`) && !spec.opt?.includes(a[k])) k++;
        if (k === a.length - 1 && !spec.opt?.includes(a[k])) i++;
      }
    }
    if (chdir !== undefined) dir = wrapperDir(chdir, dir);
    if (split !== undefined) {
      const text = envSplitText(split);
      const parsed = tokenizeBash(text);
      // a text the tokenizer cannot read to its end is not split here: it has no words, so it goes on as eval, whose text the scanner reads
      const words = unreadLabel(parsed) ? [] : parsed.tokens.filter((t) => t.type === 'word').map(wordText);
      if (words[0]?.startsWith('-') || words[0] === 'time') { values = ['env', ...words, ...values.slice(i)]; at = 0; continue; } // env reads the words again as its own options, then assignments, then the command; time is a program to it, not the keyword of the shell
      return { name: 'eval', args: [text, ...values.slice(i)], xargs, replace, dir };
    }
    if (name === 'command' && values.slice(at + 1, i).some((o) => /^-[a-z]*[vV]/.test(o))) return null; // command -v only looks the name up
    if (name === 'xargs') xargs = true;
    // the operands before the command (flock FILE; runuser USER unless -u names the user), then the text option that may follow them (flock FILE -c TEXT)
    let j = i + (spec.user && user ? 0 : (spec.skip ?? 0));
    while (spec.text && j < values.length && values[j].startsWith('-') && values[j] !== '-' && values[j] !== '--') {
      const after = shellTextOption(values[j], values[j + 1], spec);
      if (after !== undefined) return { name: 'eval', args: [after.text], xargs, replace, dir };
      j += wrapperTakesValue(spec.val, values[j]) ? 2 : 1;
    }
    if (spec.text && values[j] === '--') j++;
    at = j;
  }
}

export function sedInPlaceFiles(args) {
  let inPlace = false;
  let scripted = false;
  let literal = false;
  const operands = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (literal || a === '-' || !a.startsWith('-')) { operands.push(a); continue; }
    if (a === '--') { literal = true; continue; }
    if (a.startsWith('--')) {
      const name = a.split('=')[0];
      if (longIs(name, '--in-place', 3)) inPlace = true; // sed takes any unambiguous prefix: --i, --e, --li and --fi are the shortest (measured with sed 4.9)
      else if (longIs(name, '--expression', 3) || longIs(name, '--file', 4)) { scripted = true; if (!a.includes('=')) i++; }
      else if (longIs(name, '--line-length', 3) && !a.includes('=')) i++;
      continue;
    }
    for (let k = 1; k < a.length; k++) { // a cluster of short options: -n, -ni, -i.bak, -ie ...
      const c = a[k];
      if (c === 'i') { inPlace = true; break; } // the rest of the cluster is the backup suffix
      if (c === 'e' || c === 'f') { scripted = true; if (k === a.length - 1) i++; break; }
      if (c === 'l') { if (k === a.length - 1) i++; break; }
    }
  }
  return inPlace ? (scripted ? operands : operands.slice(1)) : [];
}

export function perlInPlaceFiles(args) {
  let inPlace = false;
  let scripted = false;
  let literal = false;
  const operands = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (literal || a === '-' || !a.startsWith('-')) { operands.push(a); continue; }
    if (a === '--') { literal = true; continue; }
    if (a.startsWith('--')) continue;
    for (let k = 1; k < a.length; k++) { // -pi, -i.bak, -0777pi, -pe ... (-pie: the suffix is "e", the script is the first operand)
      const c = a[k];
      if (c === 'i') { inPlace = true; break; }
      if (c === 'e' || c === 'E') { scripted = true; if (k === a.length - 1) i++; break; }
      if (c === 'I' || c === 'M' || c === 'm') { if (k === a.length - 1 && c === 'I') i++; break; }
    }
  }
  return inPlace ? (scripted ? operands : operands.slice(1)) : [];
}

// Getopt-style arguments: short options (also clustered), long options, operands, and [option, value] pairs of the options that take a value
// (each pair is [option, value, index of the word that holds the option]; shortValue: letters; longValue: names or a predicate; shortAttached: letters with an optional argument, which is only ever attached, so
// the rest of the cluster after them is their value and not further options). Under- or over-consuming a value only matters when it hides or
// shows a /dev path.
export function parseGetopt(args, shortValue = '', longValue = [], shortAttached = '') {
  const shorts = [];
  const longs = [];
  const operands = [];
  const operandAt = []; // the index of each operand among the arguments
  const values = [];
  const takesLong = typeof longValue === 'function' ? longValue : (name) => longValue.includes(name);
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (literal || a === '-' || !a.startsWith('-')) { operands.push(a); operandAt.push(i); continue; }
    if (a === '--') { literal = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(0, eq) : a;
      longs.push(name);
      if (eq > 0) values.push([name, a.slice(eq + 1), i]);
      else if (takesLong(name) && i + 1 < args.length) values.push([name, args[i + 1], i++]);
      continue;
    }
    for (let k = 1; k < a.length; k++) {
      shorts.push(a[k]);
      if (shortAttached.includes(a[k])) { if (k + 1 < a.length) values.push([a[k], a.slice(k + 1), i]); break; }
      if (!shortValue.includes(a[k])) continue;
      if (k + 1 < a.length) values.push([a[k], a.slice(k + 1), i]);
      else if (i + 1 < args.length) values.push([a[k], args[i + 1], i++]);
      break;
    }
  }
  return { shorts, longs, operands, operandAt, values };
}
// A long option written in full or abbreviated (GNU getopt takes any unambiguous prefix; min is the shortest unambiguous one).
const longIs = (name, full, min) => name.length >= min && full.startsWith(name);
// -t DIR and --target-directory=DIR (also abbreviated: --target DIR) of mv, cp, install and ln; -t may end a cluster of short options (-sft DIR).
const isTargetDirOption = (key) => key === 't' || longIs(key, '--target-directory', 3);
// -T and --no-target-directory of mv, cp, install and ln: the target is a plain name even when it is a link to a directory (any prefix from --no on; one that two options share makes the tool stop with an error).
const noTargetDir = (shorts, longs) => shorts.includes('T') || longs.some((o) => longIs(o, '--no-target-directory', 4));

// Partitioners: the options with which the command only lists, dumps or verifies; without one it edits (fdisk and gdisk are interactive).
const WRITE_DISK_LISTING = {
  fdisk: { shorts: 'lxVh', longs: ['--list', '--list-details', '--version', '--help'], value: 'bCHStwWo', attached: 'Lcu' },
  sfdisk: { shorts: 'ldsFgTVvh', longs: ['--list', '--dump', '--show-size', '--list-free', '--show-geometry', '--verify', '--version', '--help', '--list-types'], value: 'NOIwWXuo', attached: 'L' },
  gdisk: { shorts: 'l?', longs: [], value: '', attached: '' },
};

// parted runs the commands given as operands after the device; only these read: print [free|devices|list|all|N], unit U, align-check T N, help, select D, version, quit.
function partedReadsOnly(commands) {
  if (!commands.length) return false; // no command: interactive
  for (let i = 0; i < commands.length; i++) {
    const c = commands[i];
    if (c === 'print' || c === 'p') { while (/^(?:free|devices|list|all|\d+)$/.test(commands[i + 1] ?? '')) i++; }
    else if (c === 'unit' || c === 'select') i += 1;
    else if (c === 'align-check') i += 2;
    else if (c === 'help') { if (/^[a-z_-]+$/.test(commands[i + 1] ?? '')) i++; }
    else if (c !== 'version' && c !== 'quit' && c !== 'q') return false;
  }
  return true;
}

// The first path a judge keeps (the /dev judge: under /dev) that one of the named archive members reaches from one of the absolute extraction directories.
// Only two kinds of directory can lead a member into /dev: those that ".." climbs out of to the root, and those under /dev/shm (one step
// up from /dev/shm itself is /dev); so the check keeps the smallest depth and the depths below /dev/shm instead of trying every pair.
function archiveMemberInDev(dirs, members) {
  let shallowest = Infinity;
  const shmDepths = new Set();
  for (const d of dirs) {
    const depth = d.split('/').filter(Boolean).length;
    shallowest = Math.min(shallowest, depth);
    if (d === '/dev/shm' || d.startsWith('/dev/shm/')) shmDepths.add(depth);
  }
  for (const member of members) {
    const name = posix.normalize(member);
    const ups = /^(?:\.\.\/)*/.exec(name + '/')[0].length / 3;
    const rest = name.slice(ups * 3);
    const found = (ups >= shallowest ? changedIn(posix.join('/', rest)) : null) ?? (shmDepths.has(ups + 1) ? changedIn(posix.join('/dev', rest)) : null);
    if (found) return found;
  }
  return null;
}

// The long options of tar and of bsdtar with a mandatory value, which may be the next word and is not a member (an archive, a list, a pattern, a date, a
// text...), by their full names (tarLongTakesValue reads the prefixes), and one set per tool, because a name that a tool does not know ends the command
// with an error and would swallow a real member if it were listed for the other. Options with an optional value (--backup, --checkpoint, --occurrence,
// --one-top-level, --totals) take it only after an equals sign.
const TAR_LONG_VALUE = {
  gnu: new Set([
  '--add-file', '--after-date', '--blocking-factor', '--checkpoint-action', '--directory', '--exclude', '--exclude-from', '--exclude-ignore',
  '--exclude-ignore-recursive', '--exclude-tag', '--exclude-tag-all', '--exclude-tag-under', '--file', '--files-from', '--format', '--group',
  '--group-map', '--hole-detection', '--index-file', '--info-script', '--label', '--level', '--listed-incremental', '--mode', '--mtime',
  '--newer', '--newer-mtime', '--new-volume-script', '--no-quote-chars', '--owner', '--owner-map', '--pax-option', '--quote-chars',
  '--quoting-style', '--record-size', '--rmt-command', '--rsh-command', '--sort', '--sparse-version', '--starting-file', '--strip-components',
  '--suffix', '--tape-length', '--to-command', '--transform', '--use-compress-program', '--volno-file', '--warning', '--xattrs-exclude',
  '--xattrs-include', '--xform',
  ]),
  bsd: new Set([
  '--blocking-factor', '--cd', '--directory', '--exclude', '--exclude-from', '--file', '--files-from', '--format', '--gid', '--gname',
  '--group', '--include', '--newer', '--newer-ctime', '--newer-ctime-than', '--newer-mtime', '--newer-mtime-than', '--newer-than', '--older',
  '--older-ctime', '--older-ctime-than', '--older-mtime', '--older-mtime-than', '--options', '--owner', '--passphrase', '--strip-components',
  '--uid', '--uname', '--use-compress-program',
  ]),
};

// Whether the long option `opt`, written in full or as a prefix, takes the next word as its value. Both tools take any prefix of an option name that is not
// ambiguous, and stop with an error on one that two options share, so such a prefix is read as a value option when it starts the name of one; only the exact
// name of an option without a mandatory value that starts a longer name (--sparse and --sparse-version) stays one without (measured with GNU tar 1.35).
const TAR_FLAG_PREFIX = new Set(['--checkpoint', '--list', '--sparse', '--xattrs']);
const tarLongTakesValue = (opt, tool) => TAR_LONG_VALUE[tool].has(opt) || (opt.length > 2 && !TAR_FLAG_PREFIX.has(opt) && [...TAR_LONG_VALUE[tool]].some((n) => n.startsWith(opt)));

// tar and bsdtar: the options of a command, with an old style first word read as options too. writes: the command extracts to files (not to the standard output).
function tarMode(args, name) {
  const valueLetters = 'bCfFgHIKLNTVX';
  let extract = false;
  let toStdout = false;
  let absolute = false; // -P and --absolute-names: a leading slash stays
  const dirs = [];
  const old = []; // [letter, value] of the letters of the old style first word that take a value
  let rest = args;
  if (args[0] && !args[0].startsWith('-')) { // old style: tar xCf dir archive
    let next = 1;
    for (const c of args[0]) {
      if (c === 'x') extract = true;
      if (c === 'O') toStdout = true;
      if (c === 'P') absolute = true;
      if (c === 'C' && args[next] !== undefined) dirs.push(args[next]);
      if (valueLetters.includes(c)) { if (args[next] !== undefined) old.push([c, args[next]]); next++; }
    }
    rest = args.slice(next);
  }
  const takesValue = (opt) => tarLongTakesValue(opt, name === 'bsdtar' ? 'bsd' : 'gnu'); // bsdtar: --cd is --directory
  let parsed = parseGetopt(rest, valueLetters, takesValue);
  if (name === 'bsdtar' && parsed.operands.length) { // bsdtar reads every word after its first member as a member, an option too (measured with bsdtar 3.7.4)
    const first = parsed.operandAt[0];
    parsed = parseGetopt(rest.slice(0, first), valueLetters, takesValue);
    for (let k = first; k < rest.length; k++) { parsed.operands.push(rest[k]); parsed.operandAt.push(k); }
  }
  if (parsed.shorts.includes('x') || parsed.longs.some((l) => longIs(l, '--extract', 5) || longIs(l, '--get', 4))) extract = true;
  if (parsed.shorts.includes('P') || parsed.longs.some((l) => longIs(l, '--absolute-names', 4) || longIs(l, '--absolute-paths', 4))) absolute = true; // the second name is the one of bsdtar
  if (parsed.shorts.includes('O') || parsed.longs.some((l) => longIs(l, '--to-stdout', 6))) toStdout = true; // -O and --to-stdout write the members to the standard output, not to files
  return { parsed, dirs, old, absolute, writes: extract && !toStdout };
}

// The command texts that tar and bsdtar run: GNU tar takes -I (the compress program) and -F (the volume script) as short options too, while the -I of bsdtar
// names a file. The compress program, the exec action of a checkpoint and the volume scripts run in every mode (measured); --to-command only when the members
// are extracted to files.
function tarCommandTexts(args, name) {
  const gnu = name !== 'bsdtar';
  const { parsed, old, writes } = tarMode(args, name);
  const texts = old.filter(([c]) => gnu && (c === 'I' || c === 'F')).map(([, value]) => value);
  for (const [key, value] of parsed.values) {
    if (longIs(key, '--use-compress-program', 4)) texts.push(value);
    else if (!gnu) continue;
    else if (longIs(key, '--checkpoint-action', 13)) { if (value.startsWith('exec=')) texts.push(value.slice(5)); } // the other actions run no command
    else if (key === 'I' || key === 'F' || longIs(key, '--info-script', 6) || longIs(key, '--new-volume-script', 7)) texts.push(value);
    else if (longIs(key, '--to-command', 6) && writes) texts.push(value);
  }
  return texts;
}

// tar and bsdtar: the directories of -C / --directory (each relative one resolves against the previous), when the command extracts.
function tarExtractDir(args, name) {
  const { parsed, dirs, absolute, writes } = tarMode(args, name);
  if (!writes) return null;
  // each -C applies from its place on: a member is joined with the directory that the last -C before it names (each relative one resolves against the
  // previous), one before every -C stays in the current directory, which is no path under /dev; the directories of the old style first word come first
  const steps = dirs.map((d) => [-1, d]);
  for (const [key, value, at] of parsed.values) if (key === 'C' || key === '--cd' || longIs(key, '--directory', 5)) steps.push([at, value]);
  // a named member that a literal --exclude pattern matches is not extracted: the whole name or a tail that starts after a slash (only the whole name
  // with --anchored); a wildcard pattern is not applied, and bsdtar reads an option after the members as one more member, so it excludes none there
  const anchored = parsed.longs.some((l) => longIs(l, '--anchored', 4));
  const excluded = new Set(name === 'bsdtar' ? [] : parsed.values.filter(([key, p]) => key === '--exclude' && p !== '' && !/[*?[\\]/.test(p)).map(([, p]) => p));
  const isExcluded = (m) => {
    if (excluded.has(m)) return true;
    if (!anchored) for (let k = m.indexOf('/'); k >= 0; k = m.indexOf('/', k + 1)) if (excluded.has(m.slice(k + 1))) return true;
    return false;
  };
  const strip = Math.max(0, ...parsed.values.filter(([key]) => longIs(key, '--strip-components', 5)).slice(-1).map(([, n]) => Number(n) || 0)); // the last one counts; a bad number strips nothing
  // the strip counts the components of the name without its leading slash; bsdtar counts that slash as the first one for a name with a leading slash
  const stripped = (m) => (strip === 0 ? m : m.split('/').filter(Boolean).slice(m.startsWith('/') && name === 'bsdtar' ? strip - 1 : strip).join('/'));
  // with the leading slash kept (and no strip option, which makes the name relative again) a member lands under its own name whatever -C says, and without a
  // named member every member of the archive does, which the guard cannot see
  const own = absolute && strip === 0;
  if (own && parsed.operands.length === 0) return '/dev';
  let ownHit = null;
  parsed.operands.forEach((m, k) => {
    if (isExcluded(m)) return;
    if (own && m.startsWith('/')) ownHit ??= changed(m);
    else steps.push([parsed.operandAt[k], null, stripped(m)]);
  });
  steps.sort((x, y) => x[0] - y[0]);
  let current = typeof scanCwd === 'string' ? scanCwd : null; // without -C the members go to the directory of the session
  let found = current !== null && !steps.some(([, dir]) => dir !== null) ? changedIn(current) : null;
  let inArchive = null;
  for (const [, dir, member] of steps) {
    if (dir !== null) {
      current = isAbsolutePath(dir) ? absoluteDir(dir) : current === null ? dir : joinDir(current, dir);
      found ??= changedIn(current);
    } else if (member && current?.startsWith('/')) inArchive ??= archiveMemberInDev([current], [member]); // a member with no component left is skipped
  }
  return found ?? ownHit ?? inArchive;
}

// Commands the scanner reads by one argument pattern each (disk tools, archives, in-place awk, line editors): undefined when `name` is none of them, else a finding or null.
function extraCommand(name, args) {
  const hit = (path) => { // a path is a finding; a finding already taken passes
    if (typeof path === 'string') return path === '' ? null : take({ what: name, path });
    return path ?? null;
  };
  const firstChanged = (list, follow = true) => {
    for (const p of list) {
      const d = changed(p, follow, true);
      const f = d ? take({ what: name, path: d }) : null;
      if (f) return f;
    }
    return null;
  };
  if (/^mkfs(?:\..+)?$/.test(name) || name === 'mke2fs') return hit(firstChanged(parseGetopt(args).operands));
  if (name === 'wipefs') { // only the erasing forms: -a, --all, -o, --offset
    const { shorts, longs, operands } = parseGetopt(args, 'otO', ['--offset', '--types', '--output']);
    const erases = shorts.some((c) => c === 'a' || c === 'o') || longs.some((l) => longIs(l, '--all', 3) || longIs(l, '--offset', 4));
    return erases ? hit(firstChanged(operands)) : null;
  }
  if (Object.hasOwn(WRITE_DISK_LISTING, name)) {
    const { shorts, longs, operands } = parseGetopt(args, WRITE_DISK_LISTING[name].value, [], WRITE_DISK_LISTING[name].attached);
    if (shorts.some((c) => WRITE_DISK_LISTING[name].shorts.includes(c)) || longs.some((l) => WRITE_DISK_LISTING[name].longs.includes(l))) return null;
    return firstChanged(operands);
  }
  if (name === 'parted') {
    const { shorts, longs, operands } = parseGetopt(args, 'a', ['--align']);
    if (shorts.some((c) => 'lhvV'.includes(c)) || longs.some((l) => l === '--list' || l === '--help' || l === '--version')) return null;
    return partedReadsOnly(operands.slice(operands[0]?.startsWith('/') ? 1 : 0)) ? null : firstChanged(operands);
  }
  if (name === 'tar' || name === 'gtar' || name === 'bsdtar') return activeJudge.namesEntries ? null : hit(tarExtractDir(args, name)); // the claim judge claims no directory of an extraction
  if (name === 'mkswap' || name === 'blkdiscard') { // both write to every device they are given (the signature, or the discard of all its data); -h and -V only print
    const { shorts, longs, operands } = parseGetopt(args, 'LUplo', ['--label', '--uuid', '--pagesize', '--offset', '--length', '--step']);
    if (shorts.some((c) => c === 'h' || c === 'V') || longs.some((l) => longIs(l, '--help', 3) || longIs(l, '--version', 3))) return null;
    return hit(firstChanged(operands));
  }
  if (name === 'losetup') { // -a, -l, -j and a status of one device (losetup /dev/loop0) only read; detaching, and attaching a file to a device, change it
    const { shorts, longs, operands, values } = parseGetopt(args, 'bcdjoO', ['--offset', '--sector-size', '--associated', '--output', '--sizelimit', '--loop-ref', '--detach', '--set-capacity']);
    const loopdevs = values.filter(([key]) => key === 'c' || key === 'd' || longIs(key, '--detach', 3) || longIs(key, '--set-capacity', 3)).map(([, value]) => value); // -d and -c take the loop device: attached, after = or as the next word
    const detaching = shorts.some((c) => c === 'c' || c === 'd' || c === 'D') || longs.some((l) => longIs(l, '--detach', 3) || longIs(l, '--detach-all', 3) || longIs(l, '--set-capacity', 3));
    const attaching = operands.length >= 2 || (operands.length >= 1 && (shorts.includes('f') || longs.some((l) => longIs(l, '--find', 3))));
    return detaching || attaching ? hit(firstChanged([...loopdevs, ...operands])) : null;
  }
  if (name === 'cryptsetup') { // the first operand is the action: the actions that only read pass, but the header backup file they write is checked; any other action changes the devices it is given
    const { shorts, longs, operands, values } = parseGetopt(args, 'cshdiStMoblTpI', ['--cipher', '--key-size', '--hash', '--iter-time', '--key-slot', '--key-file', '--type', '--timeout', '--header-backup-file', '--header', '--offset', '--size', '--keyfile-size', '--tries', '--keyfile-offset', '--token-id', '--volume-key-file', '--skip', '--pbkdf', '--align-payload', '--integrity', '--sector-size', '--label', '--subsystem', '--uuid', '--pbkdf-memory', '--pbkdf-parallel', '--pbkdf-force-iterations', '--master-key-file', '--keyslot-cipher', '--keyslot-key-size', '--new-keyfile', '--new-keyfile-size', '--new-keyfile-offset', '--new-key-slot', '--new-key-size', '--new-key-description', '--new-token-id', '--new-volume-key-file', '--new-volume-key-keyring', '--priority', '--key-description', '--integrity-key-size', '--luks2-metadata-size', '--luks2-keyslots-size', '--device-size', '--active-name', '--resilience', '--resilience-hash', '--reduce-device-size', '--hotzone-size', '--block-size', '--progress-frequency', '--json-file', '--token-type', '--veracrypt-pim', '--volume-key-keyring', '--link-vk-to-keyring', '--external-tokens-path']);
    if (shorts.some((c) => c === 'V') || longs.some((l) => longIs(l, '--help', 3) || longIs(l, '--version', 3))) return null; // -h is the hash here, a value letter
    const read = CRYPTSETUP_READ.has(operands[0]) || (operands[0] === 'luksUUID' && !longs.some((l) => longIs(l, '--uuid', 3)));
    // every operand after the action is a target, a key file too (luksFormat disk.img /dev/sdb1 would hand the device over as the key); a key source is no target only as the key file (the operand after the device, for the actions in CRYPTSETUP_KEY_FILE_ACTIONS), never as the device.
    // The action is no path: a relative word there is not read (a cd the guard cannot follow would refuse the action name), an absolute one is. The mapping name
    // of close and open is no path either (close: the name; open: the device, then the name), so it is no target.
    const nameAt = operands[0] === 'close' || operands[0] === 'luksClose' ? 1 : (operands[0] === 'open' || operands[0] === 'luksOpen' ? 2 : -1);
    const keyAction = CRYPTSETUP_KEY_FILE_ACTIONS.has(operands[0]);
    const targets = read ? [] : operands.flatMap((o, i) => (i > 0 || o.startsWith('/')) && i !== nameAt ? [[o, keyAction && i === 2]] : []); // [operand, key position]
    const headers = values.filter(([key]) => key === '--header').map(([, value]) => value); // a detached header the action writes
    const backups = values.filter(([key]) => key === '--header-backup-file').map(([, value]) => value);
    for (const [o, keyAt] of targets) {
      const d = changed(o, true, true);
      const f = d && !(keyAt && CRYPTSETUP_KEY_SOURCE.has(d)) ? take({ what: name, path: d }) : null;
      if (f) return f;
    }
    return hit(firstChanged([...(read ? [] : headers), ...backups]));
  }
  if (name === 'unzip') {
    // the options come before the archive (the first word that is no option); after it every word is a pattern for a member, even one that looks like an option,
    // except -x with the patterns to leave out up to the next word with a dash, and -d with its directory
    const at = parseGetopt(args, 'dPOI').operandAt[0];
    if (at === undefined) return null;
    const { shorts, values } = parseGetopt(args.slice(0, at), 'dPOI');
    if (shorts.some((c) => 'lvtpczZ'.includes(c))) return null; // listing, testing, writing to stdout: no files are created
    const dirs = values.filter(([key]) => key === 'd').map(([, value]) => value);
    const members = [];
    let skipping = false;
    for (let j = at + 1; j < args.length; j++) {
      const a = args[j];
      if (a === '-x') skipping = true;
      else if (a === '-d' && j + 1 < args.length) { dirs.push(args[++j]); skipping = false; }
      else if (a.startsWith('-d') && a.length > 2) { dirs.push(a.slice(2)); skipping = false; }
      else if (skipping && !a.startsWith('-')) continue;
      else { skipping = false; members.push(a); }
    }
    if (!dirs.length && typeof scanCwd === 'string') dirs.push(scanCwd); // without -d the members go to the directory of the session
    // the claim judge claims no directory of an extraction, only the named members below
    if (!activeJudge.namesEntries) for (const value of dirs) { const f = hit(changedIn(value)); if (f) return f; }
    const absoluteDirs = dirs.map((d) => (isAbsolutePath(d) ? absoluteDir(d) : typeof scanCwd !== 'string' ? d : joinDir(scanCwd, d)));
    // -j drops the directories of the members; the claim judge names each member by its base name, and a base name with a pattern names no file
    const named = !shorts.includes('j') ? members : activeJudge.namesEntries ? members.map((m) => posix.basename(m)).filter((n) => !/[*?[]/.test(n)) : [];
    return takeEach(name, archiveTargets(absoluteDirs, named));
  }
  if (name === 'awk' || name === 'gawk') { // -i inplace, --include=inplace: the gawk extension that rewrites the files
    const { operands, values } = parseGetopt(args, 'fvFeEilW', (n) => ['--file', '--assign', '--field-separator', '--source', '--exec', '--load'].includes(n) || longIs(n, '--include', 5));
    if (!values.some(([key, value]) => (key === 'i' || longIs(key, '--include', 5)) && /(?:^|\/)inplace(?:\.awk)?$/.test(value))) return null;
    const programGiven = values.some(([key]) => key === 'f' || key === 'e' || key === 'E' || key === '--file' || key === '--source' || key === '--exec');
    return hit(firstChanged((programGiven ? operands : operands.slice(1)).filter((o) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(o))));
  }
  if (name === 'ed' || name === 'red' || name === 'ex') return hit(firstChanged(parseGetopt(args, 'pcSt').operands));
  return undefined;
}

// The shell texts that unwrapCommand collects for flock and runuser (also): the first finding, else null.
const writeAlso = (texts, depth) => { for (const t of texts) { const f = shellOf(t, depth); if (f) return f; } return null; };
// The text of a shell (bash -c, eval, ssh, a here-document fed to a shell). A text the tokenizer cannot read to its end is refused whole.
const shellOf = (text, depth) => {
  const t = tokenizeBash(text);
  const label = unreadLabel(t);
  if (label) return take({ what: label, unread: true });
  return scanTokens(t.tokens, t.heredocs, depth + 1) ?? scanHeredocs(t.heredocs, depth + 1);
};

// The commands whose first operand is a mode (chmod, chattr) or an owner or group (chown, chgrp), not a file, unless --reference is given.
const MODE_OPERAND = new Set(['chattr', 'chmod', 'chown', 'chgrp']);
// The flags that each metadata command has. An option word such as -x or -i that holds a letter outside them is a mode or an attribute (chmod -x, chattr -i).
const METADATA_FLAGS = { chattr: 'RVvpf', chmod: 'cfvR', chown: 'cfhHLPRv', chgrp: 'cfhHLPRv' };
const modeGivenAsOption = (name, opts) => opts.some((o) => /^-[a-zA-Z]+$/.test(o) && [...o.slice(1)].some((c) => !METADATA_FLAGS[name].includes(c)));
// The long options of rsync that take their value as the next word (the claim judge reads no value as a file).
const RSYNC_VALUE_LONG = new Set(['--address', '--backup-dir', '--block-size', '--bwlimit', '--chmod', '--chown', '--compare-dest', '--contimeout', '--copy-dest', '--debug', '--early-input', '--exclude', '--exclude-from', '--files-from', '--filter', '--groupmap', '--include', '--include-from', '--info', '--iconv', '--link-dest', '--log-file', '--log-file-format', '--max-delete', '--max-size', '--min-size', '--modify-window', '--only-write-batch', '--out-format', '--outbuf', '--partial-dir', '--password-file', '--port', '--protocol', '--read-batch', '--remote-option', '--rsh', '--rsync-path', '--skip-compress', '--sockopts', '--stop-after', '--stop-at', '--suffix', '--temp-dir', '--timeout', '--usermap', '--write-batch']);

// The claim judge (namesEntries) names the file that a copy, move, link or install writes into a directory: the base name of each source.
// A target is entered when the command gave it as a directory option, with a trailing slash, or when it is an existing directory. A source
// that ends with a slash under rsync (which copies its contents) or holds an unread word names no file, so no claim is taken for it.
function intoTarget(target, resolved, sources, fromDirOption, keepSlash, replaces) {
  if (replaces || !(fromDirOption || endsWithSeparator(target) || activeJudge.isDirectory(resolved))) return [resolved]; // -T and ln -n replace the target itself
  const names = [];
  for (const source of sources) {
    if (typeof source !== 'string' || source === '' || (keepSlash && endsWithSeparator(source))) continue;
    const base = (DRIVE_PATH.test(source) ? win32 : posix).basename(source);
    if (base === '' || base === '.' || base === '..' || base.includes('\u0000')) continue; // an expansion in the name leaves no name to claim
    if (/[*?[]/.test(base) && !sourceExists(source)) continue; // a glob in the name names no file, unless a file of that literal name exists; a glob in a directory of the path does not matter
    if (sourceIsDirectory(source)) continue; // a directory is copied; no record is made for it
    names.push(joinDir(resolved, base));
  }
  return names;
}

// Whether a source is a directory on disk. A source with an expansion is not resolved, and a relative one needs the directory of the walk.
function sourceIsDirectory(source) {
  if (source.includes('\u0000')) return false;
  if (isAbsolutePath(source)) return activeJudge.isDirectory(source);
  return typeof scanCwd === 'string' && activeJudge.isDirectory(joinDir(scanCwd, source));
}

// Whether a source names an existing path on disk, resolved as sourceIsDirectory resolves it.
function sourceExists(source) {
  if (source.includes('\u0000')) return false;
  if (isAbsolutePath(source)) return activeJudge.exists(source);
  return typeof scanCwd === 'string' && activeJudge.exists(joinDir(scanCwd, source));
}

// A finding { what, path } when the command `name args` changes a path under /dev; fed: scripts fed to it on stdin.
function writeCommand(name, args, fed, depth) {
  const hit = (path) => { // a path is a finding; a finding already taken passes
    if (typeof path === 'string') return path === '' ? null : take({ what: name, path });
    return path ?? null;
  };
  const firstChanged = (list, follow = true) => {
    for (const p of list) {
      const d = changed(p, follow, true);
      const f = d ? take({ what: name, path: d }) : null;
      if (f) return f;
    }
    return null;
  };
  if (Object.hasOwn(WRITE_EVERY_OPERAND, name)) {
    const { opts, operands: all } = splitArgs(args, WRITE_EVERY_OPERAND[name]);
    const operands = activeJudge.namesEntries && MODE_OPERAND.has(name) && !opts.includes('--reference') && !modeGivenAsOption(name, opts) ? all.slice(1) : all;
    const follow = !WRITE_ACTS_ON_LINK.has(name) && !(WRITE_NO_DEREF.has(name) && changesLinkItself(opts, name));
    const kind = WRITE_METADATA.has(name) ? 'metadata' : WRITE_REMOVES.has(name) ? 'removed' : 'changed';
    for (const p of operands) {
      const d = judged(kind, p, follow, true, true);
      const f = d ? take({ what: name, path: d }) : null;
      if (f) return f;
    }
    return null;
  }
  if (name === 'tar' || name === 'gtar' || name === 'bsdtar') for (const text of tarCommandTexts(args, name)) { const inner = shellOf(text, depth); if (inner) return inner; }
  const extra = extraCommand(name, args);
  if (extra !== undefined) return extra;
  if (name === 'mv') {
    const { shorts, longs, operands, values } = parseGetopt(args, 'tS', (n) => isTargetDirOption(n) || longIs(n, '--suffix', 4));
    const dirs = values.filter(([key]) => isTargetDirOption(key)).map(([, value]) => value);
    const sources = dirs.length ? operands : operands.slice(0, -1);
    const targets = dirs.length ? dirs : operands.slice(-1);
    const entered = noTargetDir(shorts, longs) ? false : 'dir'; // with -T the target is replaced even when it is a link to a directory
    // the source of a move, kind 'moved' (firstChanged with the same follow, under another kind)
    const movedFirst = (list) => {
      for (const p of list) {
        const d = judged('moved', p, false, true, true);
        const f = d ? take({ what: name, path: d }) : null;
        if (f) return f;
      }
      return null;
    };
    if (activeJudge.namesEntries) { // the claim judge: a move into a directory claims the file it writes there
      const moved = movedFirst(sources);
      if (moved) return moved;
      for (const t of targets) {
        const d = changedIn(t, entered, true);
        for (const p of d ? intoTarget(t, d, sources, dirs.includes(t), false, noTargetDir(shorts, longs)) : []) { const f = hit(p); if (f) return f; }
      }
      return null;
    }
    return hit(movedFirst(sources) ?? targets.map((t) => changedIn(t, entered, true)).find(Boolean)); // a source link is moved itself, a target link to a directory is entered
  }
  if (name === 'cp' || name === 'install' || name === 'ln' || name === 'link' || name === 'rsync') {
    // rsync: -e, -f, -B, -M and -T take a value (-t is --times there, so it names no target directory). Only the claim judge reads these value
    // words and the long options of install and rsync; the other judges keep the option lists of e4d3aa9cb0.
    const claims = activeJudge.namesEntries;
    const valueLetters = name === 'rsync' ? (claims ? 'efBMT' : '') : `tS${name === 'install' ? 'mog' : ''}`;
    const takesLong = (n) => (name === 'rsync'
      ? claims && RSYNC_VALUE_LONG.has(n)
      : isTargetDirOption(n) || longIs(n, '--suffix', 4) || (claims && name === 'install' && (longIs(n, '--mode', 3) || longIs(n, '--owner', 3) || longIs(n, '--group', 3))));
    const { shorts, longs, operands, values } = parseGetopt(args, valueLetters, takesLong);
    const dirs = values.filter(([key]) => isTargetDirOption(key)).map(([, value]) => value);
    const directories = name === 'install' && (shorts.includes('d') || longs.some((l) => longIs(l, '--directory', 5)));
    const targets = dirs.length ? dirs : directories ? operands : operands.length >= 2 ? [operands[operands.length - 1]] : [];
    const sources = dirs.length ? operands : operands.slice(0, -1);
    // A plain cp onto /dev/null and the other pseudo devices only writes data into them, like a redirect. Options that attach attributes or replace the target (-a, -p, --preserve, -l, -s, -b, --remove-destination) stay refused.
    const plainCopy = name === 'cp' && !shorts.some((c) => 'aplsb'.includes(c)) && !longs.some((o) => /^--(?:archive|preserve|attributes-only|remove-destination|link|symbolic-link|backup)/.test(o));
    // -T replaces the target itself (not for rsync, where -T takes a value). ln -n replaces a link to a directory, not a real one, which is entered as
    // without -n: the claim judge tells the two apart by lstat, the other judges replace the target as before. cp writes through a link to a file, the others replace it.
    const lnNoDereference = name === 'ln' && (shorts.includes('n') || longs.some((o) => longIs(o, '--no-dereference', 6)));
    const isLinkTarget = (p) => {
      if (endsWithSeparator(p)) return false;
      const abs = activeJudge.locate(p, false, true, scanCwd);
      return abs !== null && activeJudge.isSymlink(abs);
    };
    const replacing = (p) => name !== 'rsync' && (noTargetDir(shorts, longs) || (lnNoDereference && (!claims || isLinkTarget(p))));
    for (const p of targets) {
      const replaces = replacing(p);
      const follow = name === 'cp' && !longs.some((o) => longIs(o, '--remove-destination', 8)) ? true : replaces ? false : 'dir';
      const d = changedIn(p, follow, !plainCopy);
      if (!d || (plainCopy && activeJudge.sinkDevice(d))) continue;
      if (activeJudge.namesEntries && directories) continue; // the claim judge claims no directory that install -d makes
      const paths = activeJudge.namesEntries ? intoTarget(p, d, sources, dirs.includes(p), name === 'rsync', replaces) : [d];
      for (const x of paths) { const f = hit(x); if (f) return f; }
    }
    return null;
  }
  if (name === 'dd') {
    for (const a of args) if (a.startsWith('of=')) { const f = hit(written(a.slice(3))); if (f) return f; }
    return null;
  }
  if (name === 'tee' || name === 'sponge') {
    for (const p of splitArgs(args).operands) { const f = hit(written(p)); if (f) return f; }
    return null;
  }
  if (name === 'sed') return hit(firstChanged(sedInPlaceFiles(args), args.some((a) => longIs(a, '--follow-symlinks', 4)))); // without that option (or an abbreviation of it: --fo is the shortest) sed replaces a link by a file
  if (name === 'perl') return hit(firstChanged(perlInPlaceFiles(args), false));
  if (name === 'find') {
    const starts = [];
    let i = 0;
    for (; i < args.length; i++) {
      const a = args[i];
      if (a === '-D' || a === '-O') { i++; continue; }
      if (a === '!' || a === '(' || (a.startsWith('-') && !/^-[HLP]$|^-O\d$/.test(a))) break;
      if (!a.startsWith('-')) starts.push(a);
    }
    const followLinks = args.some((a) => a === '-L' || a === '-H');
    const start = starts.map((d) => judged('feed', d, followLinks, true, false)).find(Boolean) ?? null;
    // The content judge only: a start it cannot place stands in for {} too, since an -exec writes where it lands and is judged by the kind of that writer.
    const unplacedStart = isContentJudge() ? starts.find((d) => activeJudge.locate(d, followLinks, true, scanCwd) === null) : undefined;
    for (let k = i; k < args.length; k++) {
      const a = args[k];
      // The claim judge names no start directory: -delete and -exec act on the entries the walk finds, which it cannot name.
      if (a === '-delete' && start && !activeJudge.namesEntries) { const f = take({ what: 'find -delete', path: start }); if (f) return f; }
      if (/^-f(?:print0?|printf|ls)$/.test(a) && args[k + 1] !== undefined) { const d = written(args[k + 1]); const f = d ? take({ what: `find ${a}`, path: d }) : null; if (f) return f; }
      if (/^-(?:exec|execdir|ok|okdir)$/.test(a)) {
        let end = k + 1;
        while (end < args.length && args[end] !== ';' && args[end] !== '+') end++;
        // The claim judge leaves out the words that hold {} (each entry the walk finds, which it cannot name) and keeps the others; the other judges put the start directory in place of {}.
        const words = args.slice(k + 1, end);
        // The content judge also puts an unplaced start in place of {} and keeps every word, so the writer that the -exec gives that path is judged.
        const lists = [activeJudge.namesEntries ? words.filter((x) => !x.includes('{}')) : words.map((x) => (start ? x.split('{}').join(start) : x))];
        if (unplacedStart !== undefined) lists.push(words.map((x) => x.split('{}').join(unplacedStart)));
        for (const list of lists) {
          const also = [];
          const inner = unwrapCommand(list, new Set(), WRITE_WRAPPERS, also);
          const found = inner && (writeCommand(inner.name, inner.args, [], depth) ?? writeAlso(also, depth));
          if (found) return found.unread ? found : { what: `find -exec ${inner.name}`, path: found.path };
        }
        k = end;
      }
    }
    return null;
  }
  const nests = name === 'eval' || name === 'ssh' || name === 'su' || WRITE_SHELLS.has(name);
  if (!nests) return null;
  if (depth >= MAX_WRITE_DEPTH) { // beyond the depth limit a visible /dev path is refused, and so is a text the tokenizer cannot read to its end; anything else passes
    const t = tokenizeBash(args.join(' '));
    const label = unreadLabel(t);
    if (label) return take({ what: label, unread: true });
    return take(activeJudge.nested(`${name} (nested too deep to inspect)`, t.tokens, scanCwd));
  }
  if (name === 'eval') { const text = (args[0] === '--' ? args.slice(1) : args).join(' '); return text ? shellOf(text, depth) : null; } // -- ends the options of the builtin
  if (name === 'su') { // the last shell text counts, as getopt keeps it: -c, --command, --session-command, in a cluster (-lc TEXT) or after =
    const text = lastShellText(args, 0, SU_SHELL_TEXT);
    return text !== undefined ? shellOf(text, depth) : null;
  }
  if (name === 'ssh') { // the remote command runs on another machine, which has its own /dev and no guard of ours
    const withValue = ['-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-b', '-c', '-e', '-m', '-O', '-Q', '-S', '-W', '-w', '-B', '-E', '-I'];
    let i = 0;
    const skipOptions = () => { while (i < args.length && args[i].startsWith('-')) i += withValue.includes(args[i]) ? 2 : 1; };
    skipOptions();
    i++; // the host
    skipOptions();
    if (i < args.length) return shellOf(args.slice(i).join(' '), depth);
  }
  for (const text of fed) { const found = shellOf(text, depth); if (found && WRITE_SHELLS.has(name)) return found; if (found && name === 'ssh') return found; }
  if (WRITE_SHELLS.has(name)) {
    const { opts, operands } = splitArgs(args, ['-o', '-O', '--rcfile', '--init-file']);
    if (opts.some((o) => /^-[A-Za-z]*c[A-Za-z]*$/.test(o))) return operands.length ? shellOf(operands[0], depth) : null;
  }
  return null;
}

// The here-document of the redirection that starts at `start`: an index per list of here-documents, built once (a search per redirection is quadratic).
const heredocIndexes = new WeakMap();
function heredocAt(heredocs, start) {
  let index = heredocIndexes.get(heredocs);
  if (!index) {
    index = new Map();
    for (const h of heredocs) if (!index.has(h.redirStart)) index.set(h.redirStart, h);
    heredocIndexes.set(heredocs, index);
  }
  return index.get(start);
}

// The delimiter of xargs -d CHAR or --delimiter (attached, in a cluster of short options, or as the next word); undefined when a is not that option.
// A letter before d that takes a value (or an optional one) ends the cluster, so a d in the value of that letter is no delimiter.
function xargsDelimiterOf(a, next, spec) {
  if (a.startsWith('--')) {
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (!longIs(name, '--delimiter', 3)) return undefined;
    return eq > 0 ? a.slice(eq + 1) : next;
  }
  for (let k = 1; k < a.length; k++) {
    if (a[k] === 'd') return k + 1 < a.length ? a.slice(k + 1) : next;
    if (spec.val.includes(`-${a[k]}`) || spec.opt?.includes(a[k])) return undefined;
  }
  return undefined;
}

// The character xargs reads as its delimiter: one character, or a C escape (\a \b \f \n \r \t \v \\, octal \NNN, hex \xHH); null when it reads none.
const xargsDelimiterChar = (value) => {
  if (value.length === 1) return value;
  const numeric = /^\\(?:([0-7]{1,3})|x([0-9a-fA-F]{1,2}))$/.exec(value);
  if (numeric) return String.fromCharCode(numeric[1] !== undefined ? parseInt(numeric[1], 8) : parseInt(numeric[2], 16));
  const named = { '\\a': '\x07', '\\b': '\b', '\\f': '\f', '\\n': '\n', '\\r': '\r', '\\t': '\t', '\\v': '\v', '\\\\': '\\' };
  return Object.hasOwn(named, value) ? named[value] : null;
};

// The words xargs makes of its input: an unquoted blank or newline ends a word, quote characters are removed, and a backslash outside quotes keeps the next character (inside quotes it is an ordinary character, as GNU xargs reads it).
const xargsWords = (text, delim) => {
  const delimChar = delim === undefined ? null : xargsDelimiterChar(delim);
  if (delimChar !== null) return text.split(delimChar); // with -d, quotes and backslashes are ordinary characters and only the delimiter ends a word
  const words = [];
  let word = '';
  let inWord = false;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === null && (c === ' ' || c === '\t' || c === '\n')) { if (inWord) words.push(word); word = ''; inWord = false; }
    else if (quote === null && (c === '"' || c === "'")) { quote = c; inWord = true; }
    else if (c === quote) quote = null;
    else if (c === '\\' && quote === null) { word += text[++i] ?? ''; inWord = true; }
    else { word += c; inWord = true; }
  }
  if (inWord) words.push(word);
  return words;
};

// The first path the judge keeps among the words that here-strings and here-documents hand to xargs, read from the directory in force as a feeder's word is.
const fedPathIn = (texts, delim) => {
  for (const text of texts) for (const word of xargsWords(text, delim)) { const path = changedIn(word); if (path) return path; }
  return null;
};

// Findings in a command list. The heredocs of the whole text are looked up by the offset of their redirection.
function scanTokens(tokens, heredocs, depth) {
  if (depth > MAX_WRITE_DEPTH) return take(activeJudge.nested('a nested command', tokens, scanCwd));
  const ticks = backtickTexts.get(tokens);
  if (ticks !== undefined) { // read again as a text of its own, so that its here-documents are found at the right offsets; a cd in it runs in a subshell
    const outer = scanCwd;
    const found = shellOf(ticks, depth - 1);
    scanCwd = outer;
    return found;
  }
  let words = [];
  let fed = [];
  let pipeDev = null; // a /dev path among the words of the command before the last pipe
  let wordDev = null; // a /dev path among the words of the current command
  let pipeUnknown = null; // a word of the command before the last pipe that the judge cannot place (an expansion, ~, a relative path with no directory in force): xargs writes it where it stands
  let wordUnknown = null; // the same for the current command
  let isFind = false; // the current command has find among its words
  let timeWords = new Set(); // indexes of the words that are a plain unquoted time
  let afterPipe = false; // the current command follows a pipe, where time is no keyword
  let redirected = false; // the current command has a redirection before the word: time is no keyword after it
  let afterOr = false; // the current command follows ||: it runs only when the one before failed
  let afterAnd = false; // the current command follows &&: it runs only when the one before succeeded
  let afterCase = false; // the current command follows the pattern of a branch of a case
  let chainBase = NO_DIR; // the directory before the first cd of a chain of && (NO_DIR: none yet)
  let afterPipeOp = false; // the current command follows a pipe operator (unlike afterPipe, a group or a condition does not clear it)
  const dirStack = []; // the directory in force at each open parenthesis: a subshell leaves it behind
  const groupDirs = []; // the same at each open group or compound command ({, if, while, until, for, case): one that is piped or put in the background runs in a subshell, one after && or || may not run
  let bodyLine = false; // such a newline is part of the current command: a cd of it that ends in a protected /dev directory still counts as run
  const flush = (op) => {
    // in a protected /dev directory a newline after then, else or do ends no command either, so that a cd away that may not run is read as such
    const bodyOpens = ['then', 'else', 'do'].includes(words[words.length - 1]) && words.every((w) => WRITE_LEADING.has(w)) && Boolean(protectedDir(scanCwd));
    if (op === '\n' && !redirected && (!words.length || bodyOpens)) { bodyLine ||= bodyOpens; return null; } // after an operator or a case pattern a newline ends no command
    const mayNotRun = afterOr || afterCase || ['then', 'else', 'elif', 'do'].includes(words[0]);
    let opened = false; // the command opens a group or a compound command, whose first command is no member of a pipeline itself
    for (const w of words) {
      if (WRITE_GROUP_OPEN.has(w)) {
        groupDirs.push({ dir: scanCwd, piped: !opened && afterPipeOp, maybe: !opened && (afterAnd || mayNotRun), bodyLine });
        opened = true;
      } else if (!WRITE_LEADING.has(w)) break;
    }
    if (WRITE_GROUP_CLOSE.has(words[0]) && groupDirs.length) {
      const group = groupDirs.pop();
      const { dir, piped, maybe } = group;
      if (piped || op === '|' || op === '|&' || op === '&') scanCwd = dir; // a subshell leaves the directory as it was
      else if (maybe && scanCwd !== dir && !(group.bodyLine && protectedDir(scanCwd))) scanCwd = null; // the group may not have run
    }
    const also = []; // the -c texts of flock and runuser, checked besides the command they run
    const unwrapped = words.length ? unwrapCommand(words, timeWords, WRITE_WRAPPERS, also) : null;
    let found = null;
    if (unwrapped) {
      const inForce = scanCwd;
      if (unwrapped.dir !== undefined) scanCwd = unwrapped.dir; // env -C: the directory of the wrapped command only
      found = writeCommand(unwrapped.name, unwrapped.args, fed, depth) ?? writeAlso(also, depth);
      // the path from the pipe lands at the end of the arguments, or in the place of the replace string of xargs -I
      const feedDev = pipeDev ?? (unwrapped.xargs && !found ? fedPathIn(fed, unwrapped.delim) : null); // the path xargs reads from a pipe, or from a here-string or here-document
      if (!found && unwrapped.xargs && feedDev) {
        // A judge that reads paths lexically gets the piped path itself: the placeholder below has a NUL byte, which it cannot read.
        const place = activeJudge.lexicalMembers ? feedDev : '/dev/\u0000';
        const piped = unwrapped.replace ? unwrapped.args.map((a) => a.split(unwrapped.replace).join(place)) : [...unwrapped.args, place];
        if (writeCommand(unwrapped.name, piped, [], depth)) found = { what: `xargs ${unwrapped.name}`, path: feedDev };
      }
      if (unwrapped.xargs && pipeUnknown !== null) { // a word the judge cannot place is judged by the kind of the writer that xargs gives it to
        const piped = unwrapped.replace ? unwrapped.args.map((a) => a.split(unwrapped.replace).join(pipeUnknown)) : [...unwrapped.args, pipeUnknown];
        if (writeCommand(unwrapped.name, piped, [], depth)) found ??= { what: `xargs ${unwrapped.name}`, path: pipeUnknown };
      }
      scanCwd = inForce;
    }
    // A cd in a pipeline or in the background runs in a subshell, so the directory stays (the last command of a pipeline too: lastpipe is off in a script).
    // One that may not run (after ||, after && when the chain ends, in the body of then, else, elif or do, in a branch of a case) leaves the directory unknown.
    if (unwrapped && (unwrapped.name === 'cd' || unwrapped.name === 'pushd' || unwrapped.name === 'popd') && (opened || !afterPipeOp) && op !== '|' && op !== '|&' && op !== '&') {
      const before = scanCwd;
      if (afterAnd && chainBase === NO_DIR) chainBase = scanCwd;
      changeDir(unwrapped.name, unwrapped.args);
      if (mayNotRun && scanCwd !== before && !(bodyLine && protectedDir(scanCwd))) scanCwd = null; // it may not run: unknown unless it keeps the directory
    }
    if (op !== '&&' && chainBase !== NO_DIR) { if (scanCwd !== chainBase) scanCwd = null; chainBase = NO_DIR; } // the chain of && ended: the directory is the one before it, or unknown
    pipeDev = (op === '|' || op === '|&') && unwrapped && WRITE_FEEDERS.has(unwrapped.name) ? wordDev : null;
    pipeUnknown = (op === '|' || op === '|&') && unwrapped && WRITE_FEEDERS.has(unwrapped.name) ? wordUnknown : null;
    words = [];
    fed = [];
    wordDev = null;
    wordUnknown = null;
    isFind = false;
    timeWords = new Set();
    redirected = false;
    bodyLine = false;
    afterPipe = op === '|' || op === '|&';
    afterOr = op === '||';
    afterAnd = op === '&&';
    afterCase = false;
    afterPipeOp = op === '|' || op === '|&';
    return found;
  };
  const subs = (word) => { // a cd inside $( ) and <( ) runs in a subshell and leaves the directory of the command as it was
    const outer = scanCwd;
    for (const list of subLists(word.parts)) { const found = scanTokens(list, heredocs, depth + 1); scanCwd = outer; if (found) return found; }
    return null;
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'op') {
      const found = flush(t.value);
      if (found) return found;
      if (t.value === '(') dirStack.push(scanCwd);
      else if (t.value === ')') { if (dirStack.length) scanCwd = dirStack.pop(); else afterCase = true; } // an unmatched parenthesis ends the pattern of a branch of a case
      continue;
    }
    if (t.type === 'word') {
      const found = subs(t);
      if (found) return found;
      const text = wordText(t);
      if (!afterPipe && !redirected && text === 'time' && t.parts.length === 1 && t.parts[0].kind === 'lit' && t.parts[0].text === 'time') timeWords.add(words.length);
      words.push(text);
      if (t.parts.length === 1 && t.parts[0].kind === 'lit' && WRITE_OPENERS.has(text)) afterPipe = false; // a group or a condition after a pipe starts a list of its own, where time is the keyword again
      if (baseName(text) === 'find') isFind = true;
      if (!(isFind && FIND_REFERENCE.test(words[words.length - 2] ?? ''))) { // the file after find -newer is only compared with
        const feeder = words.length > 1 && WRITE_FEEDERS.has(baseName(words[0])); // the arguments of a feeder are read from the directory in force
        wordDev ??= feeder ? feedIn(text) : lexicalIn(text);
        if (feeder && isContentJudge() && activeJudge.locate(text, true, true, scanCwd) === null) wordUnknown ??= text; // the content judge: a word it cannot place is judged as a write where xargs sends it
      }
      continue;
    }
    if (t.type !== 'redir') continue;
    redirected = true;
    if (t.value === '<<' || t.value === '<<-') {
      const doc = heredocAt(heredocs, t.start);
      if (doc) fed.push(doc.body);
      continue;
    }
    const target = tokens[i + 1]?.type === 'word' ? tokens[++i] : null;
    if (!target) continue;
    const found = subs(target);
    if (found) return found;
    const text = wordText(target);
    if (t.value === '<<<') { fed.push(text); continue; }
    const writes = ['>', '>>', '>|', '&>', '&>>', '<>'].includes(t.value) || (t.value === '>&' && !/^(?:\d+|-)$/.test(text));
    const path = writes ? written(text) : null;
    const f = path ? take({ what: `redirect \`${t.value}\``, path }) : null;
    if (f) return f;
  }
  return flush(null);
}

// Command lists nested in the parts of a word: $( ), ` `, <( ) and >( ), also inside "..." and ${...}.
const backtickTexts = new WeakMap(); // token list of a `...` part -> its text after unescaping: the offsets of those tokens are relative to that text, not to the whole command
export function subLists(parts, out = []) {
  for (const p of parts) {
    if (p.kind === 'backtick') backtickTexts.set(p.tokens, p.text.replace(/\\([`\\$])/g, '$1'));
    if (p.tokens) out.push(p.tokens);
    else if (p.parts) subLists(p.parts, out);
  }
  return out;
}

// $( ) in the body of an unquoted here-document runs, whatever command the document is fed to.
function scanHeredocs(heredocs, depth) {
  for (const h of heredocs) {
    if (!h.parts) continue;
    for (const list of subLists(h.parts)) { const found = scanTokens(list, heredocs, depth + 1); if (found) return found; }
  }
  return null;
}

// The label of a text the tokenizer cannot read to its end, the labels of the git guard: a nest past MAX_NESTING, or an arithmetic end that bash
// may read two ways or cannot end, or a here-document delimiter whose ANSI-C escapes do not decode (what: '<<'), or a nested here-document
// body the tokenizer did not read. Such a text is refused whole: the part the tokenizer did not read may hold a write under /dev. A redirection
// operator that a backslash-newline splits is refused with the delimiter label.
function unreadLabel(parsed) {
  const e = parsed.errors.find((x) => x.kind === 'too-deep' || x.kind === 'ambiguous');
  if (e) {
    if (e.kind === 'too-deep') return 'nest too deep to inspect';
    return e.what === '<<' ? 'ambiguous here-document delimiter to inspect' : 'ambiguous arithmetic end to inspect';
  }
  if (parsed.heredocs.some((h) => h.unread)) return 'unread nested here-document body to inspect';
  return null;
}

// The paths of the archive members of one command, each joined with the extraction directories. The /dev judge keeps the members that
// reach /dev (archiveMemberInDev); the lexical judge names every member path.
function archiveTargets(dirs, members) {
  if (!activeJudge.lexicalMembers) return [archiveMemberInDev(dirs.filter((d) => d.startsWith('/')), members)];
  const absolute = dirs.filter((d) => isAbsolutePath(d));
  return members.flatMap((m) => (m.startsWith('/') ? [changedIn(m)] : absolute.map((d) => changedIn(joinDir(d, m)))));
}

// The first path of a list that the walk keeps as a finding of this command (take on each, in order), or null.
function takeEach(what, paths) {
  for (const path of paths) {
    const f = path ? take({ what, path }) : null;
    if (f) return f;
  }
  return null;
}

// The first path of the values (the paths of a write tool, relative to cwd) that the judge keeps for a changing write, or null.
export function changedPath(values, { cwd, judge }) {
  activeJudge = judge;
  judge.begin();
  scanCwd = normalizeCwd(cwd);
  for (const value of values) {
    const path = changed(value);
    if (path) return path;
  }
  return null;
}

// A drive-letter path (C:\dir or C:/dir): handled with the win32 rules. A path that starts with a slash: the POSIX rules.
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

function isAbsolutePath(p) {
  return p.startsWith('/') || DRIVE_PATH.test(p);
}

// A trailing separator: a slash, and in a drive-letter path a backslash too.
function endsWithSeparator(p) {
  return p.endsWith('/') || (DRIVE_PATH.test(p) && p.endsWith('\\'));
}

// The lexical absolute form of an absolute path, with no trailing separator except at a root.
function absoluteDir(p) {
  return DRIVE_PATH.test(p) ? winDir(win32.normalize(p)) : posix.normalize(p).replace(/\/+$/, '') || '/';
}

// The directory that rel names from from, an absolute path of either flavour.
function joinDir(from, rel) {
  return DRIVE_PATH.test(from) ? winDir(win32.join(from, rel)) : posix.normalize(`${from}/${rel}`).replace(/\/+$/, '') || '/';
}

// C:\ keeps its separator; any other trailing separator goes.
function winDir(p) {
  return p.length > 3 ? p.replace(/[\\/]+$/, '') : p;
}

// The working directory of a scan: an absolute path, else none (undefined).
function normalizeCwd(cwd) {
  return typeof cwd === 'string' && !cwd.includes('\u0000') && isAbsolutePath(cwd) ? absoluteDir(cwd) : undefined;
}

// The judge that keeps every path the command names, as a lexical absolute path, read from the working directory of the call. It keeps
// no judgement of its own: the TDD guard reads which of the paths are source files. A text it cannot read is unread.
export const anyPathJudge = {
  lexicalMembers: true,
  begin() {},
  locate(raw, _follow, resolve, cwd) {
    if (raw === '' || raw.includes('\u0000') || raw.startsWith('~')) return null;
    if (isAbsolutePath(raw)) return absoluteDir(raw);
    if (!resolve || typeof cwd !== 'string') return null;
    return joinDir(cwd, raw);
  },
  keep: (kind) => kind !== 'metadata', // a mode, owner, ACL or time change of a file is no write of its content
  unknown: () => null,
  protectedDir: () => false,
  sinkDevice: () => false,
  nested: (what) => ({ what, unread: true }),
  // the claim judge tells a link from a directory for ln -n; lstat, so the link itself is read
  isSymlink: (path) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } },
};

// More findings than this in one command are not read one by one: the rest is unread.
const MAX_WRITE_FINDINGS = 256;

/**
 * The write targets of a Bash command, in command order. Each finding is `{what, path}` for a path the judge keeps, or
 * `{what, unread: true}` for a text the scanner cannot read to its end. `first: true` returns the first finding only.
 * The walk runs once per finding (each run passes over the findings of the runs before it), so the findings never depend on a
 * shared state between runs. Errors propagate to the caller.
 */
export function bashWriteTargets(tokenized, { cwd, judge = anyPathJudge, first = false } = {}) {
  const label = unreadLabel(tokenized);
  if (label) return [{ what: label, unread: true }];
  const found = [];
  for (;;) {
    const next = walkCommand(tokenized, cwd, judge, found.length);
    if (next === null) return found;
    found.push(next);
    if (first) return found;
    if (found.length >= MAX_WRITE_FINDINGS) return [...found, { what: 'too many writes to inspect', unread: true }];
  }
}

// One walk of the command: the finding after the `skip` findings of the earlier walks, or null when there is none.
function walkCommand(tokenized, cwd, judge, skip) {
  activeJudge = judge;
  judge.begin();
  scanCwd = normalizeCwd(cwd);
  emitted = 0;
  skipped = skip;
  return scanTokens(tokenized.tokens, tokenized.heredocs, 0) ?? scanHeredocs(tokenized.heredocs, 0);
}
