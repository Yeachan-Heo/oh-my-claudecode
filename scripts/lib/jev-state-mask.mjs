/**
 * Secret masking for the state a Jev point sends to the API and keeps in the shadow log: every line that
 * names a secret path is omitted, every string goes through maskSecrets, and the value under a key that
 * names a secret (password, token, ...) is replaced. Fail closed: a state this cannot mask completely
 * (a cycle, too deep, too large, a throwing toJSON) is an error, never a partial result.
 * Two opt-in additions come in as options of maskJevState: the user's own private paths (hidePaths, from
 * jev-private-paths.mjs) and secrets written in prose (prose, from secretProseMask here).
 *
 * No Node imports and no Node APIs, like jev-mask.mjs. The first part of SECRET_PATH (COMPACTION_SECRET_PATH)
 * matches the same strings as the expression in hooks/jev-compaction.mjs, but it is not a textual copy any more:
 * its alternatives are written anchor-first for linear time (a hooks module may import only plain files of its
 * plugin, and the test of that module pins its imports). src/__tests__/jev-state-mask.test.mjs checks the two
 * expressions agree, both ways, on a corpus and on random strings, and checks the timing on long digit and dash runs.
 * src/__tests__/jev-state-mask-lexer.test.mjs checks that SECRET_PATH agrees with the previous expression on a corpus.
 */

import { maskPrivateKeys, maskSecrets } from './jev-mask.mjs';

const pushUtf8Bytes = (bytes, str) => {
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
};
const utf8StringFromBytes = (bytes) => {
  let out = '';
  let p = 0;
  while (p < bytes.length) {
    const b = bytes[p];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      p++;
    } else if ((b & 0xe0) === 0xc0 && p + 1 < bytes.length && (bytes[p + 1] & 0xc0) === 0x80) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[p + 1] & 0x3f));
      p += 2;
    } else if ((b & 0xf0) === 0xe0 && p + 2 < bytes.length && (bytes[p + 1] & 0xc0) === 0x80 && (bytes[p + 2] & 0xc0) === 0x80) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[p + 1] & 0x3f) << 6) | (bytes[p + 2] & 0x3f));
      p += 3;
    } else if ((b & 0xf8) === 0xf0 && p + 3 < bytes.length && (bytes[p + 1] & 0xc0) === 0x80 && (bytes[p + 2] & 0xc0) === 0x80 && (bytes[p + 3] & 0xc0) === 0x80) {
      out += String.fromCodePoint(((b & 0x07) << 18) | ((bytes[p + 1] & 0x3f) << 12) | ((bytes[p + 2] & 0x3f) << 6) | (bytes[p + 3] & 0x3f));
      p += 4;
    } else {
      out += String.fromCharCode(b);
      p++;
    }
  }
  return out;
};

// Secret paths: SSH keys (every file in a .ssh directory but known_hosts*, authorized_keys*, config, config.d/,
// environment, rc and *.pub, and an id_rsa, id_dsa, id_ecdsa or id_ed25519 key anywhere), git and gh credentials,
// Claude Code credentials, AWS credentials, .netrc (_netrc on Windows), .env and .envrc files (not a .example
// template), each also as a renamed copy (a prefix or a copy suffix: old_id_rsa, id_rsa.bak, backup.ssh/,
// .ssh.bak/, .ssh2/, .sshkeys/, old.netrc, backup.env, my-app.env, .env.production.local; a .ssh directory name goes
// on only with a digit, a punctuation mark, a copy word or keys, so .sshuttle/ is not one). A .netrc or .env name starts after a
// separator, a quote, or a shell or prose delimiter, never inside a code identifier (`ctx.env`, `ctx.app.env`). A
// .env name ends before such a delimiter, a glob or backup mark (* ~ #) or a dot that ends a sentence
// (`/repo/.env:2:` of grep, "edit .env, then", "in `.env`."), not before a slash (a `.env/` directory). Every prefix
// and suffix is bounded, so the check stays linear.
const SECRET_BOUNDARY = String.raw`[\s"'\x60\\/=;|&<>()[\]{},:@*]`;
const SECRET_START = String.raw`(?:^|${SECRET_BOUNDARY})`;
const SECRET_NAME = String.raw`[^\s"'\x60\\/=;|&<>()[\]{},:@*]`;
const SECRET_FILE = String.raw`[^\s"'\x60\\/;|&<>()[\]{},:]`;
const SECRET_ENV = String.raw`\.env(?:rc)?(?:[._-](?!example(?![a-z0-9]))[a-z0-9]+){0,4}(?=$|[\s"'\x60;|&<>()[\]{},:!?*~#]|\.(?![a-z0-9_-]))`;
// `SECRET_START` + a bounded prefix before an anchor: the same match read from the anchor itself, so the scan finds the
// anchor first and only checks the bounded prefix there instead of backtracking the prefix from every boundary in the text.
// `next`, when given, is a cheap lookahead that must hold right after the anchor. It is checked before the lookbehind, so a
// digit or dash anchor that the next text cannot complete costs one step, not a backward scan of the prefix.
const boundedBefore = (anchor, prefix, next = '') =>
  `${anchor}${next ? `(?=${next})` : ''}(?:(?<=${SECRET_BOUNDARY}${prefix}${anchor})|(?<=^${prefix}${anchor}))`;
const PATH_PREFIX = String.raw`[^\s"'\\/]{0,80}`;
const SSH_ANCHOR = String.raw`\.ssh`;
const AWS_ANCHOR = String.raw`\.aws`;
const ID_ANCHOR = String.raw`id_(?:rsa|dsa|ecdsa|ed25519)`;
const ENV_NAME_ANCHOR = String.raw`(?:prod|production|dev|development|staging|stage|test|local|secrets?|private|credentials?|app|docker|db|database|api|backup|bak|copy|old|orig|save|[-_0-9])`;
const ENV_NAME_PREFIX = String.raw`[^\s"'\x60\\/=;|&<>()[\]{},:@*.]{0,80}`;
export const COMPACTION_SECRET_PATH = new RegExp([
  `${boundedBefore(SSH_ANCHOR, PATH_PREFIX)}${String.raw`(?:(?:[^a-z\s"'\\/]|bak|backup|old|orig|save|copy|prev|new|tmp|temp|keys?|archive)[^\s"'\\/]{0,80})?[\\/]+(?!known_hosts|authorized_keys|(?:config|environment|rc)(?!${SECRET_FILE})|config\.d[\\/])(?!${SECRET_FILE}{0,255}\.pub(?!${SECRET_FILE}))${SECRET_FILE}+`}`,
  `${boundedBefore(ID_ANCHOR, `${SECRET_NAME}{0,80}`)}${String.raw`(?![a-z])(?!${SECRET_NAME}{0,80}\.pub(?!${SECRET_NAME}))`}`,
  String.raw`\.git-credentials\b`,
  String.raw`${SECRET_START}\.config[\\/]+gh[\\/]+hosts\.ya?ml\b`,
  String.raw`\.credentials\.json\b`,
  `${boundedBefore(AWS_ANCHOR, PATH_PREFIX)}${PATH_PREFIX}${String.raw`[\\/]+credentials\b`}`,
  `${boundedBefore('netrc', `${SECRET_NAME}{0,80}[._]`)}${String.raw`\b`}`,
  `${SECRET_START}${SECRET_ENV}`,
  // a named env file (prod.env, backup.env, my-app.env, x_1.env); its prefix has no dot, so code such as ctx.app.env is not one
  `${boundedBefore(ENV_NAME_ANCHOR, ENV_NAME_PREFIX, String.raw`\.env`)}${SECRET_ENV}`,
].join('|'), 'i');

// More general secret paths than the compaction module knows, for the state of every point (the compaction
// module is not changed): a secrets directory (/run/secrets/x, ./secrets/a, src/secrets/b.ts too: code under
// such a directory is cut as well, on purpose), a file named exactly credentials, and a passwords file
// (passwords, passwords.txt, passwords.kdbx, but not passwords.ts or passwords.test.mjs). A name in code
// (ctx.credentials, credentials.ts, getCredentials(), secretsManager) is none of these.
const PATH_END = String.raw`(?=$|[\s"'\x60;|&<>()[\]{},:!?*~#]|\.(?![a-z0-9_-]))`;
const PASSWORDS_EXT = String.raw`(?:txt|csv|tsv|kdbx?|json|ya?ml|xlsx?|ods|db|sqlite3?|dat|bak|old|enc|gpg|asc)`;
export const SECRET_PATH = new RegExp([
  COMPACTION_SECRET_PATH.source,
  `${SECRET_START}secrets[\\\\/]+${SECRET_FILE}`,
  `[\\\\/]credentials${PATH_END}`,
  `[\\\\/]passwords(?:\\.${PASSWORDS_EXT})?${PATH_END}`,
  `${SECRET_START}passwords\\.${PASSWORDS_EXT}${PATH_END}`,
].join('|'), 'i');

/** What a line that names a secret path becomes (the path and the rest of the line stay out). */
export const SECRET_LINE = '[line omitted: secret path]';
/** What the value under a key that names a secret becomes. */
export const MASKED_VALUE = '***';
/** What a key that names a secret path becomes (numbered when several keys collide). It names no secret word, so a second pass leaves its value alone. */
export const KEY_OMITTED = '[key omitted: path]';
export const MAX_STATE_DEPTH = 64;
export const MAX_STATE_NODES = 50_000;
/**
 * With a window (maxChars), the most characters the mask reads in all: a string counts for at most its window
 * (maxChars + WINDOW_MARGIN + LINE_EXTENSION), once for each time a rule reads it (a string is read at most twice: to
 * classify it and to mask it; the end of an argument of a command is read once more, up to PATH_TAIL, to tell its
 * program, and that counts when it goes beyond the window). A state that needs more is an error, so the work of the mask
 * has a bound that does not depend on the size of the state. Never less than sixteen windows, so a large window that
 * the caller asked for does not refuse a state by its size alone.
 */
export const MAX_STATE_CHARS = 4_000_000;
/** A string longer than maxChars plus this is cut before it is masked: the part beyond is never sent. */
export const WINDOW_MARGIN = 512;
/** How far past the cut the last line of a cut text is read, to find a secret path in it: the rest of a longer line is not read. */
export const LINE_EXTENSION = 4096;
/**
 * How far from its end an argument of a command is read to tell its program (the base name: what follows the last / or \).
 * A path that long is rare (PATH_MAX is 4096 on Linux, a file name is at most 255 characters). An argument longer than this
 * with no separator in its last PATH_TAIL characters has a base name that starts further back: it is taken for a program
 * that takes a password (fail closed: the mask hides more, never less, than it would with the whole argument).
 */
export const PATH_TAIL = 4096;

export class JevStateMaskError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'JevStateMaskError';
  }
}

/** A string of the state that is not empty was replaced whole by SECRET_LINE: what is left says nothing, so the state is not sent. */
export class JevStateFieldOmittedError extends JevStateMaskError {
  constructor(message, options) {
    super(message, options);
    this.name = 'JevStateFieldOmittedError';
  }
}

// A key names a secret when it has one of the strong words (password, passwd, passphrase, secret, token,
// credential, apikey), alone or glued to a prefix (dbpassword, apitoken, clientsecret, mypassphrase), or one of
// the weak words (pass, pwd, cookie, bearer, api key, access key, private key, authorization) between separators,
// camelCase humps or acronym ends (accessToken, DBPassword, api_key, api.key, Client-Secret, AWS_SECRET_ACCESS_KEY,
// password2): a digit run may follow, and the words of "api key" and the like may be set apart by any one
// character that is no letter or digit. The plural counts for the strong words and for "tokens" as the last word
// (accessTokens, refresh_tokens), not for pass and pwd. Not "tokenizer", "secretary", "passwordless", "bypass",
// "compass", "passenger", "passes" or "tokens_used". "secretsManager" and "cookieJar" are secret keys on purpose:
// what they hold is secrets. A key that ends with "tokens" is also a counter (COUNTER_KEY): a number under it stays,
// a string, array or object under it is masked.
const SECRET_KEY = new RegExp(
  '(?:(?:passwords?|passwd|passphrases?|secrets?|token|credentials?|apikeys?)\\d*(?:[^a-z0-9]|$)' +
  '|(?:^|[^a-z0-9])(?:pass|pwds?|cookies?|bearer|api[^a-z0-9]?keys?|access[^a-z0-9]?keys?|private[^a-z0-9]?keys?|client[^a-z0-9]?secrets?|authorization)\\d*(?:[^a-z0-9]|$)' +
  '|tokens\\d*$)',
);
// A number under such a key that counts or measures something (token_count, password_length, tokenBudget) stays, at any
// depth: a number is no text, and a number under a key that names no secret is left as well, so this is no gap that
// the name opens. A string, array or object under a counter key is masked.
const COUNTER_KEY = /(?:tokens|(?:^|[^a-z0-9])(?:count|length|len|budget|usage|size))$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// What a key name does here, all of it: the value under a key that names a secret is replaced (at any depth); a number
// under a key that counts something stays (above); and an exact UUID under the key `session_id` of the state itself
// (its top level: the loop-continuation point puts the id of the session there) stays, which maskSecrets would take for
// a token. No key name lets a string skip a rule of the text mask: under `toolInput`, `args`, in an array or anywhere
// deeper than the top, a `session_id` or a `cwd` is a string like any other (the grid test in
// src/__tests__/jev-state-mask.test.mjs covers every such key at every depth and parent). With a window, a name longer than
// the window is not read at all: it names a secret (see maskJevState).

/**
 * The name of a key as the classification reads it: our own two markers taken out (they name no secret, and
 * "[line omitted: secret path]" would make a second pass see one), the words split at camelCase humps and acronym
 * ends, in lower case. The markers go by exact text (a key that only looks like one, "[key omitted: password]",
 * keeps its words) and the rest is one pass over the key with no backtracking, so the cost grows with the length of
 * the key and no more (maskJevState calls it only for a name that fits the window).
 */
export function normalizeKey(key) {
  const cleaned = key.split(KEY_OMITTED).join('').split(SECRET_LINE).join('');
  // Linear-time acronym splitter: insert underscores at word boundaries without backtracking regexes.
  // Boundaries: (1) uppercase sequence before an uppercase+lowercase pair, (2) lowercase/digit before uppercase.
  const chars = cleaned.split('');
  const result = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const prev = i > 0 ? chars[i - 1] : '';
    const next = i < chars.length - 1 ? chars[i + 1] : '';
    // Insert underscore before uppercase letter if preceded by lowercase/digit or if part of acronym break
    if (c === c.toUpperCase() && c !== c.toLowerCase() && i > 0) {
      const prevIsLower = prev === prev.toLowerCase() && prev !== prev.toUpperCase();
      const prevIsDigit = /[0-9]/.test(prev);
      const nextIsLower = next === next.toLowerCase() && next !== next.toUpperCase();
      const prevIsUpper = prev === prev.toUpperCase() && prev !== prev.toLowerCase();
      // Break before uppercase if preceded by lowercase/digit, or if this is the start of a new acronym (preceded by uppercase, followed by lowercase)
      if (prevIsLower || prevIsDigit || (prevIsUpper && nextIsLower)) {
        result.push('_');
      }
    }
    result.push(c.toLowerCase());
  }
  return result.join('');
}

// What a name says about its value, 'secret' (the value is masked, a number too), 'counter' (a number stays) or false: the
// label of a value. A normalized name is null when the name is longer than the window (see maskJevState): such a name
// cannot be read in full for a cost that stays bounded, so it names a secret.
function secretKindOf(normalized) {
  if (normalized === null) return 'secret';
  if (!SECRET_KEY.test(normalized)) return false;
  return COUNTER_KEY.test(normalized) ? 'counter' : 'secret';
}
// Two labels of the same value (several names beside it): the stricter one wins, so the result does not depend on the
// order of the names. 'secret' beats 'counter' beats false.
function stricter(a, b) {
  return a === 'secret' || b === 'secret' ? 'secret' : a || b;
}

// What becomes of a value: the one place where everything that classifies it meets, used for the value under a key, in a pair
// of an object, in an array and in a pair of two elements. The label says what its name makes of it ('secret', 'counter' or
// false, see stricter) and the argument what its place among the arguments of a command makes of it ('secret' for the
// element after an option whose value is a credential, or 'partial' for an element that holds a credential in part of it, see
// CREDENTIAL_OPTIONS). The order, strongest first, is the same everywhere:
//   1. a secret label or a secret argument: the value is replaced whole, a number too;
//   2. a counter label: a number stays, anything else (a string, an array, an object) is replaced whole;
//   3. a partial argument: the credential in the element is replaced and the rest of the element is judged by the
//      text rules. It applies only when 1 and 2 do not: a label always decides over a partial argument;
//   4. nothing: a string goes through the text rules, an array or an object is walked, a number stays.
// Returns 'secret', 'counter', 'partial', or false.
export function treatment(label, argument) {
  const whole = stricter(label, argument === 'secret' ? 'secret' : false);
  return whole || argument || false;
}

// Pairs: the value of { name: 'DB_PASSWORD', value: x }, { key: 'apiToken', value: x }, { Name, Value },
// { ParameterKey, ParameterValue } and the second element of a ['Authorization', 'Basic abc'] pair is masked when the
// name is a secret name, "pass" too (the same word as a key masks the value of the key, and Object.entries turns a key and
// its value into such a pair, so a list of results such as ['pass', 'fail'] loses its second element: that is the price).
const PAIR_NAME = new Set(['name', 'key', 'parameter_key']);
const PAIR_VALUE = new Set(['value', 'parameter_value']);
// Options of a command line that carry a credential, in ONE table: the rules for the text (maskOptions) and the rules for an array
// of arguments (secretArguments) are both built from it, so an option that one of them knows is known to the other in every way it
// can be written:
//   - apart: the value is the next word or argument (`--user u:p`, `-u u:p`, `-p x`);
//   - joined: a long name with `=` (`--user=u:p`), a short letter with the value stuck to it (`-uu:p`, `-px`) or with `=` (`-u=u:p`);
//   - in a cluster of flags that take no value, the letter last (`-sSu u:p`, `-sSuu:p`);
//   - in text, the value or the whole option in quotes (a quoted value runs to its closing quote, white space included), a backslash
//     before a space, each element quoted (`'-u' 'u:p'`, `"-p", "x"`); in an array the element is the value, white space and quotes
//     included. After `--` nothing changes: what looks like an option is masked all the same (fail closed).
// A long name is read in any case, a short letter is case sensitive (`-U` is not `-u`, and `-P` of mysql takes a port). `value` is 'all'
// (the value is the credential) or 'user' (`name:password`: the password, the part after the first colon, is). `program`: the option
// is a credential only after a program of this kind in the same command (in an array: before it in the list; in text: before it in
// the same command, which a new line, `|`, `;` or `&` outside quotes ends), as -p is for the programs that take the password after it: the
// mysql family, sshpass and the `login` subcommand of LOGIN_TOOLS (ssh -p is not). `flags` are the short flags of the program that take no
// value and may stand before the letter in a cluster.
// To know another option, add a row here: both paths and the grid test (src/__tests__/jev-state-mask-options.test.mjs) take it from it.
export const PROGRAMS = Object.freeze({
  password: Object.freeze(['mysql', 'mysqldump', 'mysqladmin', 'mariadb', 'sshpass']),
  curl: Object.freeze(['curl']),
  'redis-cli': Object.freeze(['redis-cli']),
});
// The tools whose `login` subcommand takes the password after -p: docker login -p, podman, buildah, nerdctl, skopeo and oc login -p, and
// helm registry login -p. A `login` word is a program only after one of them, with the global options of the tool between them
// (`docker --context x login -p`, read by createLoginReader), so `git log -S login -p f` and `docker run --name login -p 80:80` keep
// their -p. In text the words are read by maskOptions/lexShell's programSeenAt; in an array by secretArguments, element by element.
const LOGIN_TOOLS = ['docker', 'podman', 'buildah', 'nerdctl', 'skopeo', 'oc'];
const LOGIN_TOOL_NAME = new RegExp(`^(?:${LOGIN_TOOLS.join('|')})(?![a-z0-9_])`, 'i');
const HELM_NAME = /^helm(?![a-z0-9_])/i;
// A login tool is a shell word of its own, possibly with a path before it and an .exe suffix: `'docker' login`, `/usr/bin/docker login`.
const LOGIN_TOOL_WORD = new RegExp(`(?:^|[^A-Za-z0-9_])(?:${LOGIN_TOOLS.join('|')})(?:\\.exe)?$`, 'i');
const HELM_WORD = /(?:^|[^A-Za-z0-9_])helm(?:\.exe)?$/i;
const LOGIN_WORD = /^login$/i;
const REGISTRY_WORD = /^registry$/i;
// The word of a command substitution (`$(...)`, a backtick, `<(...)`) in text: its text is unknown, so no reading names it (see createLoginReader).
const SUBSTITUTION = '\u0000';
// The login subcommand, read one word at a time, in text and in an array alike, after its tool. Options may stand between them
// (`docker --context x login`, `helm --debug registry login`, `helm registry --debug login`), and an option without `=` may take the
// next word as its value. A word cannot show which, so every reading keeps both (see feed). A word that is neither an option, nor the
// value of one, nor `registry` after helm ends the reading: `docker --context x run --name login -p 80:80` is no login. A value that
// looks like a tool (`helm --kube-context prod-oc registry login`) is only a value, and a reading that starts at it runs beside the others.
// Fail closed: an option that takes no value also takes the next word as one, so `docker --debug run login -p 80:80` is masked too; the
// options of the tools are not listed, so the two cannot be told apart.
// `start` is { direct, helm } for a word that starts a login tool: direct when `login` may follow it, helm when `registry` may. A word
// with no base name is both (secretArguments). `value` is SUBSTITUTION for a command substitution: a word of unknown text, which may be
// the value of an option and is absent otherwise. feed returns the positions of the tools whose login the word is (an array, possibly
// empty). The caller calls reset when two words are not adjacent in their command.
// A reading is a state: its flags (direct, helm, after registry, waiting for a value). Readings in one state read every later word alike,
// so only the earliest tool of each state is kept: programSeenAt needs only the earliest tool named in a command before an offset. The
// states are therefore at most 16, however many tools the words name.
const READ_DIRECT = 1;
const READ_HELM = 2;
const READ_AFTER_REGISTRY = 4;
const READ_PENDING = 8;
const NO_TOOLS = Object.freeze([]);
function createLoginReader() {
  // slot[flags] is the earliest tool mark of the reading with these flags, or -1: 16 slots, one per set of the four flags
  let slot = new Int32Array(16).fill(-1);
  let next = new Int32Array(16);
  // whether slot holds a reading, and whether next does (set while it is filled)
  let any = false;
  let nextAny = false;
  const put = (table, flags, mark) => {
    if (table[flags] === -1 || mark < table[flags]) table[flags] = mark;
    nextAny = true;
  };
  return {
    reset() {
      slot.fill(-1);
      any = false;
    },
    feed(value, mark, start) {
      // no reading is open and the word starts no tool: nothing to read (the common case, so it costs no more than this)
      if (!any && start === null) return NO_TOOLS;
      const substitution = value === SUBSTITUTION;
      const login = LOGIN_WORD.test(value);
      const dash = value.startsWith('-');
      const registry = REGISTRY_WORD.test(value);
      let tools = NO_TOOLS;
      next.fill(-1);
      nextAny = false;
      for (let flags = 0; flags < 16; flags++) {
        const m = slot[flags];
        if (m === -1) continue;
        if (flags & READ_PENDING) {
          // the word is the value of the option before it
          put(next, flags & ~READ_PENDING, m);
          if (substitution) put(next, flags, m);
        } else if (substitution) {
          put(next, flags, m);
        } else if ((flags & (READ_DIRECT | READ_AFTER_REGISTRY)) && login) {
          if (tools === NO_TOOLS) tools = [];
          tools.push(m);
        } else if (dash) {
          put(next, flags, m);
          if (!value.includes('=')) put(next, flags | READ_PENDING, m);
        } else if ((flags & READ_HELM) && !(flags & READ_AFTER_REGISTRY) && registry) {
          put(next, flags | READ_AFTER_REGISTRY, m);
        }
      }
      if (start !== null) put(next, (start.direct ? READ_DIRECT : 0) | (start.helm ? READ_HELM : 0), mark);
      [slot, next] = [next, slot];
      any = nextAny;
      return tools;
    },
  };
}
// The start of a login tool in text: a word that is docker, podman, ... or helm, as a shell word of its own (see createLoginReader).
const textLoginStart = (value) => {
  const direct = LOGIN_TOOL_WORD.test(value);
  const helm = !direct && HELM_WORD.test(value);
  return direct || helm ? { direct, helm } : null;
};
const CURL_FLAGS = '0123469aBfgGhiIjJklLMnNOpqRsSvVZ#';
const MYSQL_FLAGS = '?ABbCcEfGHiILnNoqrstTUvVwWX';
export const CREDENTIAL_OPTIONS = Object.freeze([
  { names: Object.freeze(['password', 'passwd', 'pass', 'token', 'secret', 'api-key', 'apikey', 'access-token', 'auth-token', 'client-secret', 'http-password', 'ftp-password', 'proxy-password', 'oauth2-bearer', 'cookie']), value: 'all' },
  { names: Object.freeze(['user', 'proxy-user']), value: 'user' },
  { letter: 'u', flags: CURL_FLAGS, value: 'user' },
  { letter: 'U', flags: CURL_FLAGS, value: 'user', program: 'curl' },
  { letter: 'b', flags: CURL_FLAGS, value: 'all', program: 'curl' },
  { letter: 'p', flags: MYSQL_FLAGS, value: 'all', program: 'password' },
  { letter: 'a', flags: '', value: 'all', program: 'redis-cli' },
].map(Object.freeze));

