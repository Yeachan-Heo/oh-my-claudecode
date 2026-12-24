/**
 * The user's own private paths (OMC_JEV_COMPACT_PRIVATE_PATHS, comma separated) in what the Jev points send and
 * log; the compaction module (hooks/jev-compaction.mjs) reads the same key for its own text. A listed path and
 * what is under it becomes PRIVATE_PATH_MARKER; without a usable entry nothing changes.
 *
 * A path is read in any letter case, a run of slashes and backslashes of any length is one separator, and a leading
 * ~/ also stands for the home directory. A separator may also be percent-encoded (%2F, %5C, encoded once, twice or three
 * times) or written as a JSON or JavaScript escape (a \u or \x escape of / or \, after up to eight backslashes). A listed
 * path counts only up to the end of a name (not as the start of a longer one, nor before a dot and more of the name).
 *
 * An entry is compared as the user wrote it: a plain match with a whole name at its end, nothing before it checked, as before
 * the drive forms. The forms the mask derives from a drive letter (driveForms; the left boundary of derivedFormLeft in jev-mask.mjs,
 * shared with the compaction hook): a Windows entry gives its Git Bash form (/c/...), its WSL form (/mnt/c/...) and "c:/...", a
 * Git Bash entry gives "c:/..." and its WSL form. A Git Bash form ("/c/...") counts after no name character, ".", "~", "-" or "/"
 * (after a JSON escape letter \n, \t, \r it counts too): so an entry "C:\src" does not hide "bindings/c/src" or "lib/c/src", while
 * an entry "/c/src" hides "bindings/c/src" as before. "c:" and the WSL form have no such boundary: an entry "c:/vault" hides
 * "xc:/vault" (a longer name the mask may hide too).
 * An entry shorter than three characters without its trailing separators ("/", "C:", "~/") is skipped by the mask: it
 * would hide too much. A bare drive ("C:", "/c", "/mnt/c") still counts as an entry for the context-pruning excerpt
 * (pruningExcerpt). The first 200 entries are read.
 *
 * Only the name of a path is hidden by the mask, not what was read from a file under it. pruningExcerpt sends the
 * text of a tool result only for a Read of an explicit file path that lies outside the list: the path is read with ~,
 * ".." and the directory of the call resolved, a drive-less rooted path on the drive of the call, and the file and each
 * listed path with its links resolved (realpath; an error other than a missing path withholds). A relative listed path is read
 * from the directory of the call and from each directory above it, so a relative entry that is a link in a parent counts too; while the directory of the call is not known, Read withholds. A `~` or `~/` entry lists the home directory for this excerpt, though the mask skips it. While any entry is set
 * it sends nothing of any other tool.
 *
 * Not recognized by the mask: any other percent-encoded character, HTML entities, base64, environment variables ($HOME,
 * %USERPROFILE%), "." and ".." segments inside a path, and a path written relative to a directory above the listed one.
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { derivedFormLeft, driveForms, NAME_END } from './jev-mask.mjs';
import { holdsPartOfKey, withheldText } from './jev-key-check.mjs';
import { maskSecretLiterals } from './secret-mask.mjs';

/** What a private path becomes. */
export const PRIVATE_PATH_MARKER = '[private path]';

// How many entries of the list are read: the time of the mask grows with their number.
const MAX_ENTRIES = 200;

// A bare drive as an entry: "C:", "/c" (Git Bash) or "/mnt/c" (WSL).
const BARE_DRIVE = /^(?:[a-z]:|\/[a-z]|\/mnt\/[a-z])$/i;
// A Windows drive or a rooted path: a path that does not need the directory of a call to be read.
const ABSOLUTE_PATH = /^(?:[\\/]|[a-z]:)/i;
// "C:x": a path relative to the current directory of drive C, which the hook does not know.
const DRIVE_RELATIVE = /^[a-z]:(?![\\/])/i;
// "/cygdrive/c/...": the Cygwin spelling of a drive.
const CYGDRIVE = /^\/cygdrive\/([a-z])(?=\/|$)/i;
// The errors of a path that names no file: nothing is there, so nothing can be read through it.
const MISSING = new Set(['ENOENT', 'ENOTDIR']);

// The home directories a leading ~ stands for; a system that cannot tell one adds none.
const homeDirectories = (env) => {
  let own;
  try { own = homedir(); } catch { own = undefined; }
  return [own, env.USERPROFILE || env.HOME].filter(Boolean);
};

