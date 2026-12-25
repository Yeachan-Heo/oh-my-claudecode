/* global process */
// /dev guard for the shell checks (opt-in: OMC_SHELL_CHECKS=1, no switch of its own; it runs wherever the shell checks run).
//
// Denies a Bash command, or a Write, Edit, MultiEdit or NotebookEdit call, that deletes, moves, overwrites, truncates, re-owns or
// recreates a path under /dev: a deleted or replaced /dev/null breaks the whole machine. Redirects to /dev/null, /dev/zero, /dev/full,
// /dev/random, /dev/urandom, /dev/stdout, /dev/stderr, /dev/tty, /dev/fd/N, /dev/tcp/... and /dev/udp/... and reads from /dev as the
// source of cp, install and ln stay allowed (/dev/stdin, other terminals and serial ports are refused: a write can reach something real).
// The scanner (bash-write-targets.mjs) lists the write targets of the command; this module keeps those under /dev, following the symbolic
// links of the file system, and refuses the first one. A text the scanner cannot read to its end (a nest past MAX_NESTING, an ambiguous
// arithmetic end, an ambiguous here-document delimiter, or a nested here-document whose body was not read) is refused whole.
// Every function is fail-open at the call site: the hook catches anything thrown.
//
// Also refused with a path under /dev: mkfs*, mke2fs, wipefs (erasing forms), fdisk, sfdisk, gdisk and parted (not their listing forms),
// mkswap, blkdiscard, losetup (not its listing forms and the status of one device), cryptsetup (its actions that only read pass; any other
// action refuses a path under /dev among its operands, except /dev/urandom, /dev/random and /dev/stdin in the key position: the operand
// after the device, and only for luksFormat, luksAddKey, luksRemoveKey and luksChangeKey, which a key is read from),
// tar and bsdtar extracting with -C or --directory, unzip -d, awk and gawk with -i inplace, ed, ex and red, and the commands the scanner
// reads, also behind flock and runuser. One exception: the atomic repair recipe for /dev/null passes when it is the whole command and
// /dev/null is not the character device 1:3.

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { bashWriteTargets, changedPath, subLists, wordText } from './bash-write-targets.mjs';
import { editFileTargets, isEditFileTool } from './edit-file-targets.mjs';

export const DEV_GUARD_CLASS = 'dev-path';
export const DEV_FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** The file writers the /dev check judges: the host's file tools and edit_file. */
export function isDevFileTool(toolName) {
  return DEV_FILE_TOOLS.has(toolName) || isEditFileTool(toolName);
}
const DEV_SINK = /^\/dev\/(?:null|zero|full|random|urandom|stdout|stderr|tty|fd\/\d+|tcp\/.+|udp\/.+)$/; // pseudo devices that redirects, tee and dd of= may write
const DEV_SCRATCH = /^\/dev\/shm\/./; // tmpfs scratch space: ordinary files of the session

// The only command that may recreate /dev/null from a session: atomic (the node never disappears), and allowed only as the whole command
// (only spaces, tabs and newlines around it are ignored: bash keeps a CR or a Unicode space as part of a word, trim() would drop them).
export const DEV_NULL_REPAIR = 'mknod -m 666 /dev/null.new c 1 3 && mv -f /dev/null.new /dev/null';
const DEV_NULL_STATES = new Set(['healthy', 'broken', 'error']);

// State of /dev/null: 'healthy' (the character device 1:3), 'broken' (any other node, or none) or 'error' (the probe cannot tell).
// Reads the node with lstat only (no open, no change); lstat is a parameter so that tests never touch the real /dev.
export function probeDevNull(lstat = lstatSync) {
  try {
    const st = lstat('/dev/null');
    if (!st || typeof st.isCharacterDevice !== 'function') return 'error';
    if (!st.isCharacterDevice()) return 'broken';
    const rdev = BigInt(st.rdev); // Linux encoding: major in bits 8-19 and 32-43, minor in bits 0-7 and 12-31
    const major = ((rdev >> 8n) & 0xfffn) | ((rdev >> 32n) & 0xfffff000n);
    const minor = (rdev & 0xffn) | ((rdev >> 12n) & 0xffffff00n);
    return major === 1n && minor === 3n ? 'healthy' : 'broken';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'broken' : 'error';
  }
}

// The probe result for the repair recipe. Only on Linux (macOS numbers its devices differently and Git Bash has a /dev of its own).
// devNullProbe replaces the real probe (a parameter of the checks, so that tests never touch the real /dev).
function devNullState({ platform, devNullProbe }) {
  if (platform !== 'linux') return 'error';
  try {
    const state = devNullProbe ? devNullProbe() : probeDevNull();
    return DEV_NULL_STATES.has(state) ? state : 'error';
  } catch {
    return 'error';
  }
}


