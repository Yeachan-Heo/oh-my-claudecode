/**
 * The user's own private paths (OMC_JEV_COMPACT_PRIVATE_PATHS, comma separated) in what the Jev points send and
 * log; the compaction module (hooks/jev-compaction.mjs) reads the same key for its own text. A listed path and
 * what is under it becomes PRIVATE_PATH_MARKER; without a usable entry nothing changes.
 *
 * A path is read in any letter case, a run of slashes and backslashes of any length is one separator, and a leading
 * ~/ also stands for the home directory. A path with a drive letter is also read in its Git Bash form (/c/...) and its
 * WSL form (/mnt/c/...). A separator may also be percent-encoded (%2F, %5C, encoded once, twice or three times) or written as a JSON or JavaScript escape (a \u or \x escape of / or \, after up to eight
 * backslashes). A listed path counts only up to the end of a name (not as the start of a longer one, nor before a
 * dot and more of the name); what stands before it is not checked, so a relative entry also counts after a
 * separator ("./name/a"). An entry shorter than three characters without its trailing separators ("/", "C:", "~/")
 * is skipped: it would hide too much. The first 200 entries are read. Only the name of a path is hidden, not what
 * was read from a file under it (pruningExcerpt withholds the excerpt of a private file). Not recognized: any other
 * percent-encoded character, HTML entities, base64,
 * environment variables ($HOME, %USERPROFILE%), "." and ".." segments
 * inside a path and a path written relative to a directory above the listed one.
 */

import { homedir } from 'node:os';
import { driveForms } from './jev-mask.mjs';
import { holdsPartOfKey, withheldText } from './jev-key-check.mjs';

/** What a private path becomes. */
export const PRIVATE_PATH_MARKER = '[private path]';

// How many entries of the list are read: the time of the mask grows with their number.
const MAX_ENTRIES = 200;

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
 * A function that returns its text with the private paths of this environment replaced, or undefined when the
 * environment lists none. A marker that is already in the text stays as it is.
 */
export function privatePathMask(env) {
  const forms = String(env.OMC_JEV_COMPACT_PRIVATE_PATHS ?? '')
    .split(',')
    .slice(0, MAX_ENTRIES)
    .map((entry) => normalize(entry.trim()))
    // Only an entry with a name after "~/" stands for a home directory: "~" and "~/" are short entries, skipped below.
    .flatMap((entry) => (entry.startsWith('~/') ? [entry, ...homeDirectories(env).map((home) => normalize(home + entry.slice(1)))] : [entry]))
    // An entry shorter than three characters ("/", "C:", "~/") is skipped; its other spellings are not added to it.
    .filter((entry) => entry.length >= 3)
    .flatMap(driveForms);
  if (forms.length === 0) return undefined;
  const sources = [...new Set(forms)].map((form) => {
    const body = form.split('/').map(escapeRegExp).join('/+');
    // "/..." starts at the first separator of a run only, so the scan of a long run is linear; any other entry may
    // follow one ("./name", "file:///C:/...").
    // A form with a drive letter names its place only as a whole name: no name character before it ("bindings/c/src" is not
    // "/c/src", "id:/x" is not "d:/x"). A WSL form ("/mnt/x") has no left boundary: a UNC path has a distribution name before it.
    if (/^[a-z]:/i.test(form)) return `(?<![\\p{L}\\p{N}_-])${body}`;
    if (/^\/[a-z](?:\/|$)/i.test(form)) return `(?<![\\p{L}\\p{N}_/-])${body}`;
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

// A shell call: its command is not read for the paths it names, so its result is withheld while an entry is set.
const SHELL_TOOLS = new Set(['bash', 'powershell', 'monitor']);
// A search that is given no path searches the directory the call runs in.
const SEARCH_TOOLS = new Set(['grep', 'glob']);
const ABSOLUTE_PATH = /^(?:[\\/]|~|[a-z]:)/i;
const textsOf = (value) => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(textsOf) : []);

/**
 * The excerpt that context-pruning sends for a tool result of `call` ({ tool, input, cwd }): the text with the private paths
 * hidden, or nothing when the result may be the contents of a private file. Nothing is sent for a shell call; for a call
 * whose input names a private path (file_path, path, pattern, command, ...); and for a call that reaches a file relative to
 * the directory it runs in (a relative file_path, or a Grep or Glob without a path) while that directory is private or not
 * known. The name and the start of the text are withheld together. The mask runs before anything is cut, so a cut cannot
 * leave a part of a path.
 */
export function pruningExcerpt(text, call, env) {
  const hide = privatePathMask(env);
  if (!hide) return text;
  const { tool, input, cwd } = call ?? {};
  const name = String(tool ?? '').toLowerCase();
  if (SHELL_TOOLS.has(name)) return '';
  if (textsOf(input).some((value) => hide(value) !== value)) return '';
  const paths = [input?.file_path, input?.path].filter((value) => typeof value === 'string' && value !== '');
  const reachesCwd = paths.length > 0 ? paths.some((value) => !ABSOLUTE_PATH.test(value)) : SEARCH_TOOLS.has(name);
  if (reachesCwd && (typeof cwd !== 'string' || hide(cwd) !== cwd)) return '';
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