// A separator written another way than "/": a JSON or JavaScript escape, a run of backslashes or a percent encoding.
// The escape comes first, as it starts with backslashes, and they are bounded, so the scan is linear. There is no
// repetition over the alternatives: a long run of separators cannot exhaust the stack of the expression.
const WRITTEN_SEPARATOR = /\\{1,8}(?:u00|x)(?:2f|5c)|\\+|%(?:25){0,2}(?:2f|5c)/gi;
// The text with each of them as slashes of the same length: a match has the same place in both.
const flatten = (text) => text.replace(WRITTEN_SEPARATOR, (separator) => '/'.repeat(separator.length));
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A path as the mask compares it: every separator a single "/", none at the end.
const normalize = (path) => flatten(path).replace(/\/+/g, '/').replace(/\/$/, '');

/**
 * The entries of OMC_JEV_COMPACT_PRIVATE_PATHS that the mask reads: the first MAX_ENTRIES of them, trimmed, in order.
 * Empty entries stay in the list.
 */
export function privatePathEntries(env) {
  return String(env.OMC_JEV_COMPACT_PRIVATE_PATHS ?? '').split(',').slice(0, MAX_ENTRIES).map((entry) => entry.trim());
}

// The list as the masked text reads it: each entry masked with the stored secret literals. A secret is masked whole before a listed path
// is looked for, so an entry that holds a secret matches the text the mask left.
function maskedListEnv(env, literals) {
  if (literals.length === 0) return env;
  return { ...env, OMC_JEV_COMPACT_PRIVATE_PATHS: privatePathEntries(env).map((entry) => maskSecretLiterals(entry, literals)).join(',') };
}

/**
 * A function that returns its text with the private paths of this environment replaced, or undefined when the
 * environment lists none. A marker that is already in the text stays as it is.
 *
 * `bareDrives` also counts a bare drive entry ("C:\", "/c", "/mnt/c") that the entry length rule would skip; the excerpt
 * of context-pruning reads the list with it, so a list that holds only a drive is not empty. `extra` adds entries that are
 * not in the list (the real paths of its links, see pruningExcerpt).
 */
export function privatePathMask(env, { bareDrives = false, extra = [] } = {}) {
  const typed = [...privatePathEntries(env), ...extra]
    .map((entry) => normalize(entry.trim()))
    // Only an entry with a name after "~/" stands for a home directory: "~" and "~/" are short entries, skipped below.
    .flatMap((entry) => (entry.startsWith('~/') ? [entry, ...homeDirectories(env).map((home) => normalize(home + entry.slice(1)))] : [entry]))
    // An entry shorter than three characters ("/", "~/", "ab") is skipped; a bare drive is skipped too unless it is counted.
    .filter((entry) => entry.length >= 3 || (bareDrives && BARE_DRIVE.test(entry)));
  // The drive forms derived from a letter of an entry: only these get the left boundary of derivedFormLeft (jev-mask.mjs).
  const derived = typed.flatMap((entry) => driveForms(entry).slice(1));
  const forms = [...new Set([...typed, ...derived])];
  if (forms.length === 0) return undefined;
  const written = new Set(typed);
  const sources = forms.map((form) => {
    const body = form.split('/').map(escapeRegExp).join('/+');
    // "/..." starts at the first separator of a run only, so the scan of a long run is linear; any other entry may
    // follow one ("./name", "file:///C:/...").
    if (written.has(form)) return form.startsWith('/') ? `(?<!/)${body}` : body;
    // A form derived from a drive letter has the left boundary of jev-mask.mjs (derivedFormLeft), the same one the hook reads. A "/..."
    // form without one ("/mnt/c/...") starts at the first separator of a run only, as a typed "/..." entry does: without it every position
    // of a long run is tried, which is quadratic.
    const left = derivedFormLeft(form);
    return `${left || (form.startsWith('/') ? '(?<!/)' : '')}${body}`;
  });
  // The path, what is under it to the end of the token, and never a part of a longer name.
  const listed = new RegExp(
    `(?:${sources.join('|')})(?:/[^\\s"'\\x60;|&<>(),]*)?${NAME_END}`,
    'giu',
  );
  const hide = (text) => {
    let out = '';
    let done = 0;
    for (const match of flatten(text).matchAll(listed)) {
      out += text.slice(done, match.index) + PRIVATE_PATH_MARKER;
      done = match.index + match[0].length;
    }
    return out + text.slice(done);
  };
  return (text) => text.split(PRIVATE_PATH_MARKER).map(hide).join(PRIVATE_PATH_MARKER);
}