// How many paths the file system may still resolve for the command being scanned; beyond that only the text counts.
let devRealLeft = 0;

// A literal relative path after a cd that the guard cannot follow: it names an unknown file, so strict operations (the ones that replace a file) refuse it.
const devUnknownDir = (value, strict, cwd) => (strict && cwd === null && typeof value === 'string' && value !== '' && !value.startsWith('/') && !value.startsWith('~') && !value.includes('\u0000') ? `${value} (a relative path after a cd that the guard cannot follow)` : null);

// The judge of the /dev guard (the scanner asks it about every write target): a path counts when it is at or under /dev, read through
// the symbolic links of the file system. The budget of the links resolved is reset for each command.
const devJudge = {
  lexicalMembers: false,
  begin() { devRealLeft = 256; },
  locate: (value, follow, resolve, cwd) => devPathOf(value, follow, resolve, cwd),
  keep(kind, path) {
    if (kind === 'written') return !DEV_SINK.test(path) && !DEV_SCRATCH.test(path); // a redirect, tee or dd may not write a pseudo device
    if (kind === 'changedIn' || kind === 'feed' || kind === 'lexical') return !DEV_SCRATCH.test(path) && path !== '/dev/shm'; // the scratch directory itself is a fine place to put files into
    return !DEV_SCRATCH.test(path); // changed: the scratch space is ordinary files of the session
  },
  unknown: (value, strict, cwd) => devUnknownDir(value, strict, cwd),
  // a directory that a cd leaves under /dev keeps the directory known: the relative paths that follow may land there
  protectedDir: (cwd) => { const path = devPathOf(cwd, true, true, cwd); return path !== null && devJudge.keep('changedIn', path); },
  sinkDevice: (path) => DEV_SINK.test(path),
  nested: (what, tokens, cwd) => (devMentions(tokens, cwd) ? { what, path: '/dev' } : null),
};

// The path after the file system has resolved the links and the .. of the directories; the last component only when follow is true, or when follow is 'dir' and
// it is a directory (a link to a directory is entered by mv, cp, install and ln, a link to a file is replaced by them). Null when nothing could be resolved.
function devReal(path, follow) {
  if (devRealLeft-- <= 0) return null;
  const last = posix.basename(path);
  try {
    if (follow === true || path.endsWith('/') || last === '.' || last === '..') return realpathSync.native(path);
    if (follow === 'dir') { const full = realpathSync.native(path); if (statSync(full).isDirectory()) return full; }
  } catch { /* the path does not exist: its directory decides */ }
  try { return posix.join(realpathSync.native(posix.dirname(path)), last); } catch { return null; }
}

