/**
 * The user's own private paths (OMC_JEV_COMPACT_PRIVATE_PATHS, comma separated) in what the Jev points send and
 * log; the compaction module (hooks/jev-compaction.mjs) reads the same key for its own text. A listed path and
 * what is under it becomes PRIVATE_PATH_MARKER; without a usable entry nothing changes.
 *
 * A path is read in any letter case, a run of slashes and backslashes of any length is one separator, and a leading
 * ~/ also stands for the home directory. A path with a drive letter is also read in its Git Bash form (/c/...) and its
 * WSL form (/mnt/c/...). A separator may also be percent-encoded (%2F, %5C, encoded once, twice or three times) or written
 * as a JSON or JavaScript escape (a \u or \x escape of / or \, after up to eight backslashes). A listed path counts only
 * up to the end of a name (not as the start of a longer one, nor before a dot and more of the name).
 *
 * What stands before a listed path is checked for a drive form only. "C:" has no left boundary. The Git Bash form
 * ("/c/...") counts after a separator, after a JSON escape letter (\n, \t, \r) or at the start, but not after a name
 * character, "." or "~": "bindings/c/src", "./c/src" and "~/c/src" are not C drive. Any other entry counts after a
 * separator too ("./name/a"). An entry shorter than three characters without its trailing separators ("/", "C:", "~/")
 * is skipped by the mask: it would hide too much. A bare drive ("C:", "/c", "/mnt/c") still counts as an entry for the
 * context-pruning excerpt (pruningExcerpt). The first 200 entries are read.
 *
 * Only the name of a path is hidden by the mask, not what was read from a file under it. pruningExcerpt sends the
 * text of a tool result only for a Read of an explicit file path that lies outside the list (after ~, .. and the
 * directory of the call are resolved); while any entry is set it sends nothing of any other tool.
 *
 * Not recognized by the mask: any other percent-encoded character, HTML entities, base64, environment variables ($HOME,
 * %USERPROFILE%), "." and ".." segments inside a path, and a path written relative to a directory above the listed one.
 */

import { homedir } from 'node:os';
import { driveForms } from './jev-mask.mjs';
import { holdsPartOfKey, withheldText } from './jev-key-check.mjs';

/** What a private path becomes. */
export const PRIVATE_PATH_MARKER = '[private path]';

// How many entries of the list are read: the time of the mask grows with their number.
const MAX_ENTRIES = 200;

// A bare drive as an entry: "C:", "/c" (Git Bash) or "/mnt/c" (WSL).
const BARE_DRIVE = /^(?:[a-z]:|\/[a-z]|\/mnt\/[a-z])$/i;
// A Windows drive or a rooted path: a path that does not need the directory of a call to be read.
const ABSOLUTE_PATH = /^(?:[\\/]|[a-z]:)/i;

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

// The left boundary of the Git Bash form "/c/...", read on the flattened text: the start, a character that is not a name,
// "." or "~" (a run of separators is one slash), or a JSON escape letter (\n, \t, \r) behind a separator. The escape is a
// boundary whatever stands before it: the flattened text reads "x\n/c/x" as "x/n/c/x", so "/c/" follows the letter n.
// A folder named n, t or r before "/c/" counts too; that is the price of reading the escape without the JSON text.
const SLASH_DRIVE_BOUNDARY = '(?:(?<![\\p{L}\\p{N}_/.~-])|(?<=\\/[ntr]))';

/**
 * A function that returns its text with the private paths of this environment replaced, or undefined when the
 * environment lists none. A marker that is already in the text stays as it is.
 *
 * `bareDrives` also counts a bare drive entry ("C:\", "/c", "/mnt/c") that the entry length rule would skip; the excerpt
 * of context-pruning reads the list with it, so a list that holds only a drive is not empty.
 */