// The directory of a file path with "." and ".." resolved and the root or the drive kept: "C:\a\..\b" is "C:/b".
// Applied to an absolute path only, so a ".." above the root stays at the root.
function dotSegments(path) {
  const drive = /^[a-z]:/i.exec(path)?.[0] ?? '';
  const rest = path.slice(drive.length);
  const root = /^[\\/]/.test(rest) ? '/' : '';
  const kept = [];
  for (const part of rest.split(/[\\/]+/)) {
    if (part === '' || part === '.') continue;
    if (part === '..') kept.pop();
    else kept.push(part);
  }
  return `${drive}${root}${kept.join('/')}`;
}

// A path with a leading ~ read as the home it stands for (every home of this environment); undefined for "~name". A backslash after
// the ~ is a separator as well, as the mask reads it, so it is read as a slash too ("~\\notes" is "~/notes" on every system).
function expandHome(path, env) {
  if (path === '~' || path.startsWith('~/') || path.startsWith('~\\')) return homeDirectories(env).map((home) => home + path.slice(1).replace(/\\/g, '/'));
  return path.startsWith('~') ? undefined : [path];
}

// The spellings a Read of `file` may open, read absolute: the path as written and with "." and ".." resolved, for each
// home a leading ~ may stand for. A relative path is read from the directory of the call, a rooted one (\Users\u) on the
// drive of that directory. Undefined when the path cannot be read exactly: an environment variable, an encoded character
// or a URL scheme in it, a "~name", a relative path without a directory that is absolute, or "C:x" (a drive-relative path).
function readPaths(file, cwd, env) {
  if (/[$%]|:\/\//.test(file)) return undefined;
  const cygdrive = CYGDRIVE.exec(file);
  const files = expandHome(cygdrive ? `${cygdrive[1]}:${file.slice(cygdrive[0].length)}` : file, env);
  if (!files) return undefined;
  const dirs = typeof cwd === 'string' ? expandHome(cwd, env) : undefined;
  if (dirs && !dirs.every((dir) => ABSOLUTE_PATH.test(dir))) return undefined;
  const out = [];
  for (const path of files) {
    if (DRIVE_RELATIVE.test(path)) return undefined;
    if (ABSOLUTE_PATH.test(path)) {
      out.push(path, dotSegments(path));
      // A rooted path without a drive ("\Users\u") also names the drive of the directory of the call.
      if (/^[\\/](?![\\/])/.test(path) && dirs) {
        for (const dir of dirs) {
          const drive = /^[a-z]:/i.exec(dir)?.[0];
          if (drive) out.push(drive + path, dotSegments(drive + path));
        }
      }
    } else {
      if (!dirs) return undefined;
      for (const dir of dirs) {
        const joined = `${dir}/${path}`;
        out.push(joined, dotSegments(joined));
      }
    }
  }
  return out;
}

// The real path of `path` (its links resolved); null when nothing is there, undefined on any other read error.
function realPathOf(path) {
  try { return realpathSync.native(path); } catch (error) { return MISSING.has(error?.code) ? null : undefined; }
}

// The real paths of the spellings of a file that exist; undefined on a read error.
function fileRealPaths(paths) {
  const out = [];
  for (const path of paths) {
    const real = realPathOf(path);
    if (real === undefined) return undefined;
    if (real !== null) out.push(real);
  }
  return out;
}

// The directory and each directory above it, as dotSegments spells them ("C:/a/b", "C:/a", "C:/", "/a", "/"). A relative entry names
// a path in any of them, so a link that a parent holds counts too. A UNC directory ("\\wsl$\Ubuntu\home\u") keeps its two leading
// slashes, which dotSegments drops: its chain down to the share ("//wsl$/Ubuntu") is spelled with them too, as Windows reads it.
function directoryChain(dir) {
  const path = dotSegments(dir);
  const drive = /^[a-z]:/i.exec(path)?.[0] ?? '';
  const parts = path.slice(drive.length).split('/').filter(Boolean);
  const chain = [];
  for (let n = parts.length; n >= 0; n--) chain.push(`${drive}/${parts.slice(0, n).join('/')}`.replace(/\/{2,}/g, '/'));
  if (/^[\\/]{2}[^\\/]/.test(dir)) for (let n = parts.length; n >= 2; n--) chain.push(`//${parts.slice(0, n).join('/')}`);
  return chain;
}
// The list holds a home entry ("~" or "~/"): the mask skips it, the excerpt lists the home directory for it.
const homeListed = (env) => String(env.OMC_JEV_COMPACT_PRIVATE_PATHS ?? '').split(',').slice(0, MAX_ENTRIES).some((entry) => /^~[\\/]*$/.test(entry.trim()));
// A relative listed path as it is spelled from the directory of the call and from each directory above it; undefined when that directory
// is not known.
function relativeTo(cwd, entry, env) {
  const dirs = typeof cwd === 'string' ? expandHome(cwd, env) : undefined;
  if (!dirs || !dirs.every((dir) => ABSOLUTE_PATH.test(dir))) return undefined;
  return dirs.flatMap(directoryChain).flatMap((base) => {
    const joined = `${base}/${entry}`;
    return [joined, dotSegments(joined)];
  });
}

// The real paths of the listed paths that exist (a link is the path it points at); undefined on a read error, or when a relative
// entry cannot be read from the directory of the call (the excerpt then withholds). A bare drive is not resolved: "C:" is the
// current directory of that drive.
function listedRealPaths(env, cwd) {
  const out = [];
  for (const entry of String(env.OMC_JEV_COMPACT_PRIVATE_PATHS ?? '').split(',').slice(0, MAX_ENTRIES).map((e) => e.trim())) {
    // A home entry ("~", "~/") lists the home directory here, whatever its length: the mask skips it, the excerpt does not.
    const tilde = entry.startsWith('~');
    const short = normalize(entry);
    if (!tilde && (short.length < 3 || BARE_DRIVE.test(short))) continue;
    const spellings = tilde ? expandHome(entry, env) ?? [] : ABSOLUTE_PATH.test(entry) ? [entry] : relativeTo(cwd, entry, env);
    if (spellings === undefined) return undefined;
    for (const path of spellings) {
      const real = realPathOf(path);
      if (real === undefined) return undefined;
      if (real !== null) out.push(real);
    }
  }
  return out;
}

/**
 * The excerpt that context-pruning sends for a tool result of `call` ({ tool, input, cwd }): the text with the private
 * paths hidden, or nothing. While an entry counts (a bare drive and a `~` count, a short entry alone does not) nothing is sent but the result of a Read whose
 * explicit file_path, read with ~ and ".." resolved against the directory of the call, lies outside every listed path,
 * with its links resolved on both sides. A Read of a path that is listed, relative while the directory of the call is
 * unknown, drive-relative, or written with an environment variable, an encoded character or a URL scheme is withheld, and
 * so is every other tool (Bash, Grep, Glob, Task, Agent, TaskOutput, MCP tools, ...): their input or output may name or hold
 * a private file. With no entry the text comes back as it is.
 *
 * `literals` are the stored secret literals the text is masked with (the caller masks it before this call): the listed paths are
 * looked for in the list masked the same way, so a listed path that holds a secret is hidden whole.
 */
export function pruningExcerpt(text, call, env, literals = []) {
  if (!privatePathMask(env, { bareDrives: true }) && !homeListed(env)) return text;
  if (String(call?.tool ?? '').toLowerCase() !== 'read') return '';
  const file = call?.input?.file_path;
  const written = typeof file === 'string' && file !== '' ? readPaths(file, call.cwd, env) : undefined;
  if (!written) return '';
  const real = fileRealPaths(written);
  const listed = listedRealPaths(env, call.cwd);
  if (!real || !listed) return '';
  const listing = privatePathMask(env, { bareDrives: true, extra: listed }) ?? ((path) => path);
  if ([...written, ...real].some((path) => listing(path) !== path)) return '';
  // The text of a file outside the list: its listed names hidden (a bare drive alone hides no text; see the mask).
  const hide = privatePathMask(maskedListEnv(env, literals)) ?? ((value) => value);
  return hide(text);
}

/**
 * The name of the model a response names, as the log shows it and as `omc doctor jev` shows it: a name that holds part of the
 * API key of `env` is the withheld placeholder (withheldText), checked before the cut, since a key run that the cut would split
 * would leave its first characters in the log. Otherwise private paths hidden (privatePathMask), control characters and runs of
 * white space made one space, cut to 100 characters. Null when the value is not a non-empty string.
 */
export function servedModelForLog(model, env) {
  if (typeof model !== 'string' || model === '') return null;
  const apiKey = env.TYPESAFE_API_KEY || null;
  if (holdsPartOfKey(model, apiKey)) return withheldText(apiKey);
  const hidden = privatePathMask(env)?.(model) ?? model;
  return hidden.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 100);
}