// The normalized path when value, read from the directory in force and through symbolic links, is at or under /dev, else null. resolve: false reads the text only.
function devPathOf(value, follow = true, resolve = true, cwd = undefined) {
  const raw = String(value ?? '');
  let path = raw;
  if (!raw.startsWith('/')) {
    if (!resolve || !raw || typeof cwd !== 'string' || raw.includes('\u0000') || raw.startsWith('~')) return null;
    path = `${cwd}/${raw}`;
  }
  // eslint-disable-next-line no-control-regex -- a NUL stands for an expansion in a word text
  const glued = /^\/dev(?=[\u0000*?[])/.test(path) ? `/dev/${path.slice(4)}` : path; // /dev* and /dev$X may name /dev or anything under it
  const lexical = posix.normalize(glued).replace(/\/+$/, '');
  if (lexical === '/dev' || lexical.startsWith('/dev/')) return lexical;
  if (!resolve || glued.includes('\u0000')) return null;
  const real = devReal(glued, follow);
  const resolved = real === null ? '' : posix.normalize(real).replace(/\/+$/, '');
  return resolved === '/dev' || resolved.startsWith('/dev/') ? resolved : null;
}

// eslint-disable-next-line no-control-regex -- a NUL stands for an expansion in a word text
const DEV_MENTION = /\/dev(?:[/*?[\u0000]|$)/;
// A path a redirect, tee or dd may not write (relative to the directory in force, cwd): under /dev and not a pseudo device or scratch file.
const devWritten = (value, cwd) => { const p = devPathOf(value, true, true, cwd); return p && !DEV_SINK.test(p) && !DEV_SCRATCH.test(p) ? p : null; };
// Whether any word of the command list, however deeply nested, shows a /dev path (used where the scanner stops following nesting).
// The file a redirect reads is no mention, and the file it writes only when devWritten refuses it, so 2>/dev/null stays fine.
const devMentions = (tokens, cwd) => tokens.some((t, i) => {
  if (t.type !== 'word') return false;
  const redirect = tokens[i - 1]?.type === 'redir' ? tokens[i - 1].value : null;
  const text = wordText(t);
  const hit = redirect === null ? DEV_MENTION.test(text) : !['<', '<<', '<<-'].includes(redirect) && !!devWritten(text, cwd);
  return hit || subLists(t.parts).some((list) => devMentions(list, cwd));
});


function unreadReason(label) {
  return `Blocked: ${label}. The guard cannot read this text to its end, so it cannot tell whether a command in the part it did not read changes a path under /dev. Split the command into shorter commands, or write the script to a file and run it with a short command.`;
}

// repair: the probe state when the command is the repair recipe (then the refusal says why the exception does not apply).
function devReason(what, path, repair = '') {
  const why = repair === 'healthy' ? 'The repair recipe for /dev/null is refused because /dev/null is a healthy character device 1:3 now. ' : repair === 'error' ? 'The repair recipe for /dev/null is refused because /dev/null could not be checked. ' : '';
  return `Blocked: ${what.startsWith('redirect') ? what : `\`${what}\``} would change ${path}. ${why}Paths under /dev are device nodes (a deleted or replaced /dev/null breaks the whole machine), so commands that delete, move, overwrite, truncate, re-own, format, partition, extract into or recreate them are refused. Redirects to /dev/null, /dev/stdout, /dev/stderr, /dev/tty and /dev/fd/N and reads from /dev stay allowed. If /dev is damaged, do not repair it from this session: tell the owner, who fixes it outside this session. The one exception: only while /dev/null is not the character device 1:3, the exact command \`${DEV_NULL_REPAIR}\` as the whole command is allowed.`;
}

// text without the spaces, tabs and newlines at both ends (a loop: a regular expression over a long run of blanks is quadratic).
function trimBlanks(text) {
  const blank = (c) => c === ' ' || c === '\t' || c === '\n';
  let start = 0;
  let end = text.length;
  while (start < end && blank(text[start])) start++;
  while (end > start && blank(text[end - 1])) end--;
  return text.slice(start, end);
}

// The working directory the /dev guard reads relative paths from: only a POSIX one. A drive-letter directory gives none, as before the scanner read drive letters.
const devCwd = (cwd) => (typeof cwd === 'string' && cwd.startsWith('/') ? cwd : undefined);

// The first /dev finding of a Bash command text (the scanner stops there), or null. A text the scanner cannot read to its end is a finding with unread: true.
export function findDevPathChange(tokenized, { cwd } = {}) {
  return bashWriteTargets(tokenized, { cwd: devCwd(cwd), judge: devJudge, first: true })[0] ?? null;
}

// The Write, Edit, MultiEdit and NotebookEdit tools and edit_file: the same effect as sed -i on the path.
export function checkDevFileTool(toolName, data) {
  try {
    const input = data?.tool_input || data?.toolInput || {};
    const names = [input.file_path, input.notebook_path, ...(isEditFileTool(toolName) && typeof input.input === 'string' ? editFileTargets(input.input) : [])]
      .filter((v) => typeof v === 'string');
    const path = changedPath(names, { cwd: devCwd(data?.cwd), judge: devJudge });
    return path ? { decision: 'deny', reason: `[SHELL CHECK] ${devReason(`${toolName} tool`, path)}`, context: '', checks: [DEV_GUARD_CLASS] } : { decision: 'allow', reason: '', context: '', checks: [] };
  } catch {
    return { decision: 'allow', reason: '', context: '', checks: ['dev-path-error'] }; // visible in checks.jsonl: the guard itself failed
  }
}

// The guard for one Bash command (text; tokenized = tokenizeBash of the text the shell will see): { checks, denial }, denial being the message or ''.
// The repair recipe for /dev/null passes only as the whole command and only while /dev/null is not the character device 1:3.
export function checkBashDevPath(text, tokenized, { platform = process.platform, devNullProbe, cwd } = {}) {
  const checks = [];
  let devHit = null;
  const repair = trimBlanks(text) === DEV_NULL_REPAIR ? devNullState({ platform, devNullProbe }) : '';
  if (repair === 'broken') checks.push('dev-path-repair'); // visible in checks.jsonl: the exception was used
  else {
    try { devHit = findDevPathChange(tokenized, { cwd }); } catch { checks.push('dev-path-error'); } // a failure of the guard is visible in checks.jsonl and lets the other checks run
  }
  if (!devHit) return { checks, denial: '' };
  checks.push(DEV_GUARD_CLASS);
  return { checks, denial: devHit.unread ? unreadReason(devHit.what) : devReason(devHit.what, devHit.path, repair) };
}