export function privatePathMask(env, { bareDrives = false } = {}) {
  const forms = String(env.OMC_JEV_COMPACT_PRIVATE_PATHS ?? '')
    .split(',')
    .slice(0, MAX_ENTRIES)
    .map((entry) => normalize(entry.trim()))
    // Only an entry with a name after "~/" stands for a home directory: "~" and "~/" are short entries, skipped below.
    .flatMap((entry) => (entry.startsWith('~/') ? [entry, ...homeDirectories(env).map((home) => normalize(home + entry.slice(1)))] : [entry]))
    // An entry shorter than three characters ("/", "~/", "ab") is skipped; a bare drive is skipped too unless it is counted.
    // Its other spellings are not added to a skipped entry.
    .filter((entry) => entry.length >= 3 || (bareDrives && BARE_DRIVE.test(entry)))
    .flatMap(driveForms);
  if (forms.length === 0) return undefined;
  const sources = [...new Set(forms)].map((form) => {
    const body = form.split('/').map(escapeRegExp).join('/+');
    // "/..." starts at the first separator of a run only, so the scan of a long run is linear; any other entry may
    // follow one ("./name", "file:///C:/...").
    // "C:" names its place without a left boundary. "/c/..." names it as a whole name after a separator (SLASH_DRIVE_BOUNDARY).
    // A WSL form ("/mnt/x") has no left boundary: a UNC path has a distribution name before it.
    if (/^[a-z]:/i.test(form)) return body;
    if (/^\/[a-z](?:\/|$)/i.test(form)) return `${SLASH_DRIVE_BOUNDARY}${body}`;
    return form.startsWith('/') ? `(?<!/)${body}` : body;
  });
  // The path, what is under it to the end of the token, and never a part of a longer name.
  const listed = new RegExp(
    `(?:${sources.join('|')})(?:/[^\\s"'\\x60;|&<>(),]*)?(?![\\p{L}\\p{N}_-]|\\.{1,8}[\\p{L}\\p{N}_-])`,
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

// A path with a leading ~ read as the home it stands for (every home of this environment); undefined for "~name".
function expandHome(path, env) {
  if (path === '~' || path.startsWith('~/') || path.startsWith('~\\')) return homeDirectories(env).map((home) => home + path.slice(1));
  return path.startsWith('~') ? undefined : [path];
}

// The spellings a Read of `file` may open, read absolute: the path as written and with "." and ".." resolved, for each
// home a leading ~ may stand for. A relative path is read from the directory of the call. Undefined when the path cannot
// be read exactly: an environment variable, an encoded character or a URL scheme in it, a "~name", or a relative path
// without a directory that is absolute.
function readPaths(file, cwd, env) {
  if (/[$%]|:\/\//.test(file)) return undefined;
  const files = expandHome(file, env);
  if (!files) return undefined;
  const dirs = typeof cwd === 'string' ? expandHome(cwd, env) : undefined;
  if (dirs && !dirs.every((dir) => ABSOLUTE_PATH.test(dir))) return undefined;
  const out = [];
  for (const path of files) {
    if (ABSOLUTE_PATH.test(path)) {
      out.push(path, dotSegments(path));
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

/**
 * The excerpt that context-pruning sends for a tool result of `call` ({ tool, input, cwd }): the text with the private
 * paths hidden, or nothing. While an entry is set (a bare drive counts) nothing is sent but the result of a Read whose
 * explicit file_path, read with ~ and ".." resolved against the directory of the call, lies outside every listed path.
 * A Read of a path that is listed, relative while the directory of the call is unknown, or written with an environment
 * variable, an encoded character or a URL scheme is withheld, and so is every other tool (Bash, Grep, Glob, Task, Agent,
 * TaskOutput, MCP tools, ...): their input or output may name or hold a private file. With no entry the text comes back as it is.
 */
export function pruningExcerpt(text, call, env) {
  const listing = privatePathMask(env, { bareDrives: true });
  if (!listing) return text;
  if (String(call?.tool ?? '').toLowerCase() !== 'read') return '';
  const file = call?.input?.file_path;
  const paths = typeof file === 'string' && file !== '' ? readPaths(file, call.cwd, env) : undefined;
  if (!paths || paths.some((path) => listing(path) !== path)) return '';
  // The text of a file outside the list: its listed names hidden (a bare drive alone hides no text; see the mask).
  const hide = privatePathMask(env) ?? ((value) => value);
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