const PROGRAM_KINDS = Object.keys(PROGRAMS);
// What the program of a command looks like: in an array the base name of an argument (see programsOf), in text a word of its own.
const PROGRAM_NAME = Object.fromEntries(PROGRAM_KINDS.map((kind) => [kind, new RegExp(`^(?:${PROGRAMS[kind].join('|')})(?![a-z0-9_])`, 'i')]));
// In text: a program of the kind, as a word of its own (what the lexer reports, see lexShell).
const PROGRAM_WORD = Object.fromEntries(PROGRAM_KINDS.map((kind) => [kind, new RegExp(`(?<![A-Za-z0-9_])(?:${PROGRAMS[kind].join('|')})(?![A-Za-z0-9_])`, 'i')]));
const OPTION_RULES = CREDENTIAL_OPTIONS.map((option) => {
  const long = option.names !== undefined;
  const name = long ? `--(?:${option.names.join('|')})` : `-${option.flags ? `[${option.flags}]*` : ''}${option.letter}`;
  const flags = long ? 'i' : '';
  return {
    program: option.program,
    value: option.value,
    // an argument that is the option alone: the value is the next argument
    alone: new RegExp(`^${name}$`, flags),
    // an argument that holds the option and its value: the first group stays, the rest is the value
    joined: new RegExp(`^(${name}${long ? '=' : ''})([\\s\\S]+)$`, flags),
    // text: the option at the start of a word (after white space, a quote or the start of the text); a long name ends before what follows it
    text: new RegExp(`(?<![^\\s'"])${name}${long ? `(?=[=\\s'",]|$)` : ''}`, `g${flags}`),
    long,
  };
});

/**
 * The credential of a value of an option, replaced: all of it ('all'), or the password of `name:password` ('user': the part after the
 * first colon; no colon, or nothing after it, leaves the value as it is). A value in quotes keeps its closing quote, and what closes a
 * list or a call after it (a "-u", "name:password", of a list written out as text), so that the quotes of the text stay in pairs.
 * `closeAt(i)` tells where the quote that opens at index i of the value closes (-1: nowhere), as the lexer reads it.
 */
function maskCredential(kind, value, closeAt = (i) => lexShell(value).closeAt(i)) {
  if (kind === 'all') return MASKED_VALUE;
  const colon = value.indexOf(':');
  if (colon === -1) return value;
  // the value may open with an = (-u='name:password'), then the quote, which a $ may stand before ($'name:password')
  let at = value[0] === '=' ? 1 : 0;
  if (value[at] === '$' && value[at + 1] === "'") at++;
  const quote = value[at] === "'" || value[at] === '"' ? value[at] : '';
  const close = quote ? closeAt(at) : -1;
  if (close !== -1 && colon < close) {
    if (colon === close - 1) return value;
    const after = value.slice(close + 1);
    return value.slice(0, colon + 1) + MASKED_VALUE + quote + (/^[,\])}]*$/.test(after) ? after : '');
  }
  return colon === value.length - 1 ? value : value.slice(0, colon + 1) + MASKED_VALUE;
}

/**
 * The first index at or after `i` that is no blank and no line continuation: the shell removes a backslash that ends a line (LF or CRLF),
 * so the value of an option may start on the next line.
 */
function skipJoins(text, i, comma) {
  for (;;) {
    i = skipBlanks(text, i, comma);
    if (text[i] !== '\\') return i;
    if (text[i + 1] === '\n' || text[i + 1] === '\r') i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2;
    else return i;
  }
}

/**
 * The first index at or after `i` past the line continuations (LF or CRLF) that stand there, with no blank skipped: after `--password=` a
 * blank ends the empty value, so `--password= --token x` keeps `--token` (the shell takes `--password=\<LF>x` as `--password=x`).
 */
function skipLineJoins(text, i) {
  while (text[i] === '\\') {
    if (text[i + 1] === '\n') i += 2;
    else if (text[i + 1] === '\r' && text[i + 2] === '\n') i += 3;
    else break;
  }
  return i;
}

/** The first index at or after `i` that is no space or tab (and no comma, between the elements of a list written out as text). */
function skipBlanks(text, i, comma) {
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || (comma && text[i] === ','))) i++;
  return i;
}

// The kinds of region that the lexer opens. A quote of an outer shell holds the text of an inner one (sh -c "mysql -p x") or of JSON:
// the pass does not read inside it (OPAQUE), and a word that starts there ends at its close.
const SQ = 1;
const ANSI = 2;
const DQ = 3;
const SUB = 4;
const BACK = 5;
const GROUP = 6;
const LEX_MAX_DEPTH = 64;
const WHITE = /\s/;

/**
 * THE lexer of this file: one linear pass over a text as a POSIX shell reads it, with no backtracking, and every rule that needs the
 * end of a quote, the end of a word, the end of a command or the program of a command asks it (nothing else looks for one). It knows
 * single quotes (no escapes inside), double quotes (a backslash escapes the next character, `$(` and a back quote open a region
 * inside), ANSI-C quotes $'...' (a backslash escapes), a backslash outside quotes (it is part of the word), `$(...)`, back quotes and
 * (...) groups, and a word is what runs to white space outside all of these: `a"b c"d` is one word. A command ends at a new line,
 * `;`, `&` or `|` that is outside quotes, and a region of commands ($( ), ` ` and ( )) is a command of its own whose end gives the
 * outer command back, so `curl $(a; b) -U u:p` is still curl. A quote that never closes runs to the end of the text (fail closed), and
 * so does everything beyond the nesting depth LEX_MAX_DEPTH. Returns:
 *   closeAt(i)       the index of the quote that closes the quote opening at i, or -1;
 *   wordEnd(start)   the end of the word that starts at `start`; a word that starts inside the quotes of an outer shell ends at their
 *                    close, and a quote or a backslash in that text, which is a shell of its own, takes the rest of it (fail closed);
 *   programSeenAt(kind)  a function that tells, at an offset (they only grow), whether a program of the kind (PROGRAMS) was named in
 *                    the same command before it; a program counts inside quotes too.
 */
function lexShell(text) {
  const n = text.length;
  // close[i] is one more than the index of the character that closes the region opened at i (-1: it opened and never closes, 0: none opened)
  const close = new Int32Array(n + 1);
  const wordJoinAt = new Uint8Array(n + 1);
  const regionOpen = [];
  const regionKind = [];
  const regionParent = [];
  const regionClose = [];
  const stack = [];
  // pairs of [index, what]: 0 a command ends, 1 a region of commands opens, 2 it closes,
  // 3 a command inside a quoted script ends, 4 a quoted script opens, 5 it closes
  const marks = [];
  let tooDeep = -1;
  let rawDepth = 0;
  let flatDepth = 0;
  const skipContinuations = (at, limit = n) => {
    let p = at;
    while (p < limit && text[p] === '\\' && (text[p + 1] === '\n' || text[p + 1] === '\r')) {
      p += text[p + 1] === '\r' && text[p + 2] === '\n' ? 3 : 2;
    }
    return p;
  };
  // The `(` `{` or `'` of a `$(`, `${` or $'` opener, with escaped newlines between it and the `$` joined away
  const dollarOpenerAt = (at, limit = n) => skipContinuations(at + 1, limit);
  const arithmeticOpenAt = (opener, limit = n) => {
    if (opener < 0 || text[opener] !== '(') return -1;
    const second = skipContinuations(opener + 1, limit);
    return second < limit && text[second] === '(' ? second : -1;
  };
  // A run of blanks whose escaped newlines are joined away, as Bash reads `f(\` newline `)` and `f()` alike
  const blanksWithContinuations = (from, to, blanks = /[ \t\n\r]/) => {
    for (let p = from; p < to;) {
      if (blanks.test(text[p])) { p++; continue; }
      const next = skipContinuations(p, to);
      if (next === p) return false;
      p = next;
    }
    return true;
  };
  const caseTerminatorEnd = (at, limit = n) => {
    if (text[at] !== ';') return -1;
    const p = skipContinuations(at + 1, limit);
    if (p >= limit) return -1;
    if (text[p] === '&') return p + 1;
    if (text[p] !== ';') return -1;
    const q = skipContinuations(p + 1, limit);
    if (q < limit && text[q] === '&') return q + 1;
    return p + 1;
  };
  const previousLogicalIndex = (at, idx) => {
    let p = idx - 1;
    while (p >= at) {
      if (text[p] === '\n' && p - 2 >= at && text[p - 1] === '\r' && text[p - 2] === '\\') { p -= 3; continue; }
      if (text[p] === '\n' && p - 1 >= at && text[p - 1] === '\\') { p -= 2; continue; }
      if (text[p] === '\r' && p - 1 >= at && text[p - 1] === '\\') { p -= 2; continue; }
      break;
    }
    return p;
  };
  const assignmentNameAt = (from, to) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(text.slice(from, to).replace(/\\(?:\r\n|\r|\n)/g, ''));
  const open = (kind, at) => {
    if (stack.length >= LEX_MAX_DEPTH) {
      tooDeep = at;
      return;
    }
    regionParent.push(stack.length > 0 ? stack[stack.length - 1] : -1);
    stack.push(regionOpen.length);
    regionOpen.push(at);
    regionKind.push(kind);
    regionClose.push(-1);
    close[at] = -1;
    marks.push(at, kind >= SUB ? 1 : 4);
  };
  const shut = (at) => {
    const id = stack.pop();
    regionClose[id] = at;
    close[regionOpen[id]] = at + 1;
    wordJoinAt[at + 1] = 1;
    marks.push(at, regionKind[id] >= SUB ? 2 : 5);
  };
  // Parser state for each command region (the top and every $( ), ` ` and ( ) region).
  const makeShellState = (pendingHeredocs, arrayData = false) => ({
    commandStart: true, atWordStart: true, cases: [], timePrefix: false, pendingHeredocs, groupOpen: -1, functionPending: false, redirectionPending: false, redirectionWord: false, redirectionSaved: false, arrayData,
    wordStartCommand: false, assignmentName: false, assignmentWord: false, wordStartIndex: -1,
  });
  const shellStates = [makeShellState([])];
  const shellState = () => shellStates[shellStates.length - 1];
  const pushShellState = (isolated = true, groupOpen = -1, arrayData = false) => {
    const parent = shellState();
    shellStates.push(makeShellState(isolated ? [] : parent.pendingHeredocs, arrayData));
    shellState().groupOpen = groupOpen;
  };
  const consumeWord = (state) => {
    state.commandStart = false;
    state.atWordStart = false;
    const frame = state.cases[state.cases.length - 1];
    if (frame && frame.state === 'pattern') frame.start = false;
  };
  const bracketAfter = text.includes('[') ? new Int32Array(n) : null;
  const skipRawArithmeticImpl = (at, limit = n, record = true) => {
    if (tooDeep >= 0) return limit;
    let k = at;
    let depth = 2;
    while (k < limit && depth > 0) {
      const ch = text[k];
      if (ch === '\\') k += 2;
      else if (ch === "'") {
        k++;
        while (k < limit && text[k] !== "'") k++;
        k++;
      } else if (ch === '"') {
        k = skipRawDoubleQuoted(k, limit, record);
      } else if (ch === '`') {
        k = skipRawBacktick(k, limit, record);
      } else if (ch === '$' && text[k + 1] === "'") {
        k += 2;
        while (k < limit) {
          if (text[k] === '\\') k += 2;
          else if (text[k] === "'") {
            k++;
            break;
          } else k++;
        }
      } else if (ch === '$' && text[k + 1] === '(' && text[k + 2] === '(') {
        k = skipRawArithmetic(k + 3, limit, record);
      } else if (ch === '$' && text[k + 1] === '(') {
        k = skipRawSub(k + 1, limit, record);
      } else if (ch === '$' && text[k + 1] === '{') {
        k = skipRawParameter(k + 2, limit, record);
      } else if (ch === '(') {
        depth++;
        k++;
      } else if (ch === ')') {
        depth--;
        k++;
      } else k++;
    }
    return k;
  };
  const skipRawBacktickImpl = (at, limit = n, record = true) => {
    if (tooDeep >= 0) return limit;
    if (record && stack.length >= LEX_MAX_DEPTH) {
      tooDeep = at;
      return limit;
    }
    if (record) open(BACK, at);
    let k = at + 1;
    let closeAt = -1;
    while (k < limit) {
      const ch = text[k];
      if (ch === '\\') { k += 2; continue; }
      if (ch === '`') {
        closeAt = k;
        k++;
        break;
      }
      if (ch === '$' && text[k + 1] === '(' && text[k + 2] === '(') { k = skipRawArithmetic(k + 3, limit, false); continue; }
      if (ch === '$' && text[k + 1] === '(') { k = skipRawSub(k + 1, limit, false); continue; }
      if (ch === '$' && text[k + 1] === '{') { k = skipRawParameter(k + 2, limit, false); continue; }
      k++;
    }
    if (record) {
      recordNestedSubs(at + 1, closeAt >= 0 ? closeAt : k);
      if (closeAt >= 0) shut(closeAt);
    }
    return k;
  };
  let parenCloseCache = null;
  const rawCloseCache = () => {
    if (parenCloseCache === null) parenCloseCache = new Int32Array(n);
    return parenCloseCache;
  };
  const skipRawSubImpl = (openAt, limit = n, record = true) => {
    if (tooDeep >= 0) return limit;
    if (record && stack.length >= LEX_MAX_DEPTH) {
      tooDeep = openAt;
      return limit;
    }
    const cache = record ? rawCloseCache() : null;
    const cached = cache ? cache[openAt] : 0;
    let end;
    if (cached > 0) {
      const closeAt = cached - 1;
      end = closeAt < limit ? closeAt : limit;
    } else {
      end = flatCloseParen(openAt, limit, false, false, cache);
      if (cache && end < limit && text[end] === ')') cache[openAt] = end + 1;
    }
    if (end < limit && text[end] === ')') {
      if (record) {
        if (stack.length >= LEX_MAX_DEPTH) {
          tooDeep = openAt;
          return limit;
        }
        open(SUB, openAt);
        recordNestedSubs(openAt + 1, end);
        shut(end);
      }
      return end + 1;
    }
    return limit;
  };
  const skipRawParenImpl = (at, limit = n, record = true) => {
    if (tooDeep >= 0) return limit;
    let k = at;
    let depth = 1;
    while (k < limit && depth > 0) {
      const ch = text[k];
      if (ch === '\\') k += 2;
      else if (ch === "'") {
        k++;
        while (k < limit && text[k] !== "'") k++;
        k++;
      } else if (ch === '"') {
        k = skipRawDoubleQuoted(k, limit, record);
      } else if (ch === '`') {
        k = skipRawBacktick(k, limit, record);
      } else if (ch === '$' && text[k + 1] === "'") {
        k += 2;
        while (k < limit) {
          if (text[k] === '\\') k += 2;
          else if (text[k] === "'") {
            k++;
            break;
          } else k++;
        }
      } else if (ch === '$' && text[k + 1] === '(' && text[k + 2] === '(') {
        k = skipRawArithmetic(k + 3, limit, record);
      } else if (ch === '$' && text[k + 1] === '(') {
        k = skipRawSub(k + 1, limit, record);
      } else if (ch === '$' && text[k + 1] === '{') {
        k = skipRawParameter(k + 2, limit, record);
      } else if (ch === '(') {
        depth++;
        k++;
      } else if (ch === ')') {
        depth--;
        k++;
      } else k++;
    }
    return k;
  };
  const skipRawParameterImpl = (at, limit = n, record = true) => {
    if (tooDeep >= 0) return limit;
    let k = at;
    let braces = 1;
    while (k < limit && braces > 0) {
      const ch = text[k];
      const opener = ch === '$' ? dollarOpenerAt(k, limit) : -1;
      if (ch === '\\') k += 2;
      else if (ch === "'") {
        k++;
        while (k < limit && text[k] !== "'") k++;
        k++;
      } else if (ch === '"') {
        k = skipRawDoubleQuoted(k, limit, record);
      } else if (ch === '`') {
        k = skipRawBacktick(k, limit, record);
      } else if (opener >= 0 && text[opener] === "'") {
        k = opener + 1;
        while (k < limit) {
          if (text[k] === '\\') k += 2;
          else if (text[k] === "'") {
            k++;
            break;
          } else k++;
        }
      } else if (arithmeticOpenAt(opener, limit) >= 0) {
        k = Math.min(skipRawArithmetic(arithmeticOpenAt(opener, limit) + 1, limit, record), limit);
      } else if (opener >= 0 && text[opener] === '(') {
        k = skipRawSub(opener, limit, record);
      } else if (opener >= 0 && text[opener] === '{') {
        braces++;
        k = opener + 1;
      } else if (ch === '}') {
        braces--;
        k++;
      } else k++;
    }
    return k;
  };
  const skipRawSubscriptImpl = (at, limit = n, record = true) => {
    if (tooDeep >= 0) return limit;
    const cached = !record && bracketAfter ? bracketAfter[at - 1] : 0;
    if (cached !== 0) return cached > 0 ? Math.min(cached, limit) : limit;
    const opens = [at - 1];
    let k = at;
    while (k < limit && opens.length > 0) {
      const ch = text[k];
      if (ch === '\\') k += 2;
      else if (ch === "'") {
        k++;
        while (k < limit && text[k] !== "'") k++;
        k++;
      } else if (ch === '"') {
        k = skipRawDoubleQuoted(k, limit, record);
      } else if (ch === '`') {
        k = skipRawBacktick(k, limit, record);
      } else if (ch === '$' && text[k + 1] === "'") {
        k += 2;
        while (k < limit) {
          if (text[k] === '\\') k += 2;
          else if (text[k] === "'") {
            k++;
            break;
          } else k++;
        }
      } else if (ch === '$' && text[k + 1] === '(' && text[k + 2] === '(') {
        k = skipRawArithmetic(k + 3, limit, record);
      } else if (ch === '$' && text[k + 1] === '(') {
        k = skipRawSub(k + 1, limit, record);
      } else if (ch === '$' && text[k + 1] === '{') {
        k = skipRawParameter(k + 2, limit, record);
      } else if (ch === '[') {
        opens.push(k);
        k++;
      } else if (ch === ']') {
        const open = opens.pop();
        if (!record && bracketAfter && open !== undefined) bracketAfter[open] = k + 1;
        k++;
      } else if (ch === ';') break;
      else k++;
    }
    if (opens.length > 0 && !record && bracketAfter) {
      for (const open of opens) bracketAfter[open] = -1;
      return limit;
    }
    return k;
  };
  const isLogicalWordBoundary = (at, idx) => {
    if (idx <= at) return true;
    if (wordJoinAt[idx]) return false;
    let p = idx - 1;
    while (p >= at) {
      if (text[p] === '\n' && p - 2 >= at && text[p - 1] === '\r' && text[p - 2] === '\\') { p -= 3; continue; }
      if (text[p] === '\n' && p - 1 >= at && text[p - 1] === '\\') { p -= 2; continue; }
      if (text[p] === '\r' && p - 1 >= at && text[p - 1] === '\\') { p -= 2; continue; }
      break;
    }
    if (p < at) return true;
    if (wordJoinAt[p + 1]) return false;
    if (!/[\s;&|()<>]/.test(text[p])) return false;
    let backslashes = 0;
    for (let q = p - 1; q >= at && text[q] === '\\'; q--) backslashes++;
    return backslashes % 2 === 0;
  };
  const conditionalBoundary = (at, idx, expansionEnds) => {
    if (idx <= at) return true;
    let p = idx - 1;
    while (p >= at) {
      if (text[p] === '\n' && p - 2 >= at && text[p - 1] === '\r' && text[p - 2] === '\\') { p -= 3; continue; }
      if (text[p] === '\n' && p - 1 >= at && text[p - 1] === '\\') { p -= 2; continue; }
      if (text[p] === '\r' && p - 1 >= at && text[p - 1] === '\\') { p -= 2; continue; }
      break;
    }
    if (p < at) return true;
    // a `)` that closes an expansion is part of the word the next character joins, so `$(x)]]` has no closer boundary
    if (expansionEnds && expansionEnds.has(p + 1)) return false;
    if (!/[\s;&|()<>]/.test(text[p])) return false;
    let backslashes = 0;
    for (let q = p - 1; q >= at && text[q] === '\\'; q--) backslashes++;
    return backslashes % 2 === 0;
  };
  const conditionalCloseEnd = (k, limit) => {
    if (text[k] !== ']') return -1;
    let p = k + 1;
    while (p < limit && text[p] === '\\') {
      if (text[p + 1] === '\n') { p += 2; continue; }
      if (text[p + 1] === '\r') { p += text[p + 2] === '\n' ? 3 : 2; continue; }
      break;
    }
    return p < limit && text[p] === ']' ? p + 1 : -1;
  };
  const conditionalOpenEnd = (at, limit = n) => {
    if (text[at] !== '[') return -1;
    let p = at + 1;
    while (p < limit && text[p] === '\\' && (text[p + 1] === '\n' || text[p + 1] === '\r')) {
      p += text[p + 1] === '\r' && text[p + 2] === '\n' ? 3 : 2;
    }
    if (p >= limit || text[p] !== '[') return -1;
    p++;
    let q = p;
    while (q < limit && text[q] === '\\' && (text[q + 1] === '\n' || text[q + 1] === '\r')) {
      q += text[q + 1] === '\r' && text[q + 2] === '\n' ? 3 : 2;
    }
    if (q < limit && !/[\s;&|()<>]/.test(text[q])) return -1;
    return p;
  };
  const regexOperatorEnd = (at, limit = n) => {
    if (text[at] !== '=') return -1;
    let p = at + 1;
    while (p < limit && text[p] === '\\' && (text[p + 1] === '\n' || text[p + 1] === '\r')) {
      p += text[p + 1] === '\r' && text[p + 2] === '\n' ? 3 : 2;
    }
    if (p >= limit || text[p] !== '~') return -1;
    p++;
    let q = p;
    while (q < limit && text[q] === '\\' && (text[q + 1] === '\n' || text[q + 1] === '\r')) {
      q += text[q + 1] === '\r' && text[q + 2] === '\n' ? 3 : 2;
    }
    if (q < limit && !/[\s;&|()<>]/.test(text[q])) return -1;
    return p;
  };
  const conditionalTrailingBoundary = (at, limit) => {
    let p = at;
    while (p < limit && text[p] === '\\') {
      if (text[p + 1] === '\n') { p += 2; continue; }
      if (text[p + 1] === '\r') { p += text[p + 2] === '\n' ? 3 : 2; continue; }
      break;
    }
    return p >= limit || /[\s;&|()<>]/.test(text[p]);
  };
  const skipRawConditionalImpl = (at, limit = n, record = true) => {
    if (tooDeep >= 0) return limit;
    let k = at;
    let regexOperand = false;
    const expansionEnds = new Set();
    while (k < limit) {
      const ch = text[k];
      const opener = ch === '$' ? dollarOpenerAt(k, limit) : -1;
      if (ch === '#' && !regexOperand && conditionalBoundary(at, k, expansionEnds)) {
        while (k < limit && text[k] !== '\n' && text[k] !== '\r') k++;
        continue;
      }
      if (ch === '\\') { k += 2; continue; }
      if (ch === "'") {
        k++;
        while (k < limit && text[k] !== "'") k++;
        k++;
        continue;
      }
      if (ch === '"') {
        k = skipRawDoubleQuoted(k, limit, record);
        continue;
      }
      if (ch === '`') { k = skipRawBacktick(k, limit, record); continue; }
      if (opener >= 0 && text[opener] === "'") {
        k = opener + 1;
        while (k < limit) {
          if (text[k] === '\\') k += 2;
          else if (text[k] === "'") {
            k++;
            break;
          } else k++;
        }
        continue;
      }
      if (arithmeticOpenAt(opener, limit) >= 0) { k = Math.min(skipRawArithmetic(arithmeticOpenAt(opener, limit) + 1, limit, record), limit); expansionEnds.add(k); continue; }
      if (opener >= 0 && text[opener] === '(') { k = skipRawSub(opener, limit, record); expansionEnds.add(k); continue; }
      if (opener >= 0 && text[opener] === '{') { k = skipRawParameter(opener + 1, limit, record); continue; }
      if (ch === '<' || ch === '>') {
        const p = skipContinuations(k + 1, limit);
        if (p < limit && text[p] === '(') {
          // A process substitution runs shell commands: use the shell-aware bounds so a `case` arm's `)` is not its end.
          const cache = record ? rawCloseCache() : null;
          const cached = cache ? cache[p] : 0;
          let closeParen;
          if (cached > 0) {
            const closeAt = cached - 1;
            closeParen = closeAt < limit ? closeAt : limit;
          } else {
            closeParen = flatCloseParen(p, limit, false, false, cache);
            if (cache && closeParen < limit && text[closeParen] === ')') cache[p] = closeParen + 1;
          }
          const closed = closeParen < limit && text[closeParen] === ')';
          if (record && closed) {
            if (stack.length >= LEX_MAX_DEPTH) { tooDeep = p; return limit; }
            open(GROUP, p);
            recordNestedSubs(p + 1, closeParen);
            shut(closeParen);
          }
          k = closed ? closeParen + 1 : limit;
          expansionEnds.add(k);
          continue;
        }
      }
      if (regexOperand) {
        if (ch === '[') {
          k++;
          if (k < limit && text[k] === '^') k++;
          if (k < limit && text[k] === ']') k++;
          while (k < limit && text[k] !== ']') {
            if (text[k] === '\\') k += 2;
            else k++;
          }
          if (k < limit) k++;
          continue;
        }
        if (/\s/.test(ch)) {
          regexOperand = false;
          k++;
          continue;
        }
        k++;
        continue;
      }
      if (ch === '@' || ch === '?' || ch === '*' || ch === '+' || ch === '!') {
        const next = skipContinuations(k + 1, limit);
        if (next < limit && text[next] === '(') {
          k = skipRawParen(next + 1, limit, record);
          expansionEnds.add(k);
          continue;
        }
      }
      if (ch === '=' && conditionalBoundary(at, k, expansionEnds)) {
        const opEnd = regexOperatorEnd(k, limit);
        if (opEnd > 0) {
          let p = opEnd;
          while (p < limit) {
            if (/\s/.test(text[p])) { p++; continue; }
            if (text[p] === '\\' && (text[p + 1] === '\n' || text[p + 1] === '\r')) {
              p += text[p + 1] === '\r' && text[p + 2] === '\n' ? 3 : 2;
              continue;
            }
            break;
          }
          regexOperand = true;
          k = p;
          continue;
        }
      }
      if (ch === ']') {
        const closeEnd = conditionalCloseEnd(k, limit);
        if (closeEnd > 0 && conditionalBoundary(at, k, expansionEnds) && conditionalTrailingBoundary(closeEnd, limit)) return closeEnd;
      }
      k++;
    }
    return k;
  };
  const recordNestedSubsImpl = (start, end, data = false) => {
    if (tooDeep >= 0) return;
    let k = start;
    const pending = [];
    while (k < end) {
      const ch = text[k];
      if (ch === '\\') { k += 2; continue; }
      if (ch === "'") {
        k++;
        while (k < end && text[k] !== "'") k++;
        k++;
        continue;
      }
      if (ch === '$' && text[k + 1] === "'") {
        k += 2;
        while (k < end) {
          if (text[k] === '\\') k += 2;
          else if (text[k] === "'") {
            k++;
            break;
          } else k++;
        }
        continue;
      }
      if (ch === '"') {
        k++;
        while (k < end && text[k] !== '"') {
          if (text[k] === '\\') { k += 2; continue; }
          if (text[k] === '`') { k = skipRawBacktick(k, end, true); continue; }
          if (text[k] === '$' && text[k + 1] === '(' && text[k + 2] === '(') { k = skipRawArithmetic(k + 3, end, true); continue; }
          if (text[k] === '$' && text[k + 1] === '(') { k = skipRawSub(k + 1, end, true); continue; }
          if (text[k] === '$' && text[k + 1] === '{') { k = skipRawParameter(k + 2, end, true); continue; }
          k++;
        }
        k++;
        continue;
      }
      if (ch === '`') { k = skipRawBacktick(k, end, true); continue; }
      if (ch === '#' && isLogicalWordBoundary(start, k)) {
        while (k < end && text[k] !== '\n' && text[k] !== '\r') k++;
        continue;
      }
      if (ch === '<' || ch === '>') {
        const p = skipContinuations(k + 1, end);
        if (p < end && text[p] === '(') {
          const closeAt = flatCloseParen(p, end, false, false);
          if (closeAt < end && text[closeAt] === ')') {
            open(GROUP, p);
            recordNestedSubs(p + 1, closeAt);
            shut(closeAt);
            k = closeAt + 1;
          } else {
            k = end;
          }
          continue;
        }
      }
      if (ch === '<') {
        const p = skipContinuations(k + 1, end);
        if (p < end && text[p] === '<') {
          const q = skipContinuations(p + 1, end);
          if (q < end && text[q] === '<') {
            k = q + 1;
            continue;
          }
          const heredoc = readRawHeredoc(q);
          if (heredoc) {
            pending.push(heredoc);
            k = heredoc.k;
          } else {
            k = q;
          }
          continue;
        }
      }
      if (ch === '$') {
        const opener = dollarOpenerAt(k, end);
        const arith = arithmeticOpenAt(opener, end);
        if (arith >= 0) { k = Math.min(skipRawArithmetic(arith + 1, end, true), end); continue; }
        if (opener < end && text[opener] === '(') { k = Math.min(skipRawSub(opener, end, true), end); continue; }
        if (opener < end && text[opener] === '{') { k = Math.min(skipRawParameter(opener + 1, end, true), end); continue; }
        if (opener < end && text[opener] === '[') { k = Math.min(skipRawSubscript(opener + 1, end, false), end); continue; }
      }
      if (ch === '@' || ch === '?' || ch === '*' || ch === '+' || ch === '!') {
        const next = skipContinuations(k + 1, end);
        if (next < end && text[next] === '(') {
          const closeAt = flatCloseParen(next, end, false, false);
          if (closeAt < end && text[closeAt] === ')') {
            // Extglob groups are word data: `|` inside `@(one|two)` is not a pipeline, though nested substitutions still count.
            recordNestedSubs(next + 1, closeAt, true);
            k = closeAt + 1;
          } else {
            k = end;
          }
          continue;
        }
      }
      if ((ch === '\n' || ch === '\r') && pending.length > 0) {
        marks.push(k, 0);
        if (ch === '\r' && text[k + 1] === '\n') marks.push(k + 1, 0);
        const newlineEnd = ch === '\r' && text[k + 1] === '\n' ? k + 2 : k + 1;
        k = Math.min(consumeRawHeredocs(newlineEnd, pending), end);
        continue;
      }
      if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '\r') {
        if (!data) marks.push(k, 0);
        k++;
        continue;
      }
      k++;
    }
  };
  const skipRawDoubleQuotedImpl = (at, limit = n, record = true) => {
    if (tooDeep >= 0) return limit;
    let k = at + 1;
    while (k < limit) {
      const ch = text[k];
      if (ch === '\\') {
        k += 2;
        continue;
      }
      if (ch === '"') {
        k++;
        break;
      }
      if (ch === '`') {
        k = Math.min(flatCloseBacktick(k, limit, false) + 1, limit);
        continue;
      }
      if (ch === '$' && text[k + 1] === '(' && text[k + 2] === '(') {
        k = Math.min(skipRawArithmetic(k + 3, limit, false), limit);
        continue;
      }
      if (ch === '$' && text[k + 1] === '(') {
        k = Math.min(flatCloseParen(k + 1, limit, false, false) + 1, limit);
        continue;
      }
      if (ch === '$' && text[k + 1] === '{') {
        k = Math.min(skipRawParameter(k + 2, limit, false), limit);
        continue;
      }
      k++;
    }
    if (record) recordNestedSubs(at, k);
    return k;
  };
  const withRawDepth = (at, limit, run) => {
    if (tooDeep >= 0) return limit;
    if (rawDepth >= LEX_MAX_DEPTH * 2) {
      tooDeep = at;
      return limit;
    }
    rawDepth++;
    try {
      return run();
    } finally {
      rawDepth--;
    }
  };
  const skipRawArithmetic = (at, limit = n, record = true) => withRawDepth(at, limit, () => skipRawArithmeticImpl(at, limit, record));
  const skipRawBacktick = (at, limit = n, record = true) => withRawDepth(at, limit, () => skipRawBacktickImpl(at, limit, record));
  const skipRawSub = (openAt, limit = n, record = true) => withRawDepth(openAt, limit, () => skipRawSubImpl(openAt, limit, record));
  const skipRawParen = (at, limit = n, record = true) => withRawDepth(at, limit, () => skipRawParenImpl(at, limit, record));
  const skipRawParameter = (at, limit = n, record = true) => withRawDepth(at, limit, () => skipRawParameterImpl(at, limit, record));
  const skipRawSubscript = (at, limit = n, record = true) => withRawDepth(at, limit, () => skipRawSubscriptImpl(at, limit, record));
  const skipRawConditional = (at, limit = n, record = true) => withRawDepth(at, limit, () => skipRawConditionalImpl(at, limit, record));
  const skipRawDoubleQuoted = (at, limit = n, record = true) => withRawDepth(at, limit, () => skipRawDoubleQuotedImpl(at, limit, record));
  const recordNestedSubs = (start, end, data = false) => {
    if (tooDeep >= 0) return;
    if (rawDepth >= LEX_MAX_DEPTH * 2) {
      tooDeep = start;
      return;
    }
    rawDepth++;
    try {
      recordNestedSubsImpl(start, end, data);
    } finally {
      rawDepth--;
    }
  };
  const scanReservedToken = (at, limit = n) => {
    let k = at;
    let token = '';
    while (k < limit) {
      const ch = text[k];
      if (/[A-Za-z0-9_]/.test(ch)) {
        token += ch;
        k++;
        continue;
      }
      if (ch === '\\') {
        if (text[k + 1] === '\n') {
          k += 2;
          continue;
        }
        if (text[k + 1] === '\r') {
          k += text[k + 2] === '\n' ? 3 : 2;
          continue;
        }
      }
      break;
    }
    return { token, end: k };
  };
  // The word of a function name: quoted segments (`function "foo bar"`) are one shell word, not a stop at their blanks
  const wordWithContinuationsEnd = (at, limit = n) => {
    let k = at;
    while (k < limit) {
      const ch = text[k];
      if (ch === '\\') {
        if (text[k + 1] === '\n') { k += 2; continue; }
        if (text[k + 1] === '\r') { k += text[k + 2] === '\n' ? 3 : 2; continue; }
        if (k + 1 >= limit) return limit;
        k += 2;
        continue;
      }
      const quote = ch === '$' && text[k + 1] === "'" ? "'" : ch === "'" || ch === '"' || ch === '`' ? ch : '';
      if (quote) {
        k += ch === '$' ? 2 : 1;
        while (k < limit && text[k] !== quote) {
          if (text[k] === '\\' && k + 1 < limit) k += 2;
          else k++;
        }
        if (k < limit) k++;
        continue;
      }
      if (/[\s;&|()<>]/.test(ch)) break;
      k++;
    }
    return k;
  };
  const timeOptionAt = (at, limit = n) => {
    if (text[at] !== '-') return null;
    let p = at + 1;
    let word = '-';
    while (p < limit) {
      if (text[p] === '\\' && (text[p + 1] === '\n' || text[p + 1] === '\r')) {
        p += text[p + 1] === '\r' && text[p + 2] === '\n' ? 3 : 2;
        continue;
      }
      const ch = text[p];
      if (/[\s;&|()<>]/.test(ch)) break;
      word += ch;
      p++;
      if (word.length > 2) return null;
    }
    return word === '-p' || word === '--' ? { word, end: p } : null;
  };
  const coprocNameEnd = (at, limit = n) => {
    const skipSpace = (p) => {
      while (p < limit) {
        if (/\s/.test(text[p])) { p++; continue; }
        if (text[p] === '\\' && (text[p + 1] === '\n' || text[p + 1] === '\r')) {
          p += text[p + 1] === '\r' && text[p + 2] === '\n' ? 3 : 2;
          continue;
        }
        break;
      }
      return p;
    };
    const p = skipSpace(at);
    if (p >= limit) return -1;
    let q = p;
    let name = '';
    let quote = 0;
    let quotedName = false;
    let truncated = false;
    // Bash cuts an ANSI-C word at its first NUL, so the bytes after it never reach the name
    const appendSegment = (value) => {
      if (truncated) return;
      const end = value.indexOf('\0');
      if (end < 0) name += value;
      else {
        name += value.slice(0, end);
        truncated = true;
      }
    };
    const decodeAnsiC = (start) => {
      let r = start + 1;
      if (r >= limit) return { value: '', end: limit };
      const esc = text[r];
      const simple = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
      if (Object.prototype.hasOwnProperty.call(simple, esc)) return { value: simple[esc], end: r + 1 };
      if (esc >= '0' && esc <= '7') {
        let m = r;
        while (m < limit && m < r + 3 && text[m] >= '0' && text[m] <= '7') m++;
        const code = parseInt(text.slice(r, m), 8) & 0xff;
        return { value: String.fromCharCode(code), end: m };
      }
      if (esc === 'x') {
        let m = r + 1;
        while (m < limit && m < r + 3 && /[0-9A-Fa-f]/.test(text[m])) m++;
        if (m > r + 1) return { value: String.fromCharCode(parseInt(text.slice(r + 1, m), 16)), end: m };
        return { value: 'x', end: r + 1 };
      }
      if (esc === 'u' || esc === 'U') {
        const max = esc === 'u' ? 4 : 8;
        let m = r + 1;
        while (m < limit && m < r + 1 + max && /[0-9A-Fa-f]/.test(text[m])) m++;
        if (m > r + 1) {
          const cp = parseInt(text.slice(r + 1, m), 16);
          if (cp <= 0x10ffff) return { value: String.fromCodePoint(cp), end: m };
        }
        return { value: esc, end: r + 1 };
      }
      if (esc === 'c' && r + 1 < limit) return { value: String.fromCharCode(text.charCodeAt(r + 1) & 31), end: r + 2 };
      return { value: esc, end: r + 1 };
    };
    while (q < limit) {
      const ch = text[q];
      if (quote === 1) {
        if (ch === "'") { quote = 0; q++; } else { name += ch; q++; }
        continue;
      }
      if (quote === 2) {
        if (ch === '"') { quote = 0; q++; } else if (ch === '\\' && q + 1 < limit) {
          if (text[q + 1] === '\n' || text[q + 1] === '\r') {
            q += text[q + 1] === '\r' && text[q + 2] === '\n' ? 3 : 2;
          } else { name += text[q + 1]; q += 2; }
        } else { name += ch; q++; }
        continue;
      }
      if (quote === 3) {
        if (ch === "'") { quote = 0; q++; } else if (ch === '\\' && q + 1 < limit) {
          if (text[q + 1] === '\n' || text[q + 1] === '\r') {
            q += text[q + 1] === '\r' && text[q + 2] === '\n' ? 3 : 2;
          } else {
            const decoded = decodeAnsiC(q);
            appendSegment(decoded.value);
            q = decoded.end;
          }
        } else { appendSegment(ch); q++; }
        continue;
      }
      if (ch === '\\') {
        if (text[q + 1] === '\n' || text[q + 1] === '\r') {
          q += text[q + 1] === '\r' && text[q + 2] === '\n' ? 3 : 2;
          continue;
        }
        if (q + 1 < limit) { quotedName = true; name += text[q + 1]; q += 2; continue; }
        return -1;
      }
      if (ch === "'") { quote = 1; quotedName = true; q++; continue; }
      if (ch === '"') { quote = 2; quotedName = true; q++; continue; }
      if (ch === '$' && text[q + 1] === "'") { quote = 3; quotedName = true; truncated = false; q += 2; continue; }
      if (ch === '$' && text[q + 1] === '"') { quote = 2; quotedName = true; q += 2; continue; }
      if (/[\s;&|()<>]/.test(ch)) break;
      name += ch;
      q++;
    }
    if (quote !== 0 || !name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return -1;
    // a quoted name is not a reserved word, so `coproc "case"` names the coprocess case
    if (!quotedName && /^(?:if|case|for|while|until|select|time|coproc|function|then|do|else|elif|fi|done|esac)$/.test(name)) return -1;
    const r = skipSpace(q);
    if (r >= limit) return -1;
    if (/[{(<!]/.test(text[r]) || text[r] === '[') return q;
    if (/^(?:if|case|for|while|until|select|time|function)$/.test(scanReservedToken(r, limit).token)) return q;
    return -1;
  };
  const beforeParenIsWord = (openAt) => {
    let p = openAt - 1;
    while (p >= 0 && (text[p] === ' ' || text[p] === '\t')) p--;
    return p >= 0 && !/[\s;&|()<>{}]/.test(text[p]);
  };
  const readRawHeredoc = (at) => {
    let k = at;
    let stripTabs = false;
    while (k < n && text[k] === '\\' && (text[k + 1] === '\n' || text[k + 1] === '\r')) {
      k += text[k + 1] === '\r' && text[k + 2] === '\n' ? 3 : 2;
    }
    if (text[k] === '-') {
      stripTabs = true;
      k++;
    }
    while (k < n) {
      if (text[k] === ' ' || text[k] === '\t') { k++; continue; }
      if (text[k] === '\\' && (text[k + 1] === '\n' || text[k + 1] === '\r')) {
        k += text[k + 1] === '\r' && text[k + 2] === '\n' ? 3 : 2;
        continue;
      }
      break;
    }
    let delim = '';
    let quoted = false;
    let hasDelim = false;
    while (k < n) {
      const d = text[k];
      const dOpener = d === '$' ? dollarOpenerAt(k, n) : -1;
      if (d === '\\' && (text[k + 1] === '\n' || text[k + 1] === '\r')) {
        k += 2;
        continue;
      }
      if (d === '$' && dOpener < n && text[dOpener] === '(') {
        hasDelim = true;
        const after = text[dOpener + 1] === '('
          ? Math.min(skipRawArithmetic(dOpener + 2, n, false), n)
          : Math.min(skipRawParen(dOpener + 1, n, false), n);
        delim += text.slice(k, after);
        k = after;
        continue;
      }
      if (d === '$' && dOpener < n && text[dOpener] === '{') {
        hasDelim = true;
        const after = Math.min(skipRawParameter(dOpener + 1, n, false), n);
        delim += text.slice(k, after);
        k = after;
        continue;
      }
      if (d === '`') {
        hasDelim = true;
        const after = Math.min(skipRawBacktick(k, n, false), n);
        delim += text.slice(k, after);
        k = after;
        continue;
      }
      if (/\s/.test(d) || /[;&|()<>]/.test(d)) break;
      hasDelim = true;
      if (d === '\\' && k + 1 < n) {
        quoted = true;
        delim += text[k + 1];
        k += 2;
        continue;
      }
      if (d === '$' && dOpener < n && text[dOpener] === "'") {
        quoted = true;
        k = dOpener + 1;
        let truncated = false;
        const bytes = [];
        const pushText = (value) => pushUtf8Bytes(bytes, value);
        while (k < n && text[k] !== "'") {
          if (truncated) {
            if (text[k] === '\\' && k + 1 < n) k += 2;
            else k++;
            continue;
          }
          if (text[k] === '\\' && k + 1 < n) {
            const e = text[k + 1];
            if (e === 'n') { pushText('\n'); k += 2; }
            else if (e === 't') { pushText('\t'); k += 2; }
            else if (e === 'r') { pushText('\r'); k += 2; }
            else if (e === 'a') { bytes.push(7); k += 2; }
            else if (e === 'b') { bytes.push(8); k += 2; }
            else if (e === 'e' || e === 'E') { bytes.push(27); k += 2; }
            else if (e === 'f') { pushText('\f'); k += 2; }
            else if (e === 'v') { pushText('\v'); k += 2; }
            else if (e === 'c' && k + 2 < n) {
              const ctl = text[k + 2];
              const code = ctl === '?' ? 127 : (ctl.toUpperCase().charCodeAt(0) & 0x1f);
              if (code === 0) truncated = true;
              else bytes.push(code);
              k += 3;
            }
            else if (e === 'x') {
              let p = k + 2;
              let hex = '';
              while (p < n && hex.length < 2 && /[0-9A-Fa-f]/.test(text[p])) hex += text[p++];
              if (hex.length > 0) {
                const code = parseInt(hex, 16);
                if (code === 0) truncated = true;
                else bytes.push(code);
                k = p;
              } else {
                pushText(String.fromCharCode(92) + 'x');
                k += 2;
              }
            } else if (e === 'u' || e === 'U') {
              const max = e === 'u' ? 4 : 8;
              let p = k + 2;
              let hex = '';
              while (p < n && hex.length < max && /[0-9A-Fa-f]/.test(text[p])) hex += text[p++];
              if (hex.length > 0) {
                const codePoint = parseInt(hex, 16);
                if (codePoint === 0) truncated = true;
                else pushText(codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : String.fromCharCode(codePoint & 0xFFFF));
                k = p;
              } else {
                pushText(String.fromCharCode(92) + e);
                k += 2;
              }
            } else if (e >= '0' && e <= '7') {
              let p = k + 1;
              let oct = '';
              while (p < n && oct.length < 3 && text[p] >= '0' && text[p] <= '7') oct += text[p++];
              const code = parseInt(oct, 8) & 0xff;
              if (code === 0) truncated = true;
              else bytes.push(code);
              k = p;
            } else {
              pushText(e === '\\' || e === "'" || e === '"' || e === '?' ? e : String.fromCharCode(92) + e);
              k += 2;
            }
          } else {
            if (text[k] === '\0') truncated = true;
            else pushText(text[k]);
            k++;
          }
        }
        delim += utf8StringFromBytes(bytes);
        if (text[k] === "'") k++;
        continue;
      }
      if (d === '$' && dOpener < n && text[dOpener] === '"') {
        quoted = true;
        k = dOpener + 1;
        while (k < n && text[k] !== '"') {
          if (text[k] === '\\' && k + 1 < n) {
            const next = text[k + 1];
            if (next === '\n' || next === '\r') k += 2;
            else if (next === '$' || next === '`' || next === '"' || next === '\\') {
              delim += next;
              k += 2;
            } else {
              delim += '\\';
              k++;
            }
          } else {
            delim += text[k];
            k++;
          }
        }
        if (text[k] === '"') k++;
        continue;
      }
      if (d === "'" || d === '"') {
        quoted = true;
        const q = d;
        k++;
        while (k < n && text[k] !== q) {
          if (q === '"' && text[k] === '\\' && k + 1 < n) {
            const next = text[k + 1];
            if (next === '\n' || next === '\r') k += 2;
            else if (next === '$' || next === '`' || next === '"' || next === '\\') {
              delim += next;
              k += 2;
            } else {
              delim += '\\';
              k++;
            }
          } else {
            delim += text[k];
            k++;
          }
        }
        if (text[k] === q) k++;
        continue;
      }
      delim += d;
      k++;
    }
    return hasDelim ? { delim, stripTabs, quoted, k } : null;
  };
  const consumeRawHeredocs = (at, heredocs) => {
    let k = at;
    for (const { delim, stripTabs, quoted } of heredocs) {
      const bodyStart = k;
      let bodyEnd = k;
      while (k < n) {
        const lineStart = k;
        let line = '';
        for (;;) {
          let lineEnd = k;
          while (lineEnd < n && text[lineEnd] !== '\n' && text[lineEnd] !== '\r') lineEnd++;
          const rawLine = text.slice(k, lineEnd);
          const atNewline = lineEnd < n;
          let backslashes = 0;
          if (atNewline) {
            for (let p = rawLine.length - 1; p >= 0 && rawLine[p] === '\\'; p--) backslashes++;
            // A heredoc line ending with an odd backslash continues onto the next line in the script it holds.
            if (backslashes % 2 === 0) marks.push(lineEnd, 0);
          }
          k = atNewline ? lineEnd + (text[lineEnd] === '\r' && text[lineEnd + 1] === '\n' ? 2 : 1) : n;
          if (!quoted && atNewline && backslashes % 2 === 1) {
            line += rawLine.slice(0, -1);
            if (k >= n) break;
            continue;
          }
          line += rawLine;
          break;
        }
        if ((stripTabs ? line.replace(/^\t+/, '') : line) === delim) {
          bodyEnd = lineStart;
          break;
        }
        bodyEnd = k;
      }
      recordNestedSubs(bodyStart, bodyEnd);
    }
    heredocs.length = 0;
    return k;
  };
  let dollar = -2;
  let i = 0;
  while (i < n && tooDeep < 0) {
    const kind = stack.length > 0 ? regionKind[stack[stack.length - 1]] : 0;
    if (kind === SQ) {
      const end = text.indexOf("'", i);
      if (end === -1) break;
      shut(end);
      i = end + 1;
      continue;
    }
    const c = text[i];
    if (kind === ANSI || kind === DQ) {
      if (c === '\\') i += 2;
      else if (c === (kind === ANSI ? "'" : '"')) {
        shut(i);
        i++;
      } else if (kind === DQ && c === '$' && text[i + 1] === '(' && text[i + 2] === '(') {
        i = skipRawArithmetic(i + 3);
      } else if (kind === DQ && c === '$' && text[i + 1] === '(') {
        open(SUB, i + 1);
        pushShellState(true);
        i += 2;
      } else if (kind === DQ && c === '`') {
        open(BACK, i);
        pushShellState(true);
        i++;
      } else i++;
      continue;
    }
    // a region of commands, or the top
    const state = shellState();
    if (state.redirectionPending) {
      const redirectionContinuation = c === '\\' && (text[i + 1] === '\n' || text[i + 1] === '\r');
      if (/\s/.test(c) || redirectionContinuation) {
        // wait for the operand word
      } else if (!/[;&|()<>]/.test(c)) {
        state.redirectionPending = false;
        state.redirectionWord = true;
        state.redirectionSaved = state.commandStart;
        state.commandStart = false;
      } else state.redirectionPending = false;
    }
    if (state.redirectionWord && /[\s;&|()<>]/.test(c)) {
      state.redirectionWord = false;
      state.commandStart = state.redirectionSaved;
    }
    const topCase = state.cases.length > 0 ? state.cases[state.cases.length - 1] : null;
    const caseContinuation = c === '\\' && (text[i + 1] === '\n' || text[i + 1] === '\r');
    const caseSubjectStart = Boolean(topCase && topCase.state === 'start' && !/\s/.test(c) && !caseContinuation);
    if (caseSubjectStart) topCase.state = 'subject';
    const patternStartBefore = Boolean(topCase && topCase.state === 'pattern' && topCase.start);
    if (topCase && topCase.state === 'pattern' && topCase.start && c !== '(' && !/\s/.test(c) && !caseContinuation && !(c === '#' && state.atWordStart)) topCase.start = false;
    if (c === '-' && state.commandStart && state.timePrefix) {
      const timingOption = timeOptionAt(i, n);
      if (timingOption !== null) {
        if (timingOption.word === '--') state.timePrefix = false;
        state.atWordStart = false;
        i = timingOption.end;
        continue;
      }
    }
    if (state.timePrefix && !/\s/.test(c) && !caseContinuation) state.timePrefix = false;
    if (c === '\\') {
      if (text[i + 1] !== '\n' && text[i + 1] !== '\r') consumeWord(state);
      // a line continuation of CRLF is three characters: its LF is no command end
      i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (/\s/.test(c)) {
      if (c === '\n' || c === '\r') {
        const lineBreak = c === '\n' || text[i + 1] !== '\n';
        if (c === '\n') marks.push(i, 0);
        state.commandStart = !(topCase && topCase.state === 'pattern') && !state.arrayData;
        state.atWordStart = true;
        state.timePrefix = false;
        i++;
        if (lineBreak && state.pendingHeredocs.length > 0) {
          const after = consumeRawHeredocs(i, state.pendingHeredocs);
          if (after > i) marks.push(after - 1, 0);
          i = after;
        }
      } else {
        // An assignment word leaves the next word in command position: `x=1 cmd`, `x=1 a[...]=2 cmd`.
        if (state.assignmentWord) state.commandStart = true;
        state.atWordStart = true;
        i++;
      }
      state.wordStartCommand = false;
      state.assignmentName = false;
      state.assignmentWord = false;
      state.wordStartIndex = -1;
      continue;
    }
    if (state.functionPending) {
      state.functionPending = false;
      if (!/[\s;&|()<>]/.test(c)) {
        state.commandStart = true;
        state.atWordStart = false;
        i = wordWithContinuationsEnd(i, n);
        continue;
      }
    }
    if (c === '[' && state.commandStart) {
      const condStart = conditionalOpenEnd(i, n);
      if (condStart > 0) {
        consumeWord(state);
        state.atWordStart = false;
        // Bash allows `then`/`do` immediately after `[[ ... ]]`.
        state.commandStart = true;
        i = skipRawConditional(condStart);
        continue;
      }
    }
    const subscriptPrev = c === '[' ? previousLogicalIndex(0, i) : -1;
    const subscriptToken = c === '[' && (state.arrayData || (state.wordStartCommand && state.wordStartIndex >= 0
      && assignmentNameAt(state.wordStartIndex, i)));
    if (c === '[' && subscriptToken && (state.arrayData || (subscriptPrev >= 0 && /[A-Za-z0-9_\]}]/.test(text[subscriptPrev])))) {
      const after = skipRawSubscript(i + 1, n, false);
      const assignAt = skipContinuations(after, n);
      const plusAt = assignAt < n && text[assignAt] === '+' ? skipContinuations(assignAt + 1, n) : assignAt;
      if (assignAt < n && (text[assignAt] === '=' || (text[assignAt] === '+' && plusAt < n && text[plusAt] === '='))) {
        state.atWordStart = false;
        state.assignmentName = false;
        state.assignmentWord = true;
        i = skipRawSubscript(i + 1);
        continue;
      }
    }
    if (c === '#' && state.atWordStart) {
      i++;
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (c === "'") {
      consumeWord(state);
      open(dollar === i - 1 ? ANSI : SQ, i);
      i++;
      continue;
    }
    if (c === '"') {
      consumeWord(state);
      open(DQ, i);
      i++;
      continue;
    }
    if (c === '`') {
      if (kind === BACK) {
        shut(i);
        if (shellStates.length > 1) shellStates.pop();
        consumeWord(shellState());
      } else {
        open(BACK, i);
        pushShellState(true);
      }
      i++;
      continue;
    }
    if (c === '$') {
      dollar = i;
      const p = skipContinuations(i + 1, n);
      if (p < n && text[p] === '[') {
        consumeWord(state);
        i = Math.min(skipRawSubscript(p + 1, n, false), n);
        continue;
      }
      if (p < n && text[p] === '(') {
        const q = skipContinuations(p + 1, n);
        if (q < n && text[q] === '(') {
          consumeWord(state);
          i = skipRawArithmetic(q + 1);
          wordJoinAt[i] = 1;
        } else {
          open(SUB, p);
          pushShellState(true);
          i = p + 1;
        }
      } else if (p < n && text[p] === '{') {
        consumeWord(state);
        i = skipRawParameter(p + 1);
      } else {
        consumeWord(state);
        i++;
      }
      continue;
    }
    if (c === '<') {
      const p = skipContinuations(i + 1, n);
      if (p < n && text[p] === '<') {
        const q = skipContinuations(p + 1, n);
        if (q < n && text[q] === '<') {
          state.atWordStart = false;
          state.redirectionPending = true;
          i = q + 1;
          continue;
        }
        const heredoc = readRawHeredoc(q);
        if (heredoc) {
          state.pendingHeredocs.push(heredoc);
          state.atWordStart = false;
          i = heredoc.k;
        } else i = q;
        continue;
      }
    }
    if (c === '<' || c === '>') {
      const p = skipContinuations(i + 1, n);
      if (p < n && text[p] === '(') {
        open(GROUP, p);
        pushShellState(true, -1);
        i = p + 1;
        continue;
      }
    }
    if (c === '<' || c === '>') {
      state.redirectionPending = true;
      state.atWordStart = false;
      const p = skipContinuations(i + 1, n);
      const next = text[p];
      i = next === '&' || next === '|' || (c === '<' && next === '>') || (c === '>' && next === '>') ? p + 1 : i + 1;
      continue;
    }
    if (c === '(' && topCase && topCase.state === 'pattern' && topCase.start) {
      topCase.start = false;
      state.commandStart = false;
      state.atWordStart = false;
      i++;
      continue;
    }
    if (c === '(' && topCase && topCase.state === 'pattern') {
      open(GROUP, i);
      pushShellState(false, i, true);
      state.atWordStart = false;
      i++;
      continue;
    }
    const parenPrev = c === '(' ? previousLogicalIndex(0, i) : -1;
    if (c === '(' && parenPrev >= 0 && text[parenPrev] === '=') {
      open(GROUP, i);
      pushShellState(false, i, true);
      state.atWordStart = false;
      i++;
      continue;
    }
    if (c === '(') {
      const second = skipContinuations(i + 1, n);
      if (second < n && text[second] === '(') {
        consumeWord(state);
        state.atWordStart = false;
        // `for ((...)) do` needs no separator, so the header leaves command position for `do`
        state.commandStart = true;
        i = skipRawArithmetic(second + 1);
        continue;
      }
    }
    if (c === '(') {
      const dataGroup = state.arrayData || (parenPrev >= 0 && /[?*+@!]/.test(text[parenPrev]));
      open(GROUP, i);
      pushShellState(false, i, dataGroup);
      i++;
      continue;
    }
    if (c === ')') {
      if (topCase && topCase.state === 'pattern') {
        topCase.state = 'body';
        topCase.start = false;
        state.commandStart = true;
        state.atWordStart = true;
      } else if (kind === SUB || kind === GROUP) {
        const isFunction = kind === GROUP && !state.arrayData && state.groupOpen >= 0 && blanksWithContinuations(state.groupOpen + 1, i)
          && beforeParenIsWord(state.groupOpen);
        shut(i);
        if (shellStates.length > 1) shellStates.pop();
        if (isFunction) {
          wordJoinAt[i + 1] = 0;
          shellState().commandStart = true;
          shellState().atWordStart = true;
        } else consumeWord(shellState());
      }
      i++;
      continue;
    }
    if (c === ';' && topCase && topCase.state === 'body') {
      const termEnd = caseTerminatorEnd(i, n);
      if (termEnd > i) {
        topCase.state = 'pattern';
        topCase.start = true;
        state.commandStart = false;
        state.atWordStart = true;
        for (let p = i; p < termEnd; p++) {
          if (text[p] === ';' || text[p] === '&') marks.push(p, 0);
        }
        i = termEnd;
        continue;
      }
    }
    if (c === '&' && !state.arrayData) {
      const p = skipContinuations(i + 1, n);
      if (p < n && text[p] === '>') {
        state.redirectionPending = true;
        state.atWordStart = false;
        const q = skipContinuations(p + 1, n);
        i = q < n && text[q] === '>' ? q + 1 : p + 1;
        continue;
      }
    }
    if (c === ';' || c === '&' || c === '|') {
      if (state.arrayData) {
        state.atWordStart = true;
        i++;
        continue;
      }
      if (c === '|' && topCase && topCase.state === 'pattern') {
        state.atWordStart = true;
        i++;
        continue;
      }
      marks.push(i, 0);
      state.commandStart = true;
      state.atWordStart = true;
      i++;
      continue;
    }
    if (c === '{' && state.commandStart) {
      const p = skipContinuations(i + 1, n);
      if (p >= n || /[\s;&|(){}<>]/.test(text[p])) {
        state.atWordStart = false;
        i++;
        continue;
      }
    }
    if (c === '!' && state.commandStart) {
      const p = skipContinuations(i + 1, n);
      if (p >= n || /[\s;&|()<>]/.test(text[p])) {
        state.atWordStart = false;
        i++;
        continue;
      }
    }
    if (!state.arrayData && /[A-Za-z_]/.test(c) && isLogicalWordBoundary(0, i)) {
      const scanned = scanReservedToken(i);
      const k = scanned.end;
      if (state.atWordStart) {
        state.wordStartCommand = state.commandStart;
        state.wordStartIndex = i;
        state.assignmentName = state.commandStart;
        state.assignmentWord = false;
      }
      if (k < n && !/[\s;&|()<>]/.test(text[k])) {
        consumeWord(state);
        i = k;
        continue;
      }
      state.wordStartCommand = false;
      state.assignmentName = false;
      state.assignmentWord = false;
      state.wordStartIndex = -1;
      const token = scanned.token;
      if (state.cases.length > 0) {
        const top = state.cases[state.cases.length - 1];
        if (top.state === 'subject' && token === 'in' && !caseSubjectStart) {
          top.state = 'pattern';
          top.start = true;
        } else if (token === 'esac' && ((top.state === 'pattern' && patternStartBefore) || (top.state === 'body' && state.commandStart))) state.cases.pop();
      }
      const wasCommandStart = state.commandStart;
      if (token === 'function' && wasCommandStart) {
        state.functionPending = true;
        state.commandStart = true;
        state.atWordStart = false;
        i = k;
        continue;
      }
      if (token === 'coproc' && wasCommandStart) {
        const nameEnd = coprocNameEnd(k);
        if (nameEnd > 0) {
          state.commandStart = true;
          state.atWordStart = false;
          i = nameEnd;
          continue;
        }
      }
      if (token === 'case' && wasCommandStart) state.cases.push({ state: 'start', start: false });
      state.commandStart = wasCommandStart && /^(?:then|do|else|elif|if|while|until|time|coproc)$/.test(token);
      if (token === 'time' && wasCommandStart) state.timePrefix = true;
      if (state.cases.length > 0 && state.cases[state.cases.length - 1].state === 'pattern') state.commandStart = false;
      state.atWordStart = false;
      i = k;
      continue;
    }
    if (state.atWordStart) {
      state.wordStartCommand = state.commandStart;
      state.wordStartIndex = i;
      state.assignmentName = state.commandStart && /[A-Za-z_]/.test(c);
      state.assignmentWord = false;
    }
    if (state.assignmentName) {
      if (c === '=') {
        state.assignmentWord = true;
        state.assignmentName = false;
      } else if (c === '+' && text[i + 1] === '=') {
        state.assignmentWord = true;
        state.assignmentName = false;
      } else if (!/[A-Za-z0-9_]/.test(c)) {
        state.assignmentName = false;
      }
    }
    if (c !== '<' && c !== '>') state.commandStart = false;
    state.atWordStart = false;
    i++;
  }

  // The innermost region that holds index p (-1: none): the last region that opened before p, or the nearest one around it that is
  // still open at p. The nesting is bounded, so this is a short walk.
  const innermost = (p) => {
    let lo = 0;
    let hi = regionOpen.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (regionOpen[mid] < p) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    while (found !== -1 && regionClose[found] !== -1 && regionClose[found] < p) found = regionParent[found];
    return found;
  };
  const limitOf = (region) => (region === -1 || regionClose[region] === -1 ? n : regionClose[region]);
  const programIndexes = new Map();
  // The index after the region opened at `p`, clamped to `limit` (a region that never closes runs to the end, fail closed).
  const afterRegion = (p, limit) => {
    const end = close[p];
    return end > 0 ? Math.min(end, limit) : limit;
  };
  // The value of a double-quoted segment: the outer shell's escapes are resolved, and a command of its own inside it ($( ), backticks)
  // stays out of the word. A quote or another shell inside it is read as text (the inner words are scanned on their own).
  const dqText = (a, b) => {
    let out = '';
    let j = a;
    while (j < b) {
      const c = text[j];
      if (c === '\\') {
        if (j + 1 >= b) {
          out += '\\';
          j++;
        } else if (text[j + 1] === '\n') j += 2;
        else if (text[j + 1] === '$' || text[j + 1] === '`' || text[j + 1] === '"' || text[j + 1] === '\\') {
          out += text[j + 1];
          j += 2;
        } else {
          out += '\\' + text[j + 1];
          j += 2;
        }
      } else if (c === '$' && j + 1 < b && text[j + 1] === '(' && close[j + 1] !== 0) {
        j = afterRegion(j + 1, b);
      } else if (c === '`' && close[j] !== 0) {
        j = afterRegion(j, b);
      } else {
        out += c;
        j++;
      }
    }
    return out;
  };
  // The shell words of a context, as the lexer reads them: quotes and escapes are removed from a word's value, a command of its own
  // ($( ), backticks, a group) is skipped here and scanned from its own region, and a quote of an outer shell is also scanned on its
  // own (flat, as the inner shell's text), so `docker 'login' -p x` and `'docker' login -p x` are the same two words.
  // The matching `)` of a `$(` or `(` at `open` inside a flat context (the lexer opened no region for it), and the matching back quote.
  function flatLineEnd(at, end, serialized) {
    let j = at;
    while (j < end) {
      if (text[j] === '\n' || text[j] === '\r') return j;
      if (serialized && text[j] === '\\' && (text[j + 1] === 'n' || text[j + 1] === 'r')) return j;
      j++;
    }
    return end;
  }
  function flatCloseParenImpl(open, end, escapedQuotes = false, serializedNewlines = false, cache = null) {
    let depth = 1;
    let j = open + 1;
    const cases = [];
    // Pending heredocs belong to the shell parsing level that opened them: a newline inside a nested
    // substitution consumes only that level's heredocs, not the outer command's.
    const pendingHeredocs = [[]];
    const currentHeredocs = () => pendingHeredocs[pendingHeredocs.length - 1];
    const parenStates = [];
    let commandStart = true;
    let atWordStart = true;
    let timePrefix = false;
    let functionPending = false;
    let wordStartCommand = false;
    let assignmentName = false;
    let assignmentWord = false;
    let wordStartIndex = -1;
    let redirectionPending = false;
    let redirectionPendingDepth = 0;
    let redirectionWord = false;
    let redirectionDepth = 0;
    let redirectionSaved = false;
    let inArrayData = false;
    const consumeHeredocs = (at, serialized) => {
      let k = at;
      for (const { delim, stripTabs, quoted } of currentHeredocs()) {
        while (k < end) {
          let line = '';
          for (;;) {
            const lineEnd = flatLineEnd(k, end, serialized);
            const rawLine = text.slice(k, lineEnd);
            const atNewline = lineEnd < end;
            k = atNewline ? lineEnd + (serialized && text[lineEnd] === '\\' ? 2 : 1) : end;
            if (!quoted && atNewline) {
              let backslashes = 0;
              for (let p = rawLine.length - 1; p >= 0 && rawLine[p] === '\\'; p--) backslashes++;
              if (backslashes % 2 === 1) {
                line += rawLine.slice(0, -1);
                if (k >= end) break;
                continue;
              }
            }
            line += rawLine;
            break;
          }
          if ((stripTabs ? line.replace(/^\t+/, '') : line) === delim) break;
        }
      }
      currentHeredocs().length = 0;
      return k;
    };
    const skipArithmeticImpl = (start, nesting) => {
      let k = start;
      while (k < end && nesting > 0) {
        const b = text[k];
        if (b === '\\') {
          k += 2;
          continue;
        }
        if (b === '$' && text[k + 1] === "'") {
          k += 2;
          while (k < end) {
            if (text[k] === '\\') k += 2;
            else if (text[k] === "'") {
              k++;
              break;
            } else k++;
          }
          continue;
        }
        if (b === "'") {
          k++;
          while (k < end && text[k] !== "'") k++;
          k++;
          continue;
        }
        if (b === '"') {
          k = skipDoubleQuote(k + 1);
          continue;
        }
        if (b === '`') {
          k = Math.min(flatCloseBacktick(k, end, false) + 1, end);
          continue;
        }
        if (b === '$' && text[k + 1] === '(' && text[k + 2] === '(') {
          k = skipArithmetic(k + 3, 2);
          continue;
        }
        if (b === '$' && text[k + 1] === '{') {
          k = Math.min(skipParameter(k + 2), end);
          continue;
        }
        if (b === '$' && text[k + 1] === '(') {
          k = Math.min(flatCloseParen(k + 1, end, escapedQuotes, serializedNewlines, cache) + 1, end);
          continue;
        }
        if (b === '(') nesting++;
        else if (b === ')') nesting--;
        k++;
      }
      return k;
    };
    const skipParameterImpl = (at) => {
      let k = at;
      let braces = 1;
      while (k < end && braces > 0) {
        const b = text[k];
        if (b === '\\') {
          k += 2;
          continue;
        }
        if (b === '$' && text[k + 1] === "'") {
          k += 2;
          while (k < end) {
            if (text[k] === '\\') k += 2;
            else if (text[k] === "'") {
              k++;
              break;
            } else k++;
          }
          continue;
        }
        if (b === "'") {
          k++;
          while (k < end && text[k] !== "'") k++;
          k++;
          continue;
        }
        if (b === '"') {
          k = Math.min(skipDoubleQuote(k + 1), end);
          continue;
        }
        if (b === '$' && text[k + 1] === '{') {
          k = Math.min(skipParameter(k + 2), end);
          continue;
        }
        if (b === '$' && text[k + 1] === '(') {
          k = Math.min(flatCloseParen(k + 1, end, escapedQuotes, serializedNewlines, cache) + 1, end);
          continue;
        }
        if (b === '`') {
          k = Math.min(flatCloseBacktick(k, end, escapedQuotes) + 1, end);
          continue;
        }
        if (b === '}') braces--;
        k++;
      }
      return k;
    };
    const skipDoubleQuoteImpl = (at) => {
      let k = at;
      while (k < end) {
        const b = text[k];
        if (b === '\\') {
          if (escapedQuotes && text[k + 1] === '"') return Math.min(k + 2, end);
          k += 2;
          continue;
        }
        if (b === '$' && text[k + 1] === '{') {
          k = Math.min(skipParameter(k + 2), end);
          continue;
        }
        if (b === '$' && text[k + 1] === '(' && text[k + 2] === '(') {
          k = skipArithmetic(k + 3, 2);
          continue;
        }
        if (b === '$' && text[k + 1] === '(') {
          k = Math.min(flatCloseParen(k + 1, end, escapedQuotes, serializedNewlines, cache) + 1, end);
          continue;
        }
        if (b === '`') {
          k = Math.min(flatCloseBacktick(k, end, escapedQuotes) + 1, end);
          continue;
        }
        if (b === '"') return Math.min(k + 1, end);
        k++;
      }
      return end;
    };
    const withLocalDepth = (at, run) => {
      if (tooDeep >= 0) return end;
      if (flatDepth >= LEX_MAX_DEPTH * 2) {
        tooDeep = at;
        return end;
      }
      flatDepth++;
      try {
        return run();
      } finally {
        flatDepth--;
      }
    };
    const skipArithmetic = (start, nesting) => withLocalDepth(start, () => skipArithmeticImpl(start, nesting));
    const skipParameter = (at) => withLocalDepth(at, () => skipParameterImpl(at));
    const skipDoubleQuote = (at) => withLocalDepth(at, () => skipDoubleQuoteImpl(at));
    if (open > 0 && text[open - 1] === '$' && text[open + 1] === '(') {
      // Arithmetic expansion `$((...))` is not a command substitution: skip its content without shell parsing.
      return Math.min(Math.max(open + 1, skipArithmetic(open + 2, 2) - 1), end);
    }
    while (j < end) {
      const c = text[j];
      const continuation = c === '\\' && (text[j + 1] === '\n' || text[j + 1] === '\r');
      if (redirectionPending && depth === redirectionPendingDepth) {
        const redirectionContinuation = c === '\\' && (text[j + 1] === '\n' || text[j + 1] === '\r');
        if (/\s/.test(c) || redirectionContinuation) {
          // wait for the operand word
        } else if (!/[;&|()<>]/.test(c)) {
          redirectionPending = false;
          redirectionWord = true;
          redirectionSaved = commandStart;
          redirectionDepth = depth;
          commandStart = false;
        } else redirectionPending = false;
      }
      if (redirectionWord && depth === redirectionDepth && /[\s;&|()<>]/.test(c)) {
        redirectionWord = false;
        commandStart = redirectionSaved;
      }
      let caseSubjectStart = false;
      if (cases.length > 0) {
        const top = cases[cases.length - 1];
        if (top.depth === depth && top.state === 'start' && !/\s/.test(c) && !continuation) {
          top.state = 'subject';
          caseSubjectStart = true;
        }
      }
      if (c === '-' && commandStart && timePrefix) {
        const timingOption = timeOptionAt(j, end);
        if (timingOption !== null) {
          if (timingOption.word === '--') timePrefix = false;
          atWordStart = false;
          j = timingOption.end;
          continue;
        }
      }
      if (timePrefix && !/\s/.test(c) && !continuation) timePrefix = false;
      if (c === '\\') {
        if (escapedQuotes && text[j + 1] === '"') {
          atWordStart = false;
          commandStart = false;
          j = skipDoubleQuote(j + 2);
          continue;
        }
        if (serializedNewlines && (text[j + 1] === 'n' || text[j + 1] === 'r')) {
          commandStart = true;
          atWordStart = true;
          j = currentHeredocs().length > 0 ? consumeHeredocs(j + 2, true) : j + 2;
          continue;
        }
        if (text[j + 1] !== '\n' && text[j + 1] !== '\r') {
          atWordStart = false;
          commandStart = false;
        }
        j += 2;
        continue;
      }
      if (/\s/.test(c)) {
        if (c === '\n' || c === '\r') {
          if (!inArrayData) commandStart = !(cases.length > 0 && cases[cases.length - 1].state === 'pattern' && cases[cases.length - 1].depth === depth);
          if (currentHeredocs().length > 0) {
            atWordStart = true;
            wordStartCommand = false;
            assignmentName = false;
            assignmentWord = false;
            wordStartIndex = -1;
            j = consumeHeredocs(j + 1, false);
            continue;
          }
        } else if (assignmentWord) {
          commandStart = true;
        }
        atWordStart = true;
        wordStartCommand = false;
        assignmentName = false;
        assignmentWord = false;
        wordStartIndex = -1;
        j++;
        continue;
      }
      if (functionPending) {
        functionPending = false;
        if (!/[\s;&|()<>]/.test(c)) {
          commandStart = true;
          atWordStart = false;
          j = wordWithContinuationsEnd(j, end);
          continue;
        }
      }
      if (c === '[' && !inArrayData && commandStart) {
        const condStart = conditionalOpenEnd(j, end);
        if (condStart > 0) {
          // Bash allows `then`/`do` immediately after `[[ ... ]]`.
          commandStart = true;
          atWordStart = false;
          j = Math.min(skipRawConditional(condStart, end, false), end);
          continue;
        }
      }
      const flatSubscriptPrev = c === '[' ? previousLogicalIndex(open + 1, j) : -1;
      const flatSubscriptToken = c === '[' && (inArrayData || (wordStartCommand && wordStartIndex >= 0
        && assignmentNameAt(wordStartIndex, j)));
      if (c === '[' && flatSubscriptToken && (inArrayData || (flatSubscriptPrev >= 0 && /[A-Za-z0-9_\]}]/.test(text[flatSubscriptPrev])))) {
        const after = skipRawSubscript(j + 1, end, false);
        const assignAt = skipContinuations(after, end);
        const plusAt = assignAt < end && text[assignAt] === '+' ? skipContinuations(assignAt + 1, end) : assignAt;
        if (assignAt < end && (text[assignAt] === '=' || (text[assignAt] === '+' && plusAt < end && text[plusAt] === '='))) {
          atWordStart = false;
          commandStart = false;
          assignmentName = false;
          assignmentWord = true;
          j = Math.min(skipRawSubscript(j + 1, end, false), end);
          continue;
        }
      }
      if (c === '$' && text[j + 1] === "'") {
        atWordStart = false;
        commandStart = false;
        j += 2;
        while (j < end) {
          if (text[j] === '\\') j += 2;
          else if (text[j] === "'") {
            j++;
            break;
          } else j++;
        }
        continue;
      }
      if (c === "'") {
        atWordStart = false;
        commandStart = false;
        j++;
        while (j < end && text[j] !== "'") j++;
        j++;
        continue;
      }
      if (c === '"') {
        atWordStart = false;
        commandStart = false;
        j = skipDoubleQuote(j + 1);
        continue;
      }
      if (c === '`') {
        atWordStart = false;
        commandStart = false;
        j = Math.min(flatCloseBacktick(j, end, false) + 1, end);
        continue;
      }
      if (c === '#' && atWordStart) {
        j++;
        while (j < end && text[j] !== '\n' && text[j] !== '\r' && !(serializedNewlines && text[j] === '\\' && (text[j + 1] === 'n' || text[j + 1] === 'r'))) j++;
        const serializedNewline = serializedNewlines && j < end && text[j] === '\\';
        if (j < end) j += serializedNewline ? 2 : 1;
        if (currentHeredocs().length > 0) j = consumeHeredocs(j, serializedNewline);
        if (!inArrayData) commandStart = !(cases.length > 0 && cases[cases.length - 1].state === 'pattern' && cases[cases.length - 1].depth === depth);
        atWordStart = true;
        continue;
      }
      if (c === '$') {
        const p = skipContinuations(j + 1, end);
        if (p < end && text[p] === '{') {
          atWordStart = false;
          commandStart = false;
          j = Math.min(skipParameter(p + 1), end);
          continue;
        }
        if (p < end && text[p] === '[') {
          atWordStart = false;
          commandStart = false;
          j = Math.min(skipRawSubscript(p + 1, end, false), end);
          continue;
        }
        if (p < end && text[p] === '(') {
          const q = skipContinuations(p + 1, end);
          if (q < end && text[q] === '(') {
            atWordStart = false;
            commandStart = false;
            j = skipArithmetic(q + 1, 2);
            wordJoinAt[j] = 1;
            continue;
          }
        }
      }
      if (c === '(') {
        const p = skipContinuations(j + 1, end);
        if (p < end && text[p] === '(') {
          atWordStart = false;
          // `for ((...)) do` needs no separator, so the header leaves command position for `do`
          commandStart = true;
          j = skipArithmetic(p + 1, 2);
          continue;
        }
      }
      if (c === '<') {
        const hp = skipContinuations(j + 1, end);
        if (hp < end && text[hp] === '<') {
          const hq = skipContinuations(hp + 1, end);
          if (hq < end && text[hq] === '<') {
            redirectionPending = true;
            redirectionPendingDepth = depth;
            j = hq + 1;
            continue;
          }
          let k = hq;
          let stripTabs = false;
        while (k < end && text[k] === '\\' && (text[k + 1] === '\n' || text[k + 1] === '\r')) {
          k += text[k + 1] === '\r' && text[k + 2] === '\n' ? 3 : 2;
        }
        if (text[k] === '-') {
          stripTabs = true;
          k++;
        }
        while (k < end) {
          if (text[k] === ' ' || text[k] === '\t') { k++; continue; }
          if (text[k] === '\\' && (text[k + 1] === '\n' || text[k + 1] === '\r')) {
            k += text[k + 1] === '\r' && text[k + 2] === '\n' ? 3 : 2;
            continue;
          }
          break;
        }
        let delim = '';
        let hasDelim = false;
        let quoted = false;
        while (k < end) {
          const d = text[k];
          const dOpener = d === '$' ? dollarOpenerAt(k, end) : -1;
          if (d === '\\' && (text[k + 1] === '\n' || text[k + 1] === '\r')) {
            k += 2;
            continue;
          }
          if (d === '$' && dOpener < end && text[dOpener] === '(') {
            hasDelim = true;
            const second = skipContinuations(dOpener + 1, end);
            const after = second < end && text[second] === '('
              ? Math.min(skipArithmetic(second + 1, 2), end)
              : Math.min(flatCloseParen(dOpener, end, escapedQuotes, serializedNewlines) + 1, end);
            delim += text.slice(k, after);
            k = after;
            continue;
          }
          if (d === '$' && dOpener < end && text[dOpener] === '{') {
            hasDelim = true;
            const after = Math.min(skipParameter(dOpener + 1), end);
            delim += text.slice(k, after);
            k = after;
            continue;
          }
          if (d === '`') {
            hasDelim = true;
            const after = Math.min(flatCloseBacktick(k, end, escapedQuotes) + 1, end);
            delim += text.slice(k, after);
            k = after;
            continue;
          }
          if (/\s/.test(d) || /[;&|()<>]/.test(d)) break;
          if (d === '\\' && serializedNewlines && (text[k + 1] === 'n' || text[k + 1] === 'r')) break;
          hasDelim = true;
          if (escapedQuotes && d === '\\' && text[k + 1] === '"') {
            quoted = true;
            k += 2;
            while (k < end) {
              if (text[k] === '\\' && text[k + 1] === '"') {
                k += 2;
                break;
              }
              if (text[k] === '\\' && k + 1 < end) {
                const next = text[k + 1];
                if (next === '\n' || next === '\r') {
                  k += 2;
                } else if (next === '$' || next === '`' || next === '"' || next === '\\') {
                  delim += next;
                  k += 2;
                } else {
                  delim += '\\';
                  k++;
                }
              } else {
                delim += text[k];
                k++;
              }
            }
            continue;
          }
          if (d === '$' && dOpener < end && text[dOpener] === '"') {
            quoted = true;
            k = dOpener + 1;
            while (k < end && text[k] !== '"') {
              if (text[k] === '\\' && k + 1 < end) {
                const next = text[k + 1];
                if (next === '\n' || next === '\r') {
                  k += 2;
                } else if (next === '$' || next === '`' || next === '"' || next === '\\') {
                  delim += next;
                  k += 2;
                } else {
                  delim += '\\';
                  k++;
                }
              } else {
                delim += text[k];
                k++;
              }
            }
            if (text[k] === '"') k++;
            continue;
          }
          if (d === '$' && dOpener < end && text[dOpener] === "'") {
            quoted = true;
            k = dOpener + 1;
            let truncated = false;
            const bytes = [];
            const pushText = (value) => pushUtf8Bytes(bytes, value);
            while (k < end && text[k] !== "'") {
              if (truncated) {
                if (text[k] === '\\' && k + 1 < end) k += 2;
                else k++;
                continue;
              }
              if (text[k] === '\\' && k + 1 < end) {
                const e = text[k + 1];
                if (e === 'n') { pushText('\n'); k += 2; }
                else if (e === 't') { pushText('\t'); k += 2; }
                else if (e === 'r') { pushText('\r'); k += 2; }
                else if (e === 'a') { bytes.push(7); k += 2; }
                else if (e === 'b') { bytes.push(8); k += 2; }
                else if (e === 'e' || e === 'E') { bytes.push(27); k += 2; }
                else if (e === 'f') { pushText('\f'); k += 2; }
                else if (e === 'v') { pushText('\v'); k += 2; }
                else if (e === 'c' && k + 2 < end) {
                  const ctl = text[k + 2];
                  const code = ctl === '?' ? 127 : (ctl.toUpperCase().charCodeAt(0) & 0x1f);
                  if (code === 0) truncated = true;
                  else bytes.push(code);
                  k += 3;
                }
                else if (e === 'x') {
                  let p = k + 2;
                  let hex = '';
                  while (p < end && hex.length < 2 && /[0-9A-Fa-f]/.test(text[p])) hex += text[p++];
                  if (hex.length > 0) {
                    const code = parseInt(hex, 16);
                    if (code === 0) truncated = true;
                    else bytes.push(code);
                    k = p;
                  } else {
                    pushText(String.fromCharCode(92) + 'x');
                    k += 2;
                  }
                } else if (e === 'u' || e === 'U') {
                  const max = e === 'u' ? 4 : 8;
                  let p = k + 2;
                  let hex = '';
                  while (p < end && hex.length < max && /[0-9A-Fa-f]/.test(text[p])) hex += text[p++];
                  if (hex.length > 0) {
                    const codePoint = parseInt(hex, 16);
                    if (codePoint === 0) truncated = true;
                    else pushText(codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : String.fromCharCode(codePoint & 0xFFFF));
                    k = p;
                  } else {
                    pushText(String.fromCharCode(92) + e);
                    k += 2;
                  }
                } else if (e >= '0' && e <= '7') {
                  let p = k + 1;
                  let oct = '';
                  while (p < end && oct.length < 3 && text[p] >= '0' && text[p] <= '7') oct += text[p++];
                  const code = parseInt(oct, 8) & 0xff;
                  if (code === 0) truncated = true;
                  else bytes.push(code);
                  k = p;
                } else {
                  pushText(e === '\\' || e === "'" || e === '"' || e === '?' ? e : String.fromCharCode(92) + e);
                  k += 2;
                }
              } else {
                if (text[k] === '\0') truncated = true;
                else pushText(text[k]);
                k++;
              }
            }
            delim += utf8StringFromBytes(bytes);
            if (text[k] === "'") k++;
            continue;
          }
          if (d === '\\' && k + 1 < end) {
            quoted = true;
            delim += text[k + 1];
            k += 2;
          } else if (d === "'" || d === '"') {
            quoted = true;
            const q = d;
            k++;
            while (k < end && text[k] !== q) {
              if (q === '"' && text[k] === '\\' && k + 1 < end) {
                const next = text[k + 1];
                if (next === '\n' || next === '\r') {
                  k += 2;
                } else if (next === '$' || next === '`' || next === '"' || next === '\\') {
                  delim += next;
                  k += 2;
                } else {
                  delim += '\\';
                  k++;
                }
                continue;
              }
              delim += text[k];
              k++;
            }
            if (text[k] === q) k++;
          } else {
            delim += d;
            k++;
          }
        }
          if (hasDelim) {
            currentHeredocs().push({ delim, stripTabs, quoted });
            j = k;
            atWordStart = false;
            continue;
          }
        }
      }
      const patternStartBefore = cases.length > 0 && cases[cases.length - 1].state === 'pattern' && cases[cases.length - 1].depth === depth && cases[cases.length - 1].patternStart;
      if (cases.length > 0) {
        const top = cases[cases.length - 1];
        if (top.state === 'pattern' && top.depth === depth && top.patternStart && !/\s/.test(c) && c !== '(' && !continuation && !(c === '#' && atWordStart)) top.patternStart = false;
      }
      if (/[A-Za-z_]/.test(c) && !inArrayData && isLogicalWordBoundary(open + 1, j)) {
        const scanned = scanReservedToken(j, end);
        const k = scanned.end;
        if (atWordStart) {
          wordStartCommand = commandStart;
          wordStartIndex = j;
          assignmentName = commandStart;
          assignmentWord = false;
        }
        if (k < end && !/[\s;&|()<>]/.test(text[k])) {
          // The run is only part of a shell word (`case-helper`, `in-x`): consume it as an ordinary word.
          commandStart = false;
          atWordStart = false;
          j = k;
          continue;
        }
        const token = scanned.token;
        wordStartCommand = false;
        assignmentName = false;
        assignmentWord = false;
        wordStartIndex = -1;
        if (cases.length > 0) {
          const top = cases[cases.length - 1];
          if (top.depth === depth) {
            if (top.state === 'subject' && token === 'in' && !caseSubjectStart) {
              top.state = 'pattern';
              top.patternStart = true;
            } else if (token === 'esac' && ((top.state === 'pattern' && patternStartBefore) || (top.state === 'body' && commandStart))) cases.pop();
          }
        }
        const wasCommandStart = commandStart;
        if (token === 'function' && wasCommandStart) {
          functionPending = true;
          commandStart = true;
          atWordStart = false;
          j = k;
          continue;
        }
        if (token === 'coproc' && wasCommandStart) {
          const nameEnd = coprocNameEnd(k, end);
          if (nameEnd > 0) {
            commandStart = true;
            atWordStart = false;
            j = nameEnd;
            continue;
          }
        }
        if (token === 'case' && wasCommandStart) cases.push({ state: 'start', depth, patternStart: false });
        commandStart = wasCommandStart && /^(?:then|do|else|elif|if|while|until|time|coproc)$/.test(token);
        if (token === 'time' && wasCommandStart) timePrefix = true;
        if (cases.length > 0 && cases[cases.length - 1].state === 'pattern' && cases[cases.length - 1].depth === depth) commandStart = false;
        atWordStart = false;
        j = k;
        continue;
      }
      if (cases.length > 0 && cases[cases.length - 1].state === 'pattern' && c === ')' && depth === cases[cases.length - 1].depth) {
        cases[cases.length - 1].state = 'body';
        commandStart = true;
        atWordStart = true;
        j++;
        continue;
      }
      if (cases.length > 0 && cases[cases.length - 1].state === 'pattern' && c === '(' && depth === cases[cases.length - 1].depth && cases[cases.length - 1].patternStart) {
        cases[cases.length - 1].patternStart = false;
        commandStart = false;
        atWordStart = false;
        j++;
        continue;
      }
      if (c === ';' && cases.length > 0 && cases[cases.length - 1].state === 'body' && cases[cases.length - 1].depth === depth) {
        const termEnd = caseTerminatorEnd(j, end);
        if (termEnd > j) {
          cases[cases.length - 1].state = 'pattern';
          cases[cases.length - 1].patternStart = true;
          commandStart = false;
          atWordStart = true;
          j = termEnd;
          continue;
        }
      }
      if (c === '{' && commandStart) {
        const p = skipContinuations(j + 1, end);
        if (p >= end || /[\s;&|(){}<>]/.test(text[p])) {
          // A standalone `{` opens a brace group: the next word is still in command position.
          atWordStart = false;
          j++;
          continue;
        }
      }
      if (c === '!' && commandStart) {
        const p = skipContinuations(j + 1, end);
        if (p >= end || /[\s;&|()<>]/.test(text[p])) {
          atWordStart = false;
          j++;
          continue;
        }
      }
      if (c === '<' || c === '>') {
        const p = skipContinuations(j + 1, end);
        if (p < end && text[p] === '(') {
          parenStates.push({ commandStart, atWordStart, wordStartCommand, assignmentName, assignmentWord, wordStartIndex, substitution: true, openAt: p, parentArrayData: inArrayData });
          depth++;
          pendingHeredocs.push([]);
          inArrayData = false;
          commandStart = true;
          atWordStart = true;
          wordStartCommand = false;
          assignmentName = false;
          assignmentWord = false;
          wordStartIndex = -1;
          j = p + 1;
          continue;
        }
      }
      if (c === '<' || c === '>') {
        redirectionPending = true;
        redirectionPendingDepth = depth;
        atWordStart = false;
        const p = skipContinuations(j + 1, end);
        const next = text[p];
        j = next === '&' || next === '|' || (c === '<' && next === '>') || (c === '>' && next === '>') ? p + 1 : j + 1;
        continue;
      }
      if (c === '(' || c === '$') {
        let substitution = false;
        let openParen = -1;
        if (c === '$') {
          const p = skipContinuations(j + 1, end);
          if (p < end && text[p] === '(') {
            substitution = true;
            openParen = p;
          }
        } else openParen = j;
        if (openParen >= 0) {
          const prevParen = previousLogicalIndex(open + 1, openParen);
          const arrayEntry = !substitution && prevParen >= 0 && text[prevParen] === '=';
          const patternGroup = !substitution && !arrayEntry && cases.length > 0 && cases[cases.length - 1].state === 'pattern' && cases[cases.length - 1].depth === depth;
          const extglobGroup = !substitution && !arrayEntry && prevParen >= 0 && /[?*+@!]/.test(text[prevParen]);
          const dataGroup = patternGroup || extglobGroup;
          parenStates.push({ commandStart, atWordStart, wordStartCommand, assignmentName, assignmentWord, wordStartIndex, substitution, arrayEntry, dataGroup, openAt: substitution ? openParen : j, parentArrayData: inArrayData });
          depth++;
          wordStartCommand = false;
          assignmentName = false;
          assignmentWord = false;
          wordStartIndex = -1;
          // Only a command substitution opens its own heredoc parsing level; an ordinary `(` group consumes
          // pending heredocs at a newline in the enclosing level.
          if (substitution) pendingHeredocs.push([]);
          if (substitution) {
            commandStart = true;
            inArrayData = false;
          } else if (arrayEntry) {
            commandStart = false;
            inArrayData = true;
          } else if (dataGroup) {
            commandStart = false;
            inArrayData = true;
          } else if (inArrayData) {
            commandStart = false;
          } else {
            commandStart = true;
          }
          atWordStart = true;
          j = (substitution ? openParen : j) + 1;
          continue;
        }
      }
      if (c === ')') {
        depth--;
        const saved = parenStates.pop();
        if (cache && saved?.substitution && saved.openAt >= 0) cache[saved.openAt] = j + 1;
        if (saved?.substitution || saved?.dataGroup) wordJoinAt[j + 1] = 1;
        inArrayData = saved ? Boolean(saved.parentArrayData) : false;
        wordStartCommand = Boolean(saved?.wordStartCommand);
        assignmentName = Boolean(saved?.assignmentName);
        assignmentWord = Boolean(saved?.assignmentWord);
        wordStartIndex = saved?.wordStartIndex ?? -1;
        if (saved?.substitution && pendingHeredocs.length > 1) pendingHeredocs.pop();
        if (depth === 0) return j;
        const isFunction = saved && !saved.substitution && !saved.arrayEntry && !saved.dataGroup && saved.openAt > 0 && blanksWithContinuations(saved.openAt + 1, j, /[ \t]/)
          && beforeParenIsWord(saved.openAt);
        if (isFunction) {
          commandStart = true;
          atWordStart = true;
        } else if (saved) {
          // A word in command position (a substitution or group used as the executable) consumes command position.
          commandStart = saved.commandStart && !saved.atWordStart;
          atWordStart = false;
        } else {
          commandStart = true;
          atWordStart = true;
        }
        j++;
        continue;
      }
      if (c === '&' && !inArrayData) {
        const p = skipContinuations(j + 1, end);
        if (p < end && text[p] === '>') {
          redirectionPending = true;
          redirectionPendingDepth = depth;
          atWordStart = false;
          const q = skipContinuations(p + 1, end);
          j = q < end && text[q] === '>' ? q + 1 : p + 1;
          continue;
        }
      }
      if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '\r') {
        if (inArrayData) {
          atWordStart = true;
          j++;
          continue;
        }
        if (c === '|' && cases.length > 0 && cases[cases.length - 1].state === 'pattern' && cases[cases.length - 1].depth === depth) {
          atWordStart = true;
          j++;
          continue;
        }
        commandStart = true;
        atWordStart = true;
        wordStartCommand = false;
        assignmentName = false;
        assignmentWord = false;
        wordStartIndex = -1;
        j++;
        continue;
      }
      if (atWordStart) {
        wordStartCommand = commandStart;
        wordStartIndex = j;
        assignmentName = commandStart && /[A-Za-z_]/.test(c);
        assignmentWord = false;
      }
      if (assignmentName) {
        if (c === '=') {
          assignmentWord = true;
          assignmentName = false;
        } else if (c === '+' && text[j + 1] === '=') {
          assignmentWord = true;
          assignmentName = false;
        } else if (!/[A-Za-z0-9_]/.test(c)) {
          assignmentName = false;
        }
      }
      if (c !== '<' && c !== '>') commandStart = false;
      atWordStart = false;
      j++;
    }
    return end;
  }
  function flatCloseParen(open, end, escapedQuotes = false, serializedNewlines = false, cache = null) {
    if (tooDeep >= 0) return end;
    if (flatDepth >= LEX_MAX_DEPTH * 2) {
      tooDeep = open;
      return end;
    }
    flatDepth++;
    try {
      return flatCloseParenImpl(open, end, escapedQuotes, serializedNewlines, cache);
    } finally {
      flatDepth--;
    }
  }
  function flatCloseBacktick(open, end, escaped) {
    let j = open + 1;
    while (j < end) {
      if (escaped) {
        if (text[j] === '\\' && text[j + 1] === '`') return j + 1;
        if (text[j] === '\\') j += 2;
        else if (text[j] === '`') return j;
        else j++;
      } else if (text[j] === '\\' && text[j + 1] === '`') {
        const nested = flatCloseBacktick(j + 1, end, true);
        j = Math.min(nested + 1, end);
      } else if (text[j] === '\\') {
        j += 2;
      } else if (text[j] === '`') {
        return j;
      } else {
        j++;
      }
    }
    return end;
  }
  const scanContext = (start, end, flat, onWord, onBoundary, onQuote, onSub, serializedNewlines = false, depth = 0) => {
    let i = start;
    let atWordStart = true;
    let inComment = false;
    while (i < end) {
      const c = text[i];
      if (c === ';' || c === '&' || c === '|' || c === '\n') {
        onBoundary?.(i);
        i++;
        atWordStart = true;
        if (c === '\n') inComment = false;
        continue;
      }
      if (WHITE.test(c) || c === '\r' || c === ')') {
        i++;
        atWordStart = true;
        if (c === '\r') inComment = false;
        continue;
      }
      if (c === '#' && atWordStart && !inComment) inComment = true;
      // A substitution at a word start is one word of unknown text (SUBSTITUTION), which may be the value of an option (createLoginReader).
      if (flat) {
        if (c === '$' && i + 1 < end && text[i + 1] === '(') {
          const from = i;
          if (close[i + 1] !== 0) i = afterRegion(i + 1, end);
          else {
            const closeParen = flatCloseParen(i + 1, end, false, serializedNewlines);
            onSub?.(i + 1, i + 2, closeParen, closeParen);
            i = Math.min(closeParen + 1, end);
          }
          onWord(from, i, SUBSTITUTION);
          atWordStart = false;
          continue;
        }
        if (c === '`') {
          const from = i;
          if (close[i] !== 0) i = afterRegion(i, end);
          else {
            const closeTick = flatCloseBacktick(i, end, false);
            onSub?.(i, i + 1, closeTick, closeTick);
            i = Math.min(closeTick + 1, end);
          }
          onWord(from, i, SUBSTITUTION);
          atWordStart = false;
          continue;
        }
        if (c === '<' || c === '>') {
          const p = skipContinuations(i + 1, end);
          if (p < end && text[p] === '(') {
            const closeParen = flatCloseParen(p, end, false, serializedNewlines);
            onSub?.(p, p + 1, closeParen, closeParen);
            const after = Math.min(closeParen + 1, end);
            onWord(i, after, SUBSTITUTION);
            i = after;
            atWordStart = false;
            continue;
          }
        }
      } else {
        if (c === '$' && i + 1 < end && text[i + 1] === '(' && close[i + 1] !== 0) {
          const from = i;
          i = afterRegion(i + 1, end);
          onWord(from, i, SUBSTITUTION);
          atWordStart = false;
          continue;
        }
        if (c === '`' && close[i] !== 0) {
          const from = i;
          i = afterRegion(i, end);
          onWord(from, i, SUBSTITUTION);
          atWordStart = false;
          continue;
        }
        if (c === '(' && close[i] !== 0) {
          i = afterRegion(i, end);
          atWordStart = false;
          continue;
        }
      }
      atWordStart = false;
      const wordStart = i;
      let value = '';
      let has = false;
      let braces = 0;
      while (i < end) {
        const ch = text[i];
        if (braces === 0 && (WHITE.test(ch) || ch === ';' || ch === '&' || ch === '|' || ch === '\r' || ch === ')')) break;
        if (ch === '$' && i + 1 < end && text[i + 1] === '{') {
          braces++;
          value += '${';
          has = true;
          i += 2;
          continue;
        }
        if (braces > 0 && ch === '}') {
          braces--;
          value += ch;
          has = true;
          i++;
          continue;
        }
        if ((ch === '@' || ch === '?' || ch === '*' || ch === '+' || ch === '!') && i + 1 < end) {
          const p = skipContinuations(i + 1, end);
          if (p < end && text[p] === '(') {
            const closeParen = flatCloseParen(p, end, false, serializedNewlines);
            if (closeParen < end && text[closeParen] === ')') {
              // Extglob groups are word data: scan only their nested substitutions, not literal words or separators.
              if (depth < LEX_MAX_DEPTH && /[$`'"<>]/.test(text.slice(p + 1, closeParen))) {
                scanContext(p + 1, closeParen, flat, () => {}, () => {}, onQuote, onSub, serializedNewlines, depth + 1);
              }
              value += text.slice(i, closeParen + 1);
              has = true;
              i = closeParen + 1;
              continue;
            }
          }
        }
        if (ch === '$' && i + 1 < end && text[i + 1] === '(' && text[i + 2] === '(') {
          const afterArith = Math.min(skipRawArithmetic(i + 3, end, false), end);
          value += text.slice(i, afterArith);
          has = true;
          i = afterArith;
          continue;
        }
        if (ch === '$' && i + 1 < end && text[i + 1] === '{') {
          if (close[i + 1] !== 0) {
            i = afterRegion(i + 1, end);
            has = true;
            continue;
          }
          if (flat) {
            const closeParen = flatCloseParen(i + 1, end, false, serializedNewlines);
            onSub?.(i + 1, i + 2, closeParen, closeParen);
            i = Math.min(closeParen + 1, end);
            has = true;
            continue;
          }
        }
        if (ch === '`') {
          if (close[i] !== 0) {
            i = afterRegion(i, end);
            has = true;
            continue;
          }
          if (flat) {
            const closeTick = flatCloseBacktick(i, end, false);
            onSub?.(i, i + 1, closeTick, closeTick);
            i = Math.min(closeTick + 1, end);
            has = true;
            continue;
          }
        }
        if (flat && (ch === '<' || ch === '>') && i + 1 < end && text[i + 1] === '(') {
          const closeParen = flatCloseParen(i + 1, end, false, serializedNewlines);
          onSub?.(i + 1, i + 2, closeParen, closeParen);
          i = Math.min(closeParen + 1, end);
          has = true;
          continue;
        }
        if (flat && ch === '\\' && i + 2 < end && text[i + 1] === '$' && text[i + 2] === '(') {
          const closeParen = flatCloseParen(i + 2, end, true, serializedNewlines);
          onSub?.(i + 2, i + 3, closeParen, closeParen);
          i = Math.min(closeParen + 1, end);
          has = true;
          continue;
        }
        if (flat && ch === '\\' && i + 1 < end && text[i + 1] === '`') {
          const closeTick = flatCloseBacktick(i + 1, end, true);
          onSub?.(i + 1, i + 2, closeTick, closeTick);
          i = Math.min(closeTick + 1, end);
          has = true;
          continue;
        }
        if (!flat && ch === '$' && i + 1 < end && text[i + 1] === "'" && close[i + 1] !== 0) {
          const closed = close[i + 1] > 0;
          const after = closed ? Math.min(close[i + 1], end) : end;
          value += text.slice(i + 2, closed ? after - 1 : end);
          has = true;
          i = after;
          continue;
        }
        if (!flat && ch === "'" && close[i] !== 0) {
          const closed = close[i] > 0;
          const after = closed ? Math.min(close[i], end) : end;
          value += text.slice(i + 1, closed ? after - 1 : end);
          has = true;
          i = after;
          continue;
        }
        if (!flat && ch === '"' && close[i] !== 0) {
          const closed = close[i] > 0;
          const after = closed ? Math.min(close[i], end) : end;
          value += dqText(i + 1, closed ? after - 1 : end);
          has = true;
          i = after;
          continue;
        }
        if (!flat && ch === '(' && close[i] !== 0) {
          i = afterRegion(i, end);
          has = true;
          continue;
        }
        if (ch === "'" || ch === '"') {
          const quote = ch;
          const innerStart = i + 1;
          let j = i + 1;
          let inner = '';
          while (j < end) {
            const qc = text[j];
            if (qc === '\\' && j + 1 < end) {
              inner += text[j + 1];
              j += 2;
            } else if (qc === quote) break;
            else if (quote === '"' && qc === '`') {
              const afterTick = Math.min(flatCloseBacktick(j, end, false) + 1, end);
              inner += text.slice(j, afterTick);
              j = afterTick;
            } else if (quote === '"' && qc === '$' && text[j + 1] === '(' && text[j + 2] === '(') {
              const afterArith = Math.min(skipRawArithmetic(j + 3, end, false), end);
              inner += text.slice(j, afterArith);
              j = afterArith;
            } else if (quote === '"' && qc === '$' && text[j + 1] === '(') {
              const afterSub = Math.min(flatCloseParen(j + 1, end, false, serializedNewlines) + 1, end);
              inner += text.slice(j, afterSub);
              j = afterSub;
            } else if (quote === '"' && qc === '$' && text[j + 1] === '{') {
              const afterParam = Math.min(skipRawParameter(j + 2, end, false), end);
              inner += text.slice(j, afterParam);
              j = afterParam;
            } else {
              inner += qc;
              j++;
            }
          }
          if (flat) onQuote?.(i, innerStart, j, j);
          value += inner;
          has = true;
          i = j < end ? j + 1 : end;
          continue;
        }
        if (flat && ch === '\\' && i + 1 < end && (text[i + 1] === "'" || text[i + 1] === '"')) {
          // an escaped quote of the outer shell is a quote of the inner shell: `sh -c "docker \\"login\\" -p x"`
          const quote = text[i + 1];
          const innerStart = i + 2;
          let j = i + 2;
          let closeAt = end;
          let inner = '';
          while (j < end) {
            if (text[j] === '\\' && j + 1 < end && text[j + 1] === quote) {
              closeAt = j;
              j += 2;
              break;
            }
            if (text[j] === '\\' && j + 1 < end) {
              inner += text[j + 1];
              j += 2;
            } else if (text[j] === quote) {
              closeAt = j;
              j++;
              break;
            } else {
              inner += text[j];
              j++;
            }
          }
          onQuote?.(i + 1, innerStart, closeAt, closeAt);
          value += inner;
          has = true;
          i = j;
          continue;
        }
        if (ch === '\\') {
          if (inComment) {
            // A comment runs to its line ending: a backslash before the ending is text and must not continue the line.
            if (flat && serializedNewlines && (text[i + 1] === 'n' || text[i + 1] === 'r')) {
              onBoundary?.(i);
              i += 2;
              inComment = false;
              atWordStart = true;
              break;
            }
            if (text[i + 1] === '\n' || text[i + 1] === '\r') {
              i++;
              break;
            }
            value += ch;
            i++;
            has = true;
            continue;
          }
          if (i + 1 < end) {
            if (flat && serializedNewlines && (text[i + 1] === 'n' || text[i + 1] === 'r')) {
              onBoundary?.(i);
              i += 2;
              atWordStart = true;
              break;
            }
            // a line continuation (CRLF) joins the lines and adds nothing to the word, as LF does
            if (text[i + 1] === '\r' && text[i + 2] === '\n' && i + 2 < end) {
              i += 3;
              has = true;
              continue;
            }
            if (text[i + 1] !== '\n') value += text[i + 1];
            i += 2;
          } else {
            value += '\\';
            i++;
          }
          has = true;
          continue;
        }
        value += ch;
        i++;
        has = true;
      }
      if (has && value.length > 0) onWord(wordStart, i, value);
      // a word whose text is only a substitution ("$(cat ctx)") is still a word, of unknown text
      else if (has && /\$\(|`/.test(text.slice(wordStart, i))) onWord(wordStart, i, SUBSTITUTION);
    }
  };
  // The program events of a kind, from the lexed shell words of every context: a word that is a program of the kind, and (for the
  // password kind) a login phrase of adjacent words separated by blanks, so quoted words (`docker 'login'`, `'docker' login`) count too.
  // The gap between two adjacent shell words: blanks only, with escaped newlines (line continuations) allowed in between.
  const blankBetween = (from, to) => /^(?:[ \t]|\\\r?\n)+$/.test(text.slice(from, to));
  // Command boundaries and nested quoted scripts inside the quoted scripts that are scanned as flat contexts, added to the
  // lexer's marks once.
  const isSerializedRegion = (id) => {
    if (regionKind[id] === ANSI) return true;
    if (regionKind[id] !== DQ) return false;
    let p = regionOpen[id] - 1;
    while (p >= 0 && /\s/.test(text[p])) p--;
    return p >= 0 && (text[p] === ':' || text[p] === '[' || text[p] === ',');
  };
  const flatBoundaries = [];
  const nestedQuotes = [];
  const nestedSubs = [];
  let flatMarksAdded = false;
  let serializedCache;
  // Serialized argument lists: comma-separated quoted elements, and the enclosing `[` ... `]` even with mixed-type elements.
  const serializedLoginData = () => {
    if (serializedCache !== undefined) return serializedCache;
    const logins = [];
    const scopes = [];
    if (text.includes(',') && (text.includes('"') || text.includes("'"))) {
      const tokens = [];
      const arrayStack = [];
      for (let i = 0; i < n;) {
        const quote = text[i];
        if (quote !== '"' && quote !== "'") {
          if (quote === '[') arrayStack.push({ open: i, close: -1, scoped: false });
          else if (quote === ']' && arrayStack.length > 0) arrayStack.pop().close = i;
          i++;
          continue;
        }
        const array = arrayStack.length > 0 ? arrayStack[arrayStack.length - 1] : null;
        let j = i + 1;
        let value = '';
        while (j < n) {
          if (text[j] === '\\' && j + 1 < n) {
            value += text[j + 1];
            j += 2;
          } else if (text[j] === quote) break;
          else {
            value += text[j];
            j++;
          }
        }
        if (j >= n) break;
        let after = j + 1;
        while (after < n && /\s/.test(text[after])) after++;
        const key = text[after] === ':';
        tokens.push({ open: i, end: j + 1, value, array, key });
        i = j + 1;
      }
      const separated = (a, b) => !a.key && !b.key && /^\s*,\s*$/.test(text.slice(a.end, b.open));
      const adjacent = new Array(tokens.length);
      for (let k = 1; k < tokens.length; k++) adjacent[k] = separated(tokens[k - 1], tokens[k]);
      // A login word right after its tool (`docker login`, `helm registry login`) is read as before. The reader (createLoginReader)
      // adds the tools it reads beside them. Both keep the tool; the caller sorts and deduplicates the events.
      const addLogin = (toolIndex) => {
        const tool = tokens[toolIndex];
        const region = innermost(tool.open);
        logins.push([tool.open, region !== -1 && regionKind[region] <= DQ]);
        const array = tool.array;
        if (array !== null && array.close >= 0 && !array.scoped) {
          array.scoped = true;
          scopes.push([array.open, array.close]);
        }
      };
      for (let k = 1; k < tokens.length; k++) {
        if (!adjacent[k] || !LOGIN_WORD.test(tokens[k].value)) continue;
        let toolIndex = -1;
        if (LOGIN_TOOL_WORD.test(tokens[k - 1].value)) toolIndex = k - 1;
        else if (k >= 2 && REGISTRY_WORD.test(tokens[k - 1].value) && adjacent[k - 1] && HELM_WORD.test(tokens[k - 2].value)) toolIndex = k - 2;
        if (toolIndex !== -1) addLogin(toolIndex);
      }
      const login = createLoginReader();
      for (let k = 0; k < tokens.length; k++) {
        if (k === 0 || !adjacent[k]) login.reset();
        for (const toolIndex of login.feed(tokens[k].value, k, textLoginStart(tokens[k].value))) addLogin(toolIndex);
      }
    }
    serializedCache = { logins, scopes };
    return serializedCache;
  };
  const programEvents = (kind) => {
    const events = [];
    const word = PROGRAM_WORD[kind];
    const allWords = new RegExp(word.source, 'gi');
    const scan = (start, end, flat, depth = 0, serializedNewlines = false) => {
      let prev = null;
      let prev2 = null;
      const login = createLoginReader();
      scanContext(start, end, flat, (from, to, value) => {
        // a program of the kind at its source position in the raw word (a shell escape such as C:\\bin\\mysql.exe or
        // /opt/my\\ tools/curl keeps the program name there), or in the unescaped word when shell quoting split the name;
        // a quoted word is scanned from its region too, at the exact position of each of its words
        let foundRaw = false;
        // a substitution's words are scanned in their own region, so its text is not read again here
        if (value !== SUBSTITUTION) {
          for (const match of text.slice(from, to).matchAll(allWords)) {
            events.push([from + match.index, flat]);
            foundRaw = true;
          }
        }
        if (!foundRaw && word.test(value)) events.push([from, flat]);
        if (kind === 'password') {
          // the login word right after its tool, or after helm's registry, with blanks between them (as before the reader)
          const blank = prev !== null && prev.to <= from && blankBetween(prev.to, from);
          if (blank && LOGIN_WORD.test(value)) {
            if (LOGIN_TOOL_WORD.test(prev.value)) events.push([prev.from, flat]);
            else if (REGISTRY_WORD.test(prev.value) && prev2 !== null && prev2.to <= prev.from
              && blankBetween(prev2.to, prev.from) && HELM_WORD.test(prev2.value)) events.push([prev2.from, flat]);
          }
          // The reader adds the tools it reads beside these. A word that touches the word before it is the rest of one shell word
          // (`$(pwd)` then `/cfg`, or `$(brew --prefix)` then `/bin/docker`): only a word that starts a tool is fed, and it resets nothing.
          // Any other touching word is the rest of the substitution's word, so it is not fed.
          const touch = prev !== null && prev.to === from;
          const tool = textLoginStart(value);
          if (!touch || tool !== null) {
            if (!touch && (prev === null || prev.to > from || !blankBetween(prev.to, from))) login.reset();
            for (const toolIndex of login.feed(value, from, tool)) events.push([toolIndex, flat]);
          }
          prev2 = prev;
          prev = { from, to, value };
        }
      }, (at) => {
        if (flat && !flatMarksAdded) flatBoundaries.push(at);
      }, (openAt, contentStart, contentEnd, closeAt) => {
        if (!flat || depth >= LEX_MAX_DEPTH) return;
        if (!flatMarksAdded) nestedQuotes.push([openAt, closeAt]);
        if (contentStart < contentEnd) scan(contentStart, contentEnd, true, depth + 1, serializedNewlines);
      }, (openAt, contentStart, contentEnd, closeAt) => {
        if (!flat || depth >= LEX_MAX_DEPTH) return;
        if (!flatMarksAdded) nestedSubs.push([openAt, closeAt]);
        if (contentStart < contentEnd) scan(contentStart, contentEnd, true, depth + 1, serializedNewlines);
      }, serializedNewlines, depth);
    };
    scan(0, n, false);
    for (let id = 0; id < regionOpen.length; id++) {
      const start = regionOpen[id] + 1;
      const end = regionClose[id] === -1 ? n : regionClose[id];
      if (start < end) scan(start, end, regionKind[id] <= DQ, 0, isSerializedRegion(id));
    }
    const serialized = serializedLoginData();
    if (kind === 'password') {
      for (const login of serialized.logins) events.push(login);
    }
    if (!flatMarksAdded) {
      flatMarksAdded = true;
      if (flatBoundaries.length > 0 || nestedQuotes.length > 0 || nestedSubs.length > 0 || serialized.scopes.length > 0) {
        const pairs = [];
        for (let k = 0; k < marks.length; k += 2) pairs.push([marks[k], marks[k + 1]]);
        for (const at of flatBoundaries) pairs.push([at, 3]);
        for (const [openAt, closeAt] of nestedQuotes) pairs.push([openAt, 4], [closeAt, 5]);
        for (const [openAt, closeAt] of nestedSubs) pairs.push([openAt, 1], [closeAt, 2]);
        for (const [openAt, closeAt] of serialized.scopes) pairs.push([openAt, 6], [closeAt, 7]);
        pairs.sort((a, b) => a[0] - b[0]);
        marks.length = 0;
        for (const [at, what] of pairs) marks.push(at, what);
      }
    }
    events.sort((a, b) => a[0] - b[0] || Number(a[1]) - Number(b[1]));
    return events.filter((event, i) => i === 0 || event[0] !== events[i - 1][0] || event[1] !== events[i - 1][1]);
  };

  const markPairs = [];
  for (let k = 0; k < marks.length; k += 2) markPairs.push([marks[k], marks[k + 1]]);
  markPairs.sort((a, b) => a[0] - b[0]);
  marks.length = 0;
  for (const [at, what] of markPairs) marks.push(at, what);
  return {
    text,
    // whether a quote opens at `at` (it may never close)
    opens(at) {
      if (close[at] !== 0) return true;
      const quote = text[at];
      if (tooDeep >= 0 && at >= tooDeep) return false;
      // a quote that the pass did not open stands inside the text of an outer quote (the words of an inner shell, a JSON string), where
      // it opens one of its own; anywhere else it closes a quote and opens nothing
      if (quote !== '"' && quote !== "'") return false;
      const region = innermost(at);
      return region !== -1 && regionKind[region] <= DQ && regionClose[region] !== at;
    },
    // the index of the quote that closes the one opening at `at` (-1: it never closes, or none opens there)
    closeAt(at) {
      if (close[at] > 0) return close[at] - 1;
      if (close[at] < 0 || !this.opens(at)) return -1;
      // closes at its own next quote, within the text it stands in
      const quote = text[at];
      const limit = limitOf(innermost(at));
      for (let j = at + 1; j < limit; j++) {
        if (text[j] === '\\' && quote === '"') j++;
        else if (text[j] === quote) return j;
      }
      // it does not close before the quote around it does (an inner shell's quote written as \" in an outer one): the close of the outer one
      return limit < n ? limit : -1;
    },
    wordEnd(start) {
      if (tooDeep >= 0 && start >= tooDeep) return n;
      const region = innermost(start);
      const limit = limitOf(region);
      const opaque = region !== -1 && regionKind[region] <= DQ;
      let j = start;
      while (j < limit) {
        const c = text[j];
        const opener = c === '$' ? dollarOpenerAt(j, limit) : -1;
        if (opener >= 0 && text[opener] === '{') {
          let depth = 1;
          let k = opener + 1;
          while (k < limit && depth > 0) {
            const d = text[k];
            const inner = d === '$' ? dollarOpenerAt(k, limit) : -1;
            if (d === '\\') k += 2;
            else if (inner >= 0 && text[inner] === "'") {
              k = inner + 1;
              while (k < limit) {
                if (text[k] === '\\') k += 2;
                else if (text[k] === "'") { k++; break; }
                else k++;
              }
            } else if (d === "'") {
              k++;
              while (k < limit && text[k] !== "'") k++;
              k++;
            } else if (d === '"') {
              k = Math.min(skipRawDoubleQuoted(k, limit, false), limit);
            } else if (d === '`') {
              k = Math.min(skipRawBacktick(k, limit, false), limit);
            } else if (inner >= 0 && text[inner] === '{') {
              depth++;
              k = inner + 1;
            } else if (arithmeticOpenAt(inner, limit) >= 0) {
              k = Math.min(skipRawArithmetic(arithmeticOpenAt(inner, limit) + 1, limit, false), limit);
            } else if (inner >= 0 && text[inner] === '(') {
              if (close[inner] > 0) k = close[inner];
              else k = Math.min(skipRawSub(inner, limit, false), limit);
            } else if (d === '}') {
              depth--;
              k++;
            } else k++;
          }
          j = k;
          continue;
        }
        if (WHITE.test(c) || c === ';' || c === '&' || c === '|' || c === '\r' || c === ')') break;
        if (opaque) {
          // the text of an inner shell: its quotes and escapes are not read here, the word takes the rest of the text (fail closed)
          if (c === "'" || c === '"' || c === '\\' || c === '`' || (opener >= 0 && text[opener] === '(')) return limit;
          j++;
        } else if (c === '\\') j += 2;
        else if (c === "'" || c === '"' || c === '`') {
          if (close[j] < 1) return limit;
          j = close[j];
        } else if (c === '(' || (opener >= 0 && text[opener] === '(')) {
          const at = c === '(' ? j : opener;
          if (close[at] > 0) j = close[at];
          else if (c === '(') j++;
          else return limit;
        } else j++;
      }
      return Math.min(j, limit);
    },
    programSeenAt(kind) {
      let programs = programIndexes.get(kind);
      if (programs === undefined) {
        programs = programEvents(kind);
        programIndexes.set(kind, programs);
      }
      const outer = [false];
      const quoted = [false];
      const quotedOuter = [];
      const serializedSaved = [];
      let p = 0;
      let m = 0;
      return (offset) => {
        if (tooDeep >= 0 && offset >= tooDeep) return true;
        for (;;) {
          const nextProgram = p < programs.length ? programs[p][0] : Infinity;
          const nextMark = m < marks.length ? marks[m] : Infinity;
          if (Math.min(nextProgram, nextMark) >= offset) break;
          if (nextMark < nextProgram) {
            const what = marks[m + 1];
            if (what === 0) {
              outer[outer.length - 1] = false;
              quoted[quoted.length - 1] = false;
            } else if (what === 1) {
              outer.push(false);
              quoted.push(false);
            } else if (what === 2) {
              if (outer.length > 1) outer.pop();
              if (quoted.length > 1) quoted.pop();
            } else if (what === 3) {
              quoted[quoted.length - 1] = false;
              if (quotedOuter.length > 0) outer[outer.length - 1] = quotedOuter[quotedOuter.length - 1];
            } else if (what === 4) {
              quoted.push(quoted[quoted.length - 1]);
              quotedOuter.push(outer[outer.length - 1]);
            } else if (what === 5) {
              if (quoted.length > 1) quoted.pop();
              quotedOuter.pop();
            } else if (what === 6) {
              if (kind === 'password') serializedSaved.push([outer[outer.length - 1], quoted[quoted.length - 1]]);
            } else if (what === 7) {
              if (kind === 'password') {
                const saved = serializedSaved.pop();
                if (saved !== undefined) {
                  outer[outer.length - 1] = saved[0];
                  quoted[quoted.length - 1] = saved[1];
                }
              }
            }
            m += 2;
          } else {
            const state = programs[p][1] ? quoted : outer;
            state[state.length - 1] = true;
            p++;
          }
        }
        return outer[outer.length - 1] || quoted[quoted.length - 1];
      };
    },
  };
}

/** The text with the credential of every option of the table replaced, in every way the option can be written (see CREDENTIAL_OPTIONS). */
function maskOptions(text) {
  let result = text;
  let lexed;
  for (const rule of OPTION_RULES) {
    const pattern = rule.text;
    pattern.lastIndex = 0;
    let out = '';
    let last = 0;
    let seenAt;
    let lex;
    for (let found = pattern.exec(result); found !== null; found = pattern.exec(result)) {
      // the one lexer, for the text as it stands (made when a rule first needs it, again after a rule has changed the text)
      if (lexed?.text !== result) lexed = lexShell(result);
      lex = lexed;
      if (rule.program !== undefined) {
        seenAt ??= lex.programSeenAt(rule.program);
        if (!seenAt(found.index)) continue;
      }
      let start = found.index + found[0].length;
      let end;
      const quote = found.index > 0 ? result[found.index - 1] : '';
      if ((quote === "'" || quote === '"') && lex.opens(found.index - 1)) {
        // the option is quoted itself: its value is inside the same quotes ("--user=u:p w", "-pa b") or it is the next element ('-u' 'u:p', "-p", "x")
        const close = lex.closeAt(found.index - 1);
        if (close === start) {
          start = skipBlanks(result, start + 1, true);
          end = lex.wordEnd(start);
        } else {
          start = result[start] === '=' && rule.long ? start + 1 : skipBlanks(result, start, false);
          end = close === -1 ? result.length : close;
        }
      } else if (rule.long) {
        if (result[start] === '=') start = skipLineJoins(result, start + 1);
        else if (result[start] === ' ' || result[start] === '\t') start = skipJoins(result, start, false);
        else continue;
        end = lex.wordEnd(start);
      } else {
        start = skipJoins(result, start, false);
        end = lex.wordEnd(start);
      }
      if (end <= start) continue;
      out += result.slice(last, start) + maskCredential(rule.value, result.slice(start, end), (i) => {
        const at = lex.closeAt(start + i);
        return at === -1 ? -1 : at - start;
      });
      last = end;
      pattern.lastIndex = end;
    }
    if (last > 0) result = out + result.slice(last);
  }
  return result;
}

// Headers that carry a credential, in ONE table (a header name, and the schemes that stay before the credential): the value of the header
// is replaced to the end of the header, whatever it holds (quotes, white space, `;` and `,` of a cookie) and however it starts. The end of
// the header is the end of the line; when the header is the start of a quoted argument or string (-H "Cookie: a=b", 'X-Api-Key: k', a
// "Cookie": "a=b" of JSON text) it is the close of that quote as the lexer reads it (an escaped quote does not close it). maskSecrets
// knows the single word after Bearer, Basic and Token and a cookie up to a quote; the rest is this, and what this leaves is a fixed point
// of maskSecrets (a test checks it), so a second pass changes nothing.
const HEADER_NAME = String.raw`(?:proxy-)?authorization|(?:set-)?cookie|x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|private-token`;
const HEADERS = new RegExp(String.raw`(?<![A-Za-z0-9_-])(${HEADER_NAME})(["']?)[ \t]*:[ \t]*`, 'gi');
// the schemes of an Authorization header that stay before its credential, so that a second pass changes nothing; the name of any other scheme goes with its credential
const AUTH_SCHEME = /(?:bearer|basic|token)[ \t]+(?=\S)/iy;
const AUTH_NAME = /authorization$/i;

/** The end of the line that holds index `from`. */
function lineEnd(text, from) {
  let i = from;
  while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
  return i;
}

function maskHeaders(text) {
  HEADERS.lastIndex = 0;
  let lex;
  let out = '';
  let last = 0;
  // the end of the line of the offsets asked for so far (they only grow): a line is read once, however many headers stand in it
  let eol = -1;
  const lineEndAt = (from) => {
    if (eol < from) eol = lineEnd(text, from);
    return eol;
  };
  for (let found = HEADERS.exec(text); found !== null; found = HEADERS.exec(text)) {
    lex ??= lexShell(text);
    let start = found.index + found[0].length;
    const before = found.index > 0 ? text[found.index - 1] : '';
    let end;
    if (found[2] !== '') {
      // the name is a key of JSON text ("Cookie": "a=b"): a value in quotes runs to its closing quote, any other to the end of the line
      if ((text[start] === '"' || text[start] === "'") && lex.opens(start)) {
        const close = lex.closeAt(start);
        end = close === -1 ? text.length : close;
        start++;
      } else end = lineEndAt(start);
    } else if ((before === '"' || before === "'") && lex.opens(found.index - 1)) {
      const close = lex.closeAt(found.index - 1);
      end = Math.min(close === -1 ? text.length : close, lineEndAt(start));
    } else end = lineEndAt(start);
    if (end <= start) continue;
    let scheme = 0;
    if (AUTH_NAME.test(found[1])) {
      AUTH_SCHEME.lastIndex = start;
      scheme = AUTH_SCHEME.exec(text)?.[0].length ?? 0;
    }
    if (start + scheme >= end) continue;
    out += `${text.slice(last, start + scheme)}${MASKED_VALUE}`;
    last = end;
    HEADERS.lastIndex = end;
  }
  return last > 0 ? out + text.slice(last) : text;
}

// URL userinfo (RFC 3986 `userinfo@host`, after `//`): the name may be empty (`//:pw@host`), the password is everything after the first
// colon up to the LAST `@` of the authority (a `@` may stand in a password: `//u:p@ss@host`, which the URL parser reads as one password),
// and an authority ends at a `/` or white space. An empty password (`//u:@host`) stays. One function for the whole text and for the
// text of a cut: an authority that runs to the end of a cut text may go on past it, so an `@` in it proves nothing and the password is
// masked from its colon to the end.
const USERINFO = /(\/\/[^/\s:]*:)[^/\s]+@/g;
const USERINFO_CUT = /(\/\/[^/\s:]*:)[^/\s]*$/;

function maskUserinfo(text, cut) {
  return (cut ? text.replace(USERINFO_CUT, `$1${MASKED_VALUE}`) : text).replace(USERINFO, `$1${MASKED_VALUE}@`);
}

/**
 * The base name of a string: what follows its last / or \. The base name is at the end of the string, so it is looked for from the end, in
 * the last `limit` characters, and the cost does not grow with the length of the string. With no separator in them and more string before,
 * the base name starts further back than they reach: it is unknown (null), and a name test takes null as a match (fail closed).
 */
function baseNameOf(text, limit) {
  const tail = text.length > limit ? text.slice(-limit) : text;
  const cut = Math.max(tail.lastIndexOf('/'), tail.lastIndexOf('\\'));
  if (cut === -1 && tail.length < text.length) return null;
  return tail.slice(cut + 1);
}

/** The kinds of program (PROGRAMS) that a base name (see baseNameOf) can be the name of. */
function programsOf(base) {
  return base === null ? PROGRAM_KINDS : PROGRAM_KINDS.filter((kind) => PROGRAM_NAME[kind].test(base));
}

// What an array of arguments says about its elements, by the table: the elements whose whole value is the credential (`whole`), and
// the elements that hold it in part, as they are with it replaced (`partial`). The elements are the strings as the rules read them
// (the window of each one, see maskJevState) and what is no string; baseAt(i) is the base name of the whole element i (see baseNameOf),
// which a window does not hold. The name of a pair is not looked at here (see treatment).
function secretArguments(array, baseAt) {
  // each base name is read once (baseAt pays for it, see maskJevState)
  const bases = new Map();
  const baseOf = (i) => {
    if (!bases.has(i)) bases.set(i, baseAt(i));
    return bases.get(i);
  };
  // The login subcommand: the element before it is a login tool (`docker login`, `/usr/bin/docker login`), or it is `registry` after helm
  // (`helm registry login`). The reader (createLoginReader) reads the options between them too; both are kept.
  const loginAt = (i) => {
    if (!(typeof array[i] === 'string' && /^login$/i.test(array[i]))) return false;
    if (i >= 1 && typeof array[i - 1] === 'string') {
      const base = baseOf(i - 1);
      if (base === null || LOGIN_TOOL_NAME.test(base)) return true;
    }
    if (i >= 2 && typeof array[i - 1] === 'string' && /^registry$/i.test(array[i - 1]) && typeof array[i - 2] === 'string') {
      const base = baseOf(i - 2);
      return base === null || HELM_NAME.test(base);
    }
    return false;
  };
  const login = createLoginReader();
  const loginStart = (i) => {
    const base = baseOf(i);
    const direct = base === null || LOGIN_TOOL_NAME.test(base);
    const helm = base === null || HELM_NAME.test(base);
    return direct || helm ? { direct, helm } : null;
  };
  const whole = new Set();
  const partial = new Map();
  const first = new Map();
  const replace = (i, text) => {
    if (text !== (partial.get(i) ?? array[i])) partial.set(i, text);
  };
  // The kinds of program that an option of the array needs. Only an element that can be such an option asks which program there is, and
  // the ends of the elements are read (and paid for, see maskJevState) only until each of these kinds is found: an array with no such
  // option reads none, and the first program of the one kind it needs ends the reading, as it did when -p was the only one.
  const needed = new Set();
  for (const element of array) {
    if (typeof element !== 'string') continue;
    for (const rule of OPTION_RULES) {
      if (rule.program !== undefined && !needed.has(rule.program) && (rule.alone.test(element) || rule.joined.test(element))) needed.add(rule.program);
    }
  }
  for (let i = 0; i < array.length; i++) {
    const element = array[i];
    if (typeof element !== 'string') {
      login.reset();
      continue;
    }
    if (first.size < needed.size) {
      for (const kind of programsOf(baseOf(i))) if (needed.has(kind) && !first.has(kind)) first.set(kind, i);
    }
    if (needed.has('password') && !first.has('password')) {
      const read = login.feed(element, i, loginStart(i)).length > 0;
      if (read || loginAt(i)) first.set('password', i);
    }
    for (const rule of OPTION_RULES) {
      if (rule.program !== undefined && !(first.get(rule.program) < i)) continue;
      if (rule.alone.test(element)) {
        if (i + 1 >= array.length) continue;
        if (rule.value === 'all') whole.add(i + 1);
        else if (typeof array[i + 1] === 'string') replace(i + 1, maskCredential('user', partial.get(i + 1) ?? array[i + 1]));
      } else {
        const joined = rule.joined.exec(element);
        if (joined) replace(i, joined[1] + maskCredential(rule.value, joined[2]));
      }
    }
  }
  return { whole, partial };
}

function omitSecretLines(text) {
  if (!SECRET_PATH.test(text)) return text;
  return text.split('\n').map((line) => (SECRET_PATH.test(line) ? SECRET_LINE : line)).join('\n');
}

// The characters of a token as the rules of maskSecrets see it: the union of what their token classes take inside a
// secret (a test checks it by the behavior of maskSecrets for every printable ASCII character): tokens, API keys,
// JWTs, base64, bearer values (which also take ~). Not the class of the URL rule, which takes much more.
export const TOKEN_CHAR = /[A-Za-z0-9+/=_.~-]/;
/** How far past the cut a run of token characters is followed to its end; a longer run is replaced by *** instead. */
export const RUN_EXTENSION = 4096;

/**
 * The text cut to the part that can reach the first maxChars after masking (maxChars + WINDOW_MARGIN: the
 * mask shortens the text, so more than maxChars of the original can end up in what is sent), with its tail made
 * safe. The rule the mask keeps: every character that is sent was judged by every rule with the whole context
 * that the rule needs. The context of a rule is the rest of the same string without white space (a URL with
 * its "@", a JWT, a long token with the letter and the digit that may come later, "AKIA..." with its end), the
 * same line (a secret path), the text up to a closing mark (a private key block, masked to the end of the text),
 * or what stands before the value (KEY=, authorization:, --password, -u, mysql -p, cookie), which a cut value
 * does not take away. The cut removes context only at its tail, so only the tail has to be made safe, and the
 * tail is read only so far (LINE_EXTENSION, RUN_EXTENSION): the cost of the mask is the window and no more, however
 * long the text is:
 * - the last line, when it is cut: the secret path is looked for in the part of the line that is sent and in the
 *   next LINE_EXTENSION characters of it, and a hit omits the part that is sent (a secret path that starts further
 *   on is nowhere near what is sent);
 * - otherwise the last run of token characters, when the cut is inside one (the next character is one too):
 *   the cut moves to the end of the run, so that every rule sees the whole token (its end, a digit beyond the
 *   old cut); a run longer than RUN_EXTENSION past the cut becomes "***" (fail closed);
 * - maskString then masks a "//user:value" that runs to the end of a cut text (the URL rule needs the "@",
 *   and its value class covers more than token characters, such as ! and #).
 * The tail is looked at on the original text, not after the key block rule has joined lines. runChar tells the
 * characters of a run: with the prose mask on, those of a value in prose, which are more than the token characters.
 */
function cutAndCloseTail(text, end, runChar = TOKEN_CHAR) {
  const cut = text.slice(0, end);
  if (text[end] !== '\n') {
    const lineStart = cut.lastIndexOf('\n') + 1;
    const ahead = text.slice(end, end + LINE_EXTENSION);
    const newline = ahead.indexOf('\n');
    const line = cut.slice(lineStart) + (newline === -1 ? ahead : ahead.slice(0, newline));
    if (SECRET_PATH.test(line)) return cut.slice(0, lineStart) + SECRET_LINE;
  }
  if (runChar.test(cut[end - 1]) && runChar.test(text[end])) {
    // the cut is inside a run of token characters: let every rule see the whole run when it is short enough
    let stop = end;
    while (stop < text.length && stop - end < RUN_EXTENSION && runChar.test(text[stop])) stop++;
    if (stop === text.length || !runChar.test(text[stop])) return text.slice(0, stop);
    let start = end;
    while (start > 0 && runChar.test(cut[start - 1])) start--;
    return cut.slice(0, start) + '***';
  }
  return cut;
}

// Secrets in prose: the built-in secret words, those after which digits alone are a value, and the words that link a
// secret word to its value ("the token is ...", "set the password to ...").
const PROSE_WORDS = ['password', 'passwd', 'passphrase', 'passcode', 'pin', 'token', 'secret', 'client[_ -]?secret', 'api[_ -]?key'];
const PROSE_DIGIT_WORDS = ['password', 'passwd', 'passcode', 'pin'];
const PROSE_LINKS = ['is', 'was', 'to'];
const WORD_START = String.raw`(?<![\p{L}\p{N}_])`;
const WORD_END = String.raw`(?![\p{L}\p{N}_])`;
const PROSE_VALUE_CHAR = String.raw`[^\s"'\x60,;()<>\[\]{}]`;
const PROSE_VALUE_REST = new RegExp(`${PROSE_VALUE_CHAR}*`, 'y');
const PROSE_RUN_CHAR = new RegExp(PROSE_VALUE_CHAR); // a run that a cut must not split while the prose mask is on

// The entries of a comma separated list as expression sources, the longest first; spaces inside an entry stand for
// one to twenty spaces or tabs.
const configuredWords = (value) => String(value ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .sort((a, b) => b.length - a.length)
  .map((entry) => entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[ \\t]{1,20}'));

/**
 * The opt-in mask of secrets in prose, or undefined unless OMC_JEV_MASK_PROSE=1: a secret word with its value but
 * without the `name: value` shape that the other rules need ("password Abc12345", "the token is x7Kp2Qa9",
 * "phone PIN 482913"). The value is one token of at least four characters with a digit and a letter (a word
 * without a digit is prose: "token limit"); digits alone count after a password or PIN word, or where the value
 * stands on a line or in a tab field of its own. Up to three words may stand between the secret word and the value
 * only when a link word or sign comes right before the value ("the password for the panel is ..."), or after PIN
 * when the value is digits. OMC_JEV_MASK_PROSE_WORDS and OMC_JEV_MASK_PROSE_LINKS (comma separated) add secret
 * words and link words, for text in other languages; an added secret word counts as a password word. Every
 * repetition before the value is bounded and a value is read to its end once, so the time grows linearly.
 */
export function secretProseMask(env) {
  if (String(env.OMC_JEV_MASK_PROSE ?? '').trim() !== '1') return undefined;
  const added = configuredWords(env.OMC_JEV_MASK_PROSE_WORDS);
  const link = `[:=]|${WORD_START}(?:${[...PROSE_LINKS, ...configuredWords(env.OMC_JEV_MASK_PROSE_LINKS)].join('|')})${WORD_END}`;
  const digitWord = new RegExp(`^(?:${[...PROSE_DIGIT_WORDS, ...added].join('|')})$`, 'iu');
  const linkAtEnd = new RegExp(String.raw`(?:${link})$`, 'iu');
  // A secret word; what stands up to its value, and the start of the value, are only looked at, so that a word
  // inside them is read as a secret word too ("secret password ...").
  const secretWord = new RegExp(
    `${WORD_START}(${[...added, ...PROSE_WORDS].join('|')})${WORD_END}` +
      String.raw`(?=((?:[ \t\r\n]{1,20}\p{L}{1,15}){0,3}?[ \t\r\n]{0,20}(?:(?:${link})[ \t\r\n]{0,20})?(?:\\{0,8}["'])?)` +
      String.raw`(?=${PROSE_VALUE_CHAR}{0,200}\d)(${PROSE_VALUE_CHAR}{4,200}))`,
    'giu',
  );
  return (text) => {
    let out = '';
    let done = 0;
    for (const match of text.matchAll(secretWord)) {
      const [, word, between, head] = match;
      const start = match.index + word.length + between.length;
      if (start < done) continue; // the value is masked already
      PROSE_VALUE_REST.lastIndex = start + head.length;
      const value = head + PROSE_VALUE_REST.exec(text)[0];
      // A value at the end of a sentence carries its full stop, one in a quoted string a backslash before or after
      // it: the core is tested and masked. Loops: a long run of dots inside a value must not cost quadratic time.
      let from = 0;
      let to = value.length;
      while (to > 0 && '.!?\u2026\\'.includes(value[to - 1])) to--;
      while (from < to && value[from] === '\\') from++;
      const core = value.slice(from, to);
      if (core.length < 4) continue;
      const digits = /^\d+$/.test(core);
      if (digits ? !(digitWord.test(word) || /[\t\r\n]/.test(between)) : !/\p{L}/u.test(core)) continue;
      const read = between.replace(/[\s"'\\]+$/, '').trim();
      const words = read.replace(linkAtEnd, '').trim();
      if (words && words === read && !(digits && /^pin$/i.test(word))) continue;
      out += `${text.slice(done, start + from)}***`;
      done = start + to;
    }
    return out + text.slice(done);
  };
}

// The user's private paths hidden. A line that names both a listed path and a built-in secret path is omitted here:
// the listed path may be a part of the secret one, and the omission rule after the cut does not read a long line to
// its end. Private key blocks are masked first, as the header of a block may be on such a line. A path holds no line
// break: the lines are told apart only for a text that holds both kinds of path.
const hideOwnPaths = (text, hide) => {
  const hidden = hide(text);
  if (hidden === text || !SECRET_PATH.test(text)) return hidden;
  return maskPrivateKeys(text).split('\n').map((line) => {
    const out = hide(line);
    return out !== line && SECRET_PATH.test(line) ? SECRET_LINE : out;
  }).join('\n');
};

/**
 * The text with secret-path lines omitted and secrets masked. Cut to maxChars + WINDOW_MARGIN first when
 * maxChars is given: the caller sends only the first maxChars characters (see cutAndCloseTail). With hidePaths,
 * the private paths are hidden before the cut, which then cannot leave a part of one, and before the secret mask,
 * which cannot change a path before it is read; the whole string is read for them. With prose, it runs last, and
 * the cut does not split a run of value characters: an earlier rule that shortens the text can bring the edge of the
 * window into what is sent.
 */
function maskString(text, maxChars, { hidePaths, prose }) {
  const source = hidePaths ? hideOwnPaths(text, hidePaths) : text;
  const cutText = maxChars !== undefined && source.length > maxChars + WINDOW_MARGIN;
  const cut = cutText ? cutAndCloseTail(source, maxChars + WINDOW_MARGIN, prose ? PROSE_RUN_CHAR : TOKEN_CHAR) : source;
  const omitted = omitSecretLines(maskPrivateKeys(cut));
  const masked = maskSecrets(maskUserinfo(maskHeaders(maskOptions(omitted)), cutText), { keepGitHashes: true });
  return prose ? prose(masked) : masked;
}

/**
 * Whether what is sent of a masked string says nothing: every non-empty line of its first maxChars characters
 * (all of it without maxChars) is SECRET_LINE. A marker that the edge of the window cut short counts as one.
 */
function fieldOmitted(masked, maxChars) {
  const windowCut = maxChars !== undefined && masked.length > maxChars;
  const lines = (windowCut ? masked.slice(0, maxChars) : masked).split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every((line, i) => line === SECRET_LINE || (windowCut && i === lines.length - 1 && SECRET_LINE.startsWith(line)));
}

/**
 * A new value for a Jev point's state, as JSON would carry it (toJSON honored, functions, symbols and
 * undefined left out of objects, null in arrays). The input is not changed.
 * Throws JevStateMaskError when the state cannot be masked completely, and JevStateFieldOmittedError when a
 * non-empty string was omitted whole. With maxChars, a string is cut to maxChars + WINDOW_MARGIN before it is
 * masked, and no rule reads more of a string than that window (plus LINE_EXTENSION of its tail): the cost of the mask
 * then does not grow with the size of the state (it has a bound: MAX_STATE_NODES nodes, MAX_STATE_CHARS characters). A
 * name longer than the window (a key, the name of a pair, the first of two elements) is not read: it names a secret.
 * hidePaths (privatePathMask of jev-private-paths.mjs) and prose (secretProseMask) are applied to every string and
 * key that is kept; either one that throws makes the state unreadable, so it is not sent. hidePaths reads each of
 * those strings whole, beyond the window, so with it the time grows with the size of the state.
 */
export function maskJevState(state, { maxChars, hidePaths, prose } = {}) {
  let nodes = 0;
  const ancestors = new Set();
  // With a window, a string is read up to cap characters (and its tail up to LINE_EXTENSION more) and the reads of the whole
  // state are paid for from one budget: the work of the mask has a bound that does not depend on the size of the input.
  const cap = maxChars === undefined ? Infinity : maxChars + WINDOW_MARGIN;
  const budget = maxChars === undefined ? Infinity : Math.max(MAX_STATE_CHARS, 16 * (cap + LINE_EXTENSION));
  let charsLeft = budget;
  const pay = (length) => {
    charsLeft -= length;
    if (charsLeft < 0) throw new JevStateMaskError(`state has more than ${budget} characters to read`);
  };
  const charge = (text) => pay(Math.min(text.length, cap + LINE_EXTENSION));
  // the part of a string that a classification reads: all of it, or its window
  const head = (text) => {
    charge(text);
    return text.length > cap ? text.slice(0, cap) : text;
  };
  // A name as the classification reads it. A name longer than the window is not read at all (null, which names a secret): the
  // words of a name can be anywhere in it, and reading all of it would cost as much as the name is long.
  const nameOf = (name) => {
    charge(name);
    return name.length > cap ? null : normalizeKey(name);
  };
  const pairNameKind = (name) => (typeof name === 'string' ? secretKindOf(nameOf(name)) : false);
  // The base name of a string (see baseNameOf): it is at the end of the string, which the window does not hold, so it is read from the
  // end, up to PATH_TAIL characters; what the window already paid for is not paid again.
  const pathTail = maxChars === undefined ? Infinity : PATH_TAIL;
  const baseAt = (text) => {
    if (text.length > cap) pay(Math.min(text.length, pathTail));
    return baseNameOf(text, pathTail);
  };
  const tooMany = () => new JevStateMaskError(`state has more than ${MAX_STATE_NODES} nodes`);

  // secretKey: false, 'secret' or 'counter'; sessionId: the value of the key `session_id` of the state itself
  const walk = (input, key, depth, secretKey, sessionId) => {
    let value = input;
    if (value !== null && typeof value === 'object' && typeof value.toJSON === 'function') value = value.toJSON(key);
    if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) return undefined;
    if (++nodes > MAX_STATE_NODES) throw tooMany();
    if (depth > MAX_STATE_DEPTH) throw new JevStateMaskError(`state is deeper than ${MAX_STATE_DEPTH} levels`);
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') throw new JevStateMaskError('state has a BigInt');
    if (typeof value === 'number') {
      // A counter (total_tokens, token_count) stays a number even under a key that also names a secret word.
      if (secretKey === 'secret') return MASKED_VALUE;
      return Number.isFinite(value) ? value : null;
    }
    if (secretKey) return MASKED_VALUE;
    if (typeof value === 'string') {
      // A session id is no secret and a UUID looks like one to maskSecrets.
      if (sessionId && UUID.test(value)) return value;
      charge(value);
      const masked = maskString(value, maxChars, { hidePaths, prose });
      if (fieldOmitted(masked, maxChars)) throw new JevStateFieldOmittedError('a string of the state is a secret path');
      return masked;
    }
    if (ancestors.has(value)) throw new JevStateMaskError('state has a cycle');
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        // more elements than nodes are allowed: no rule reads them before the node limit would have refused the state
        if (value.length > MAX_STATE_NODES) throw tooMany();
        const heads = value.map((item) => (typeof item === 'string' ? head(item) : item));
        const { whole: wholeIndexes, partial } = secretArguments(heads, (i) => baseAt(value[i]));
        // the first of two elements is the name of the second
        const label = value.length === 2 ? pairNameKind(value[0]) : false;
        return value.map((item, i) => {
          const how = treatment(i === 1 ? label : false, wholeIndexes.has(i) ? 'secret' : partial.has(i) ? 'partial' : false);
          const whole = how === 'secret' || how === 'counter';
          return walk(how && !whole ? partial.get(i) : item, String(i), depth + 1, whole ? how : false, false) ?? null;
        });
      }
      const out = {};
      const keys = Object.keys(value);
      if (keys.length > MAX_STATE_NODES) throw tooMany();
      const normalizedKeys = keys.map(nameOf);
      // the names of a pair, whatever their order: the stricter label of all of them
      let pairKind = false;
      keys.forEach((k, i) => {
        if (PAIR_NAME.has(normalizedKeys[i])) pairKind = stricter(pairKind, pairNameKind(value[k]));
      });
      // names that collide after masking get the next free " #n" of their base, kept in one place so many collisions stay linear
      const nextSuffix = new Map();
      for (const [i, k] of keys.entries()) {
        const normalized = normalizedKeys[i];
        const secret = treatment(stricter(secretKindOf(normalized), PAIR_VALUE.has(normalized) ? pairKind : false), false);
        const masked = walk(value[k], k, depth + 1, secret, depth === 0 && normalized === 'session_id');
        if (masked === undefined) continue;
        charge(k);
        // the secret path of a key is looked for as far as a cut key is read
        const base = SECRET_PATH.test(k.length > cap + LINE_EXTENSION ? k.slice(0, cap + LINE_EXTENSION) : k) ? KEY_OMITTED : maskString(k, maxChars, { hidePaths, prose });
        let name = base;
        if (Object.hasOwn(out, name)) {
          let n = nextSuffix.get(base) ?? 2;
          while (Object.hasOwn(out, `${base} #${n}`)) n++;
          name = `${base} #${n}`;
          nextSuffix.set(base, n + 1);
        }
        Object.defineProperty(out, name, { value: masked, enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  };

  try {
    return walk(state, '', 0, false, false);
  } catch (error) {
    // A throwing toJSON or getter is a state that cannot be read completely: the same failure.
    if (error instanceof JevStateMaskError) throw error;
    throw new JevStateMaskError(`state cannot be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
