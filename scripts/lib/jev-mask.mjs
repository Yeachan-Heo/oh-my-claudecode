/**
 * Secret masking for text the Jev points send or keep: private keys, URL credentials,
 * Authorization and Cookie headers, bearer tokens, password flags, common token prefixes,
 * `*KEY=`-style assignments and long mixed letter-digit strings.
 *
 * Field names are matched by the name list in the `name: value` / `name=value` rule; the list is open: a name in
 * another language is one more entry of LOCAL_NAMES, from which every rule that reads a name is built (hasło, klucz, sekret,
 * passwort, kennwort and contraseña as examples).
 *
 * Each rule reads the text once: where a match fails, the rule consumes the run, segment or gap it scanned, so the
 * next attempt does not read it again (src/__tests__/jev-mask.test.mjs times the shapes that once took seconds).
 * In a reading no rule reads the output of another: they all read the same text and report the parts they would mask, and the
 * parts are joined, so a rule that rewrites the start of a key (a token prefix) or a marker cannot take away what a field rule
 * or a contextual rule reads. The long-string rule then reads the result (so a token whose kind stays visible, `sk-***`, is not
 * masked again), and the whole is read once more when it changed anything, which only adds masking. A quoted key is read whole,
 * up to its closing quote, and decoded, before it is classified.
 * scripts/lib/shell-checks.mjs keeps a copy of these rules.
 *
 * No imports and no Node APIs.
 */
export function maskSecrets(text, { keepGitHashes = false, extraParts = null } = {}) {
  // The private key blocks run first (a pair value holding a key block is masked as a block), then the split rule reads what they
  // leave. Every other rule then reads that same text and only reports what it would mask, so none can erase the field name, the
  // separator, the quote or the marker that another one needs, whatever their order (src/__tests__/jev-mask.test.mjs pins it with
  // keys that start with each kind of token). What each rule masks is joined with the rest, and a part masked twice is masked once.
  // Then the long-string rule reads the result, and the whole is read once more, which only adds masking.
  const rules = [
    // [pattern, what of a match stays (a length, or a function of the match; by default its first group), what replaces the rest].
    // URL credentials (a function rule: urlPasswordParts reads the password in one scan), headers, flags and the word rules that need a marker:
    [urlPasswordParts],
    [/((?:authorization|proxy-authorization)(?:["'][ \t]*:[ \t]*["']?|\s*:\s*(?:["']\s*(?=(?:bearer|basic|token)\s+))?)(?:(?:bearer|basic|token)\s*)?)[^\s"']+/gi],
    // Any other scheme (Bot, Digest, ...) goes with its credential: the scheme word is not kept. A credential that starts with `name=`
    // (Digest: `username="u", response="..."`) is masked to the end of the line, quotes included; any other is one raw value after the scheme.
    [/((?:authorization|proxy-authorization)(?:["'][ \t]*:[ \t]*["']?|\s*:\s*(?:["']\s*(?=[A-Za-z][A-Za-z0-9._-]*[ \t]+))?))(?!(?:bearer|basic|token)[ \t])(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+[A-Za-z][A-Za-z0-9_-]*=[^\r\n]*|[A-Za-z][A-Za-z0-9._-]*[ \t]+[^\s"']+)/gi],
    [/((?:set-)?cookie(?:["'][ \t]*:[ \t]*["']?|\s*:\s*))[^\r\n"']+/gi],
    [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi],
    [/((?:^|\s)(?:-u|--user)(?:\s+|=)["']?[^\s:"']+:)[^\s"']+/g],
    [/((?:^|\s)--(?:password|passwd|pass|token|secret|api-key|apikey|access-token|auth-token|client-secret)(?:\s+|=)["']?)[^\s"']+/gi],
    // At each step ` -p` and a value is tried before the segment end (\n | ; &); a word without a value keeps its segment
    // unchanged, as a later mysql word of the same segment cannot find a value the earlier one missed.
    [/(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n|;&]*?)(?:(\s-p)[^\s"']+|(?=[\n|;&]|$))/g, (m) => m[1].length + (m[2]?.length ?? Infinity)],
    [/(\bsshpass\s+-p\s*["']?)[^\s"']+/g],
    // Token prefixes:
    // A prefix behind an underscore (`env_<key>`) is read too: a word boundary sees no start there, so the prefixes read what no letter or digit precedes.
    [/(?<![A-Za-z0-9])(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{12,}/g],
    [/(?<![A-Za-z0-9])(gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{10,}/g],
    [/(?<![A-Za-z0-9])((?:sk|rk|pk)_(?:live|test)_|hf_|npm_)[A-Za-z0-9]{16,}/g],
    // `gsk_` also starts the functions of GTK's GSK library and `xai-` ordinary package names: a key has 20 letters and digits.
    [/(?<![A-Za-z0-9])(gsk_|xai-)[A-Za-z0-9]{20}[A-Za-z0-9_-]*/g],
    // A Google API key is `AIza` and 35 characters; a key of letters only is not a long mixed string.
    [/(?<![A-Za-z0-9])(AIza)[0-9A-Za-z_-]{35}/g],
    [/(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, 4], // AWS key ids: AKIA, temporary ASIA, and the ABIA and ACCA kinds
    // A JWT, or else the rest of the run kept unchanged; the run class has no dot, so a match with a dot is the JWT.
    [/\beyJ(?:[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]*)/g, (m) => m[0].includes('.') ? 3 : Infinity],
    // A whole word containing a keyword: the lookahead finds the keyword once, then the word is read to its end.
    [KEYWORD_ASSIGNMENT, undefined, (m) => m[2] || m[3] ? '*** ***' : '***'],
    [NAMED_VALUE],
  ];
  const lastRules = [
    // The long mixed letter-digit strings, read on what the rules above made: `sk-***` is not one.
    [/(^|[^A-Za-z0-9+_-])(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])([A-Za-z0-9+_-]{32,}={0,2})/g, (m) =>
      keepGitHashes && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(m[2]) ? Infinity : m[1].length],
  ];
  const source = String(text ?? '');
  if (extraParts && extraParts.length > 0) return maskSecretsUnion(source, extraParts, rules, lastRules);
  return maskRules(maskSplitValues(maskPrivateKeys(source)), rules, lastRules);
}

/**
 * Private key blocks only: a PEM, PGP (`PRIVATE KEY BLOCK`) or SSH2 (`---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----`) one, with
 with 4 or 5 hyphens, the type being any capitals, digits, spaces and single hyphens (a hyphen never comes twice, so the type cannot
  * run into the closing hyphens; the type has no length limit: its spaces and capitals are one loop of a class and each hyphen is one step of the outer loop, so the scan stays linear and within the regex stack),
 * to their END line or the end of the text, keeping both header lines so a second pass
 * changes nothing: the first step of maskSecrets, also for a caller that drops lines before masking.
 */
export function maskPrivateKeys(text) {
  return String(text ?? '').replace(/(-{4,5} ?BEGIN [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5})[\s\S]*?(-{4,5} ?END [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5}|$)/g, '$1***$2');
}

// Field names in other languages. This list is the one source of every rule that reads a name: the word that is a key of its own
// (NEXT_KEY), the `name: value` rule and the classifier of a pair name are all built from it, so a name added here is known to each of
// them. A letter with a diacritic is read as itself (the precomposed letter), as its base letter alone (`haslo`, `contrasena`) and as its
// base letter followed by combining marks (`n` and U+0303, the decomposed form of `ñ`); a rule that reads JSON `\uXXXX` escapes reads
// them in a name too.
const LOCAL_NAMES = ['hasło', 'klucz', 'sekret', 'passwort', 'kennwort', 'contraseña'];
const BASE_LETTERS = { 'ł': 'l', 'ñ': 'n' };
const ENGLISH_KEYWORDS = String.raw`KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?`;
const localNames = (escapes) => {
  const marks = escapes ? String.raw`(?:[\u0300-\u036f]|\\+u03[0-6][0-9a-fA-F])*` : String.raw`[\u0300-\u036f]*`;
  const code = (letter) => letter.codePointAt(0).toString(16).padStart(4, '0');
  const letter = (ch) => {
    const base = BASE_LETTERS[ch];
    if (!base) return ch;
    const escaped = escapes ? String.raw`|\\+u(?:${code(ch)}|${code(ch.toUpperCase())})` : '';
    return `(?:${ch}${escaped}|${base}${marks})`;
  };
  return LOCAL_NAMES.map((name) => [...name.normalize('NFC')].map(letter).join('')).join('|');
};

// The `*KEY=` rule. A word that holds a secret keyword, a separator and a value; the word after a value that ends in `=` or `:` is
// taken too (`secret: x-api-key: YWJjZA=`) unless it is a key of its own: a word that holds a keyword and either ends in a separator
// (and backslashes) or has a separator after it (spaces, quotes). Whether the next word is a key is decided in one pass over that
// word: the first keyword is found by a scan that stops there (a keyword is a whole `\uXXXX` escape or a name, so a run of backslashes
// is not rescanned from each of its characters), then the word is read to its end once, and that end is tested. The test does not
// depend on where the keyword is, so a word that holds many keywords is not read again from each of them.
const WORD = String.raw`[^\s"'&;|)]`;
// After an opening quote the word is read to the closing quote or a space: a separator, a parenthesis, a comma or a brace inside the
// quotes is content, so a value that holds them is masked whole, also where the text ends before the quote. The lookbehind reads only
// the quote (never a run of spaces before the position), which keeps the rules linear.
const AFTER_QUOTE = String.raw`(?<=["'])`;
const QUOTED_WORD = String.raw`[^\s"']+`;
const VALUE_WORD = String.raw`(?:${AFTER_QUOTE}${QUOTED_WORD}|${WORD}+)`;
const KEYWORD = String.raw`${ENGLISH_KEYWORDS}|${localNames(false)}|\\u[0-9a-fA-F]{4}`;
const NEXT_KEY = String.raw`(?:(?!${KEYWORD})${WORD})*(?:${KEYWORD})${WORD}*(?!${WORD})(?:(?<=[:=]\\*)|(?:\\*["']|\s)+[:=])`;
const KEYWORD_ASSIGNMENT = new RegExp(String.raw`(\b(?=[A-Za-z0-9_]*(?:${ENGLISH_KEYWORDS}))[A-Za-z0-9_]+\b["'\]]*\s*[=:]\s*(?:\\*["'])?)(?:${AFTER_QUOTE}(?:(bearer|basic)[ \t]+)?${QUOTED_WORD}|(?:(bearer|basic)[ \t]+)?${WORD}+)(?:(?:(?<=[:=])|[ \t]+[:=])[ \t]*(?:\\*["'])?(?!${NEXT_KEY})${VALUE_WORD})?`, 'gi');

// Whitespace between the parts of a field (the name, its separator, the value): a space or a line break, also as JSON writes it into
// a string (`\n`, `\t`, `\r`, `\f` or `\uXXXX` of a whitespace character), with any number of backslashes (the run doubles each time the
// text goes through a string).
const WS_CODES = String.raw`000[9a-dA-D]|0020|00[aA]0|1680|200[0-9aA]|202[89fF]|205[fF]|3000|[fF][eE][fF][fF]`;
const WS = String.raw`(?:\s|\\+(?:[ntrf]|u(?:${WS_CODES})))`;

// The `name: value` / `name=value` rule: it masks the first word of a value (the other rules read the same text, so the marker of a
// contextual rule in that word is still read by it), and it adds the names of other languages and whitespace written as JSON writes
// it into a string.
// A value is read to the first whitespace, quote or separator. When that first word is itself a field key (`"password": "x"` inside the
// value of `hasło:`, or `x-api-key: x`), the word after its separator is the secret and is masked too, as the `KEY=` rule does, unless
// that word is a key of its own (it ends in a separator or has one after it), which is left to the rule that reads it.
const VALUE = String.raw`(?:[^\s"'&;|,}\\]|\\+(?![\\"']))+`;
// After an opening quote the word is read as in the `KEY=` rule: the closing quote or a space ends it, and a comma, a closing brace or a
// shell separator inside the quotes is content.
const QUOTED_VALUE = String.raw`(?:[^\s"'\\]|\\+(?![\\"']))+`;
const FIELD_VALUE = String.raw`(?:${AFTER_QUOTE}${QUOTED_VALUE}|${VALUE})`;
const NEXT_FIELD = String.raw`(?:(?:\\*["'])?${WS}*[:=]|(?<=[^=][:=]))${WS}*(?:\\*["'])?(?!(?=(?<word>${VALUE}))\k<word>(?:(?<=[:=])|(?:\\*["']|${WS})*[:=]))${VALUE}`;
const NAMED_VALUE = new RegExp(String.raw`((?:api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|token|secret|${localNames(true)})(?:\\*["'])?${WS}*[:=]${WS}*(?:\\*["'])?(?:(?:bearer|basic)[ \t]+)?)${FIELD_VALUE}(?:${NEXT_FIELD})?`, 'gi');

// A value on the line after its name: a name line that holds a secret keyword and its separator, with no value after the separator on the
// line (a closing quote alone is no value: `TOKEN:`, `X-Api-Key=`, `echo "API_TOKEN:"`), takes as its value the first run of the next line that holds a letter or a digit
// (after blank lines), the last such run of that line (`echo <value>`), and any run of at least four characters with a letter and a digit.
// A line that is no value is skipped: a markdown heading, a `---` delimiter, or a `Name: value` field of its own (a header or a key).
// A PEM private key header is no value either, but the rest of its line is one: the header is kept (after an optional quote or escaped
// quote, as the key rule leaves it, `-----BEGIN PRIVATE KEY-----***-----END PRIVATE KEY-----`, or with its first word masked by a value
// rule, `"*** PRIVATE KEY-----`), and the words after it on that line are masked, so a secret placed after a key's END is read.
// A serialized line break (`\n` in a JSON text) is a line break too. Where a value starts on the name line, the KEY= and name:
// value rules read it (their whitespace crosses the line break), so this rule reads only the rest. Linear: every line is read once.
const SPLIT_BREAK = /(\r\n?|[\n\u0085\u2028\u2029]|(?<!\\)\\+(?:(?:r\\+)?[nr]|u(?:00(?:0[a-dA-D]|85)|202[89])))/;
const SPLIT_KEYWORD = String.raw`(?=[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?))[A-Za-z0-9_]+`;
const SPLIT_NAME = new RegExp(String.raw`(?:^|[^\p{L}\p{N}_])(?=${SPLIT_KEYWORD}\b["'\]]*[^\S\n]*[:=])${SPLIT_KEYWORD}\b["'\]]*[^\S\n]*[:=](?![^\S\n]*(?:(?!\\+$)[^\s"'&;|)]|\\*["'][^\S\n]*\S))`, 'iu');
const SPLIT_NOT_VALUE = /^[^\S\n]*(?:#{1,6}(?:\s|$)|-{3,}|[A-Za-z][A-Za-z0-9_.-]*:(?:\s|$))/;
// The PEM private key header of a value line: an indent, an optional quote or escaped quote, then `-----BEGIN ` (or the `*** ` of a value
// rule that masked its first word), the type, `PRIVATE KEY`, and the END part the key rule leaves on the same line. The prefix is
// mandatory, so a run of spaces before it is read once, not once per start.
const SPLIT_KEY_HEAD = /^[^\S\n]*(?:\\*["'`])?(?:-{4,5} ?BEGIN |\*\*\* )[A-Z0-9 -]*PRIVATE KEY(?: BLOCK)? ?-{4,5}(?:\*\*\*(?:-{4,5} ?END [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)? ?-{4,5})?)?/;
const SPLIT_VALUE_RUN = /[^\s"'&;|()]+/g;
const SPLIT_VALUE_WORD = /[\p{L}\p{N}]/u;
function splitValueLineMasked(line) {
  const runs = [...line.matchAll(SPLIT_VALUE_RUN)];
  const words = runs.filter((run) => SPLIT_VALUE_WORD.test(run[0]));
  if (!words.length) return line;
  const kept = new Set([words[0], words[words.length - 1]]);
  let out = '';
  let at = 0;
  for (const run of runs) {
    if (!kept.has(run) && !(run[0].length >= 4 && /[0-9]/.test(run[0]) && /[A-Za-z]/.test(run[0]))) continue;
    out += `${line.slice(at, run.index)}***`;
    at = run.index + run[0].length;
  }
  return out + line.slice(at);
}
// `name` is the test of a name line: SPLIT_NAME (any keyword) unless the caller passes its own (the task list passes a whole segment).
function maskSplitValues(text, name = SPLIT_NAME) {
  if (!/[=:]/.test(String(text ?? ''))) return text;
  const lines = String(text).split(SPLIT_BREAK); // a line, its break, the next line, ...
  let changed = false;
  for (let i = 0; i + 2 < lines.length; i += 2) {
    if (!name.test(lines[i])) continue;
    let at = i + 2;
    while (at < lines.length && /^[ \t]*$/.test(lines[at])) at += 2; // blank lines between the name and the value
    if (at >= lines.length) continue;
    const keyHead = SPLIT_KEY_HEAD.exec(lines[at])?.[0] ?? '';
    if (!keyHead && SPLIT_NOT_VALUE.test(lines[at])) continue;
    const masked = keyHead + splitValueLineMasked(lines[at].slice(keyHead.length));
    if (masked !== lines[at]) { lines[at] = masked; changed = true; }
  }
  return changed ? lines.join('') : text;
}

// A field key that holds JSON `\uXXXX` escapes in any of its letters (`h\u0061s\u0142o`, `p\u0061ssword`), which the name list above does not
// read: the key is decoded and classified as the key of a pair is, and the value is masked when it names a secret. The key is a run of
// word characters and escapes (not of whitespace, which stays the separator; a key that holds spaces or punctuation is quoted, and a quoted
// key is read whole by the pair scanner, below), read from its start only, so each character is read once. A key that is not read whole is not read past its
// separator either, so what follows it is read as the text it is: `m\u0079:p\u0061ssword=x` holds the key `m\u0079` and then the key
// `p\u0061ssword`. A key starts after a whitespace escape (`\n`, `\t`, `\r`, `\f` or `\u0020`) as after a space.
const KEY_ESCAPE = String.raw`\\+u(?!(?:${WS_CODES}))[0-9a-fA-F]{4}`;
const KEY_CHAR = String.raw`[^\s\x00-\x2c\x2e\x2f\x3a-\x40\x5b-\x5e\x60\x7b-\x7f]`;
const KEY_CHAR_AT = new RegExp(KEY_CHAR);
const KEY_ESCAPE_AT = new RegExp(KEY_ESCAPE, 'y');
const KEY_SEPARATOR_AT = new RegExp(String.raw`(?:\\*["'])?${WS}*[:=]${WS}*(?:\\*["'])?`, 'y');
const WS_ESCAPE_END = new RegExp(String.raw`\\+(?:[ntrf]|u(?:${WS_CODES}))$`);
const WS_ESCAPE_AT = new RegExp(String.raw`\\+(?:[ntrf]|u(?:${WS_CODES}))`, 'y');
// A key starts where no key character and no backslash comes before it, or where a whitespace escape ends: the lookbehind of the key
// reading, checked on the characters before the start.
function keyStartsAt(source, at) {
  if (at === 0) return true;
  const before = source[at - 1];
  if (before === '\\') return false;
  if (!KEY_CHAR_AT.test(before)) return true;
  return WS_ESCAPE_END.test(source.slice(Math.max(0, at - 8), at));
}
// The run of key characters and escapes that starts at `at`: where it ends, and whether an escape is in it.
function keyRunAt(source, at) {
  let end = at;
  let escaped = false;
  while (end < source.length) {
    if (KEY_CHAR_AT.test(source[end])) {
      end++;
    } else if (source[end] === '\\') {
      KEY_ESCAPE_AT.lastIndex = end;
      if (!KEY_ESCAPE_AT.test(source)) break;
      end = KEY_ESCAPE_AT.lastIndex;
      escaped = true;
    } else {
      break;
    }
  }
  return { end, escaped };
}
// The keys that hold a JSON escape, each with the separator after it: { index, key, length }. The text is read once, from start to end,
// without a regular expression that repeats over a run: a run of many characters overflowed the regex stack. A whitespace escape ends
// the run before it (a key after `\n` or `\u0020` starts after it), so the scan skips it and starts a run there.
function escapedKeys(source) {
  const keys = [];
  let at = 0;
  while (at < source.length) {
    const ch = source[at];
    if (ch === '\\') {
      KEY_ESCAPE_AT.lastIndex = at;
      if (!KEY_ESCAPE_AT.test(source)) {
        // Not an escape of a key: a whitespace escape is skipped, and any other run of backslashes starts no key.
        WS_ESCAPE_AT.lastIndex = at;
        if (WS_ESCAPE_AT.test(source)) at = WS_ESCAPE_AT.lastIndex;
        else while (source[at] === '\\') at++;
        continue;
      }
    } else if (!KEY_CHAR_AT.test(ch)) {
      at++;
      continue;
    }
    const { end, escaped } = keyRunAt(source, at);
    if (escaped && keyStartsAt(source, at)) {
      KEY_SEPARATOR_AT.lastIndex = end;
      const separator = KEY_SEPARATOR_AT.exec(source);
      if (separator) {
        keys.push({ index: at, key: source.slice(at, end), length: end - at + separator[0].length });
        at = end + separator[0].length;
        continue;
      }
    }
    // Positions inside the run start no key, so the scan goes on at the end of the run.
    at = end;
  }
  return keys;
}
const FIELD_VALUE_AT = new RegExp(FIELD_VALUE, 'y');
// The masked part (from, to, replacement) of the value of each field whose escaped key names a secret.
function keyParts(source) {
  const parts = [];
  // A key that starts inside a value that is masked already is masked with it, so each value is read once.
  let masked = 0;
  for (const m of escapedKeys(source)) {
    if (m.index < masked || !secretPairName(m.key)) continue;
    FIELD_VALUE_AT.lastIndex = m.index + m.length;
    const value = FIELD_VALUE_AT.exec(source);
    if (!value) continue;
    masked = FIELD_VALUE_AT.lastIndex;
    parts.push([masked - value[0].length, masked, '***']);
  }
  return parts;
}

// A quote delimiter at escaping depth 0 (a plain quote), 1 (inside a JSON string: `\"`), 2 (shell-escaped before it went into the
// JSON string: `\\\"`), 3 (7 backslashes) and so on up to 8 (255 backslashes): a maximal run of backslashes whose length is 2^depth - 1 plus a multiple of 2^(depth + 1),
// then the quote. Runs of other lengths are escaped quotes inside the string (the raw text has an odd run before its quote), so the
// string body is every character that does not start a delimiter, and a scan stops at the next delimiter, which keeps the rules linear.
const QUOTE_DEPTHS = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((depth) => String.raw`(?<!\\)(?:\\{${2 << depth}})*\\{${(1 << depth) - 1}}"`);
const stringBody = (delim) => String.raw`(?:(?!${delim})[^\n])`;

// In a pair, a closing quote counts only when a terminator follows it (a space, a comma, a bracket, a separator, another quote or the
// end); if another character follows, the close was misread, and the value is masked up to the next field instead.
const AFTER_CLOSE = String.raw`(?=[\s,}\])&;|"'\\]|$)`;

// Name/value pairs in JSON text, `{"Name":"DB_PASSWORD","Value":"hunter2zz"}` or the AWS SSM form with `"Type":"SecureString"`:
// the value is masked when the name holds a secret word. The scalar fields of one flat object (consecutive `"key": scalar` fields,
// separated by commas only) are read once, in order; a key ending in `name`, `key` or `type` is a name, one ending in `value` or `val`
// a value, and a value goes with the names of its own prefix (`oldName` and `oldValue`), or else with the names without a prefix.
// The text is read at each quote depth, so the same pair inside a JSON string (as a tool input is sent) is found too. There is no
// length cap and no cutoff in the number of fields, and each character is read a constant number of times.
// The key of a pair field is read whole, up to its closing quote, and decoded; the word it ends in is its selector, and everything in
// front of the selector is its prefix, whatever characters it holds (`old` in `oldName`, `ns:` in `ns:name`, `my ` in `my name`, `a/b#`
// in `a/b#value`): no character class decides whether a key is recognized.
const PAIR_NAME_WORDS = ['name', 'key', 'type'];
const PAIR_VALUE_WORDS = ['value', 'val'];
const NON_WORD = /[^\p{L}\p{N}\p{M}_]/u;
// A key of ASCII letters, digits and underscores only has no escape and no separator: its head is the key itself (a shortcut, same result).
const ASCII_WORD = /^[A-Za-z0-9_]*$/;
// Whether one code point is a character `NON_WORD` keeps out of a word: a letter, digit, mark or underscore is a word character.
function isNonWord(cp) {
  return cp < 128
    ? !((cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 95)
    : NON_WORD.test(String.fromCodePoint(cp));
}
// Where the code point that ends at `end` starts: two code units for a surrogate pair, one otherwise.
const codePointStartBefore = (text, end) =>
  end >= 2 && text.charCodeAt(end - 1) >= 0xdc00 && text.charCodeAt(end - 1) <= 0xdfff && text.charCodeAt(end - 2) >= 0xd800 && text.charCodeAt(end - 2) <= 0xdbff
    ? end - 2 : end - 1;
// A decoded key cut after its last word, in lower case: what follows it (separators, spaces, a line break or tab such as `password\n`)
// does not count, as in the word rules. One pass from the end of the key; the string is not split into code points, so a long key costs no array.
function cutHead(text) {
  const lower = text.toLowerCase();
  let end = lower.length;
  for (;;) {
    while (end > 0) {
      const start = codePointStartBefore(lower, end);
      if (!isNonWord(lower.codePointAt(start))) break;
      end = start;
    }
    if (end === 0) break;
    const lastStart = codePointStartBefore(lower, end);
    if (lastStart === 0) break;
    const prevStart = codePointStartBefore(lower, lastStart);
    const last = lower.codePointAt(lastStart);
    if (lower.codePointAt(prevStart) !== 92 || !(last === 98 || last === 102 || last === 110 || last === 114 || last === 116)) break;
    end = lastStart;
  }
  return lower.slice(0, end);
}
// The heads of a quoted key, in two readings. Every comparison of two keys, of a key and a prefix and of a key and a word reads these
// forms, so two spellings of the same key (`ns/name`, `ns\/name`, the slash as a `\uXXXX` escape) meet: the first reading is the one
// JSON gives (decodeKey), the second the key as text with only its `\uXXXX` escapes decoded, which is how the key was read before and
// how it reads where JSON takes a backslash and a letter for an escape (`ns\name` is `ns`, a line break and `ame` to JSON). A pair is
// masked when either reading says so, so the second can only add masking.
function keyHeads(key, depth) {
  if (ASCII_WORD.test(key)) {
    const lower = key.toLowerCase();
    return [lower, lower];
  }
  const json = cutHead(decodeKey(key, depth));
  return [json, key.includes('\\') ? cutHead(decodeUnicode(key)) : json];
}
// The prefix of a key head that ends in one of the selector words, or null.
function pairPrefix(head, words) {
  const word = words.find((w) => head.endsWith(w));
  return word === undefined ? null : head.slice(0, head.length - word.length);
}
const PAIR_SEPARATOR = new RegExp(String.raw`^${WS}*,${WS}*$`);
// The value of a pair field at quote depth d: a complete quoted string, or else a value whose quote is open or was misread.
// The text sent to a model is often clipped, so a value can end where the text does, and what closes a value (a bracket, a comma, a
// parenthesis) is content for as long as its quote is open: with no delimiter in the value, nothing ends it before the end of the line
// (or the next field), however many brackets and commas it holds. Only after a delimiter that no terminator followed (the close was
// misread) does a bracket that ends an object end the scan, so the next object of an array is its own group; such a bracket comes right
// after a delimiter (an escaped quote or an apostrophe is none), or is followed by the end, or by one more bracket at most and then the
// end or a comma and the start of the next member (a quote, a brace, a bracket): `abc"def},hunter2zz` is a value that goes on.
const pairValue = (d) => {
  const nextField = String.raw`,${WS}*${d}${stringBody(d)}*${d}${WS}*:`;
  const objectEnd = String.raw`[}\]](?:(?<=${d}[}\]])|(?=(?:${WS}*[}\]])?${WS}*(?:,${WS}*(?:["{\[\\]|$)|$)))`;
  return String.raw`${d}${stringBody(d)}*${d}${AFTER_CLOSE}|${d}(?:${stringBody(d)}*?(?=${nextField}|\n|$)|${stringBody(d)}*${d}[^\n]*?(?=${nextField}|${objectEnd}|\n|$))|[^,{}\[\]\s"\\]+`;
};
const PAIR_FORMS = QUOTE_DEPTHS.map((d) =>
  new RegExp(String.raw`${d}(${stringBody(d)}*)${d}${WS}*:${WS}*(${pairValue(d)})`, 'g'));
// JSON `\uXXXX` escapes of the name are read first (`DB_PASS\u0057ORD`), with any number of backslashes before the u.
const decodeUnicode = (text) => text.replace(/(?<!\\)\\+u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
// The one reading of a quoted key, whatever escapes spell it: the short escapes of a JSON string (`\\`, `\"`, `\/`, `\b`, `\f`, `\n`, `\r`,
// `\t`) are decoded left to right, once for the string of the key and once more for each level of serialization the text went through
// (the depth of the quote that delimits it), so `\\name` is a backslash and `name`, not a line break and `ame`. Then a `\uXXXX` after any
// run of backslashes is decoded, in either case of its hex digits (as it always was, whatever the depth; the two halves of a surrogate
// pair decode to the character). A key without a backslash is its own reading.
const JSON_ESCAPES = { 98: '\b', 102: '\f', 110: '\n', 114: '\r', 116: '\t' };
// One scan of the text: a backslash before `"`, `\`, `/`, `b`, `f`, `n`, `r` or `t` is decoded, as JSON reads it.
function unescapeJson(text) {
  let i = text.indexOf('\\');
  if (i < 0) return text;
  let out = '';
  let at = 0;
  while (i >= 0 && i + 1 < text.length) {
    const code = text.charCodeAt(i + 1);
    const replacement = JSON_ESCAPES[code] ?? (code === 34 || code === 92 || code === 47 ? text[i + 1] : undefined);
    if (replacement === undefined) {
      i = text.indexOf('\\', i + 1);
      continue;
    }
    out += text.slice(at, i) + replacement;
    at = i + 2;
    i = text.indexOf('\\', at);
  }
  return at === 0 ? text : out + text.slice(at);
}
function decodeKey(key, depth = 0) {
  let text = key;
  for (let level = 0; level <= depth && text.includes('\\'); level++) text = unescapeJson(text);
  return decodeUnicode(text);
}
const SECRET_PAIR_NAME = new RegExp(String.raw`${ENGLISH_KEYWORDS}|${localNames(false)}|^securestring$`, 'i');
const secretPairName = (name) => SECRET_PAIR_NAME.test(decodeUnicode(name));
// The last word of a key head: the part after its last run of non-word characters, read from the end without splitting the key.
function lastWord(head) {
  if (ASCII_WORD.test(head)) return head;
  let start = head.length;
  while (start > 0) {
    const from = codePointStartBefore(head, start);
    if (isNonWord(head.codePointAt(from))) break;
    start = from;
  }
  return head.slice(start);
}
// A quoted key read whole: decoded, it is classified by the word it ends in (the part the word rules read before a separator), so
// punctuation, spaces and escapes in front of that word do not change the result. A key that is one plain word is classified too: the
// word rules read it only where nothing but a quote stands between it and its separator (not in a serialized string).
const keyNamesSecret = (head) => SECRET_PAIR_NAME.test(lastWord(head));

// The text of a quoted value without its quotes and without the backslashes of an escaped closing quote.
function unquoted(value, quote) {
  let end = value.length;
  if (value.endsWith('"') && end > quote.length) {
    end--;
    while (end > quote.length && value[end - 1] === '\\') end--;
  }
  return value.slice(quote.length, end);
}

// The password of a URL with credentials (`scheme://user:password@host`), read in one scan. A regular expression that repeats a group
// over the password overflows the regex stack on a password with many slashes, so the scan reads it character by character. A `//`
// starts a URL; its user is the run up to the first `/`, whitespace, `:` or `@`, and that run must end in a `:`. The password runs to the
// last `@` before the next whitespace or `//`, and it is masked when it is not empty. The scan goes on at that `@`, or after the `//` of
// a URL that does not match.
const URL_USER_STOP = /[/\s:@]/;
const URL_SPACE = /\s/;
function urlPasswordParts(source) {
  const parts = [];
  let at = source.indexOf('//');
  while (at >= 0) {
    let j = at + 2;
    while (j < source.length && !URL_USER_STOP.test(source[j])) j++;
    let next = -1;
    if (source[j] === ':') {
      const from = j + 1;
      let end = from;
      while (end < source.length && !URL_SPACE.test(source[end]) && !(source[end] === '/' && source[end + 1] === '/')) end++;
      let last = end - 1;
      while (last >= from && source[last] !== '@') last--;
      if (last > from) {
        parts.push([from, last, '***']);
        next = last;
      }
    }
    at = source.indexOf('//', next >= 0 ? next : at + 1);
  }
  return parts;
}

// Applies the rules to one text, and then once more to what it made (a value that only shows once the first value of a field is
// masked, as in `key: a'= b`, is found by the second pass, which only adds masking). A rule is [pattern, keep, replacement]: each
// match of the pattern keeps its first `keep` characters (by default its first group) and the rest is replaced; a rule that keeps all of
// a match masks nothing there. The replacement is a string or a function of the match. The pair scanner and the scanners of quoted and
// escaped keys add their own parts. Parts that overlap or touch are joined and take the replacement of the part that starts first (the
// longer one on a tie, then the one that came first). The last rules read the result of the others: a token that a rule masked and
// kept the kind of (`sk-***`) is no longer a long string.
function maskRules(source, rules, lastRules) {
  const pass = (text) => maskParts(maskParts(text, rules, (t) => pairParts(t).concat(keyParts(t))), lastRules, () => []);
  const once = pass(source);
  return once === source ? once : pass(once);
}
function maskParts(source, rules, scan) {
  const parts = [];
  for (const [pattern, keep = (m) => m[1].length, replacement = '***'] of rules) {
    if (typeof pattern === 'function') { // a rule that is a function of the text returns its parts (urlPasswordParts)
      for (const part of pattern(source)) parts.push(part);
      continue;
    }
    for (const m of source.matchAll(pattern)) {
      const from = m.index + (typeof keep === 'function' ? keep(m) : keep);
      const to = m.index + m[0].length;
      if (from < to) parts.push([from, to, typeof replacement === 'function' ? replacement(m) : replacement]);
    }
  }
  const all = parts.concat(scan(source));
  all.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let at = 0;
  for (let i = 0; i < all.length;) {
    const [from, , replacement] = all[i];
    let to = all[i][1];
    for (i++; i < all.length && all[i][0] <= to; i++) to = Math.max(to, all[i][1]);
    out += source.slice(at, from) + replacement;
    at = to;
  }
  return out + source.slice(at);
}

// The masked part (from, to, replacement) of the value of each field of a name/value pair whose name names a secret, and of each
// field whose key names a secret: the keys are read whole, at every quote depth.
function pairParts(source) {
  const parts = [];
  if (!source.includes('"')) return parts;
  for (const [depth, field] of PAIR_FORMS.entries()) {
    if (depth && !source.includes('\\'.repeat((1 << depth) - 1) + '"')) continue;
    const cuts = new Set();
    let group = [];
    const read = (headOf) => {
      const names = new Set();
      const secret = new Set();
      for (const f of group) {
        const prefix = f.quote ? pairPrefix(headOf(f), PAIR_NAME_WORDS) : null;
        if (prefix === null) continue;
        names.add(prefix);
        if (secretPairName(unquoted(f.value, f.quote))) secret.add(prefix);
      }
      // A value goes with the names of its own prefix, or else with the names without a prefix; `paired` holds the prefixes of the names
      // that have a value.
      const paired = new Set();
      for (const f of group) {
        const prefix = pairPrefix(headOf(f), PAIR_VALUE_WORDS);
        if (prefix === null) continue;
        const name = names.has(prefix) ? prefix : '';
        paired.add(name);
        if (secret.has(name)) cuts.add(f);
      }
      // A key that ends in a secret word masks its value, whatever stands inside the key (a colon, a space, escapes) and whether it is
      // one plain word or not. A name that has a value field to go with is the name of a pair, not a secret key: the pair rule above
      // reads that value (`{"Key":"DB_PASSWORD","Val":"x"}`).
      for (const f of group) {
        if (!keyNamesSecret(headOf(f))) continue;
        const prefix = f.quote ? pairPrefix(headOf(f), PAIR_NAME_WORDS) : null;
        if (prefix === null || !paired.has(prefix)) cuts.add(f);
      }
    };
    // A group is read in the second reading of its keys too when a key has one that differs.
    const flush = () => {
      read((f) => f.head);
      if (group.some((f) => f.plain !== f.head)) read((f) => f.plain);
      group = [];
    };
    field.lastIndex = 0;
    let end = 0;
    let m;
    while ((m = field.exec(source))) {
      if (group.length && !PAIR_SEPARATOR.test(source.slice(end, m.index))) flush();
      end = m.index + m[0].length;
      const quote = /^\\*"/.exec(m[2])?.[0] ?? '';
      const [head, plain] = keyHeads(m[1], depth);
      group.push({ head, plain, value: m[2], quote, start: end - m[2].length, end });
    }
    flush();
    // The text inside the quotes is what is masked, so the quotes stay where they are when another rule masks the same value; a value
    // whose quote is not closed gets its closing quote.
    for (const f of cuts) {
      if (/^\s*\*[*\s]*$/.test(unquoted(f.value, f.quote))) continue;
      const closed = f.quote && f.value.length >= 2 * f.quote.length && f.value.endsWith(f.quote);
      parts.push([f.start + f.quote.length, closed ? f.end - f.quote.length : f.end, closed || !f.quote ? '***' : '***' + f.quote]);
    }
  }
  return parts;
}
export { maskSplitValues, SPLIT_BREAK };

// Tracked masking for the union of the credential rules and extra parts (the stored secret literals of the deck). The extra
// parts are matched on the original text, as the credential rules are; the parts each hides are mapped back to their original
// characters and the union is masked once. A part a rule already hid is never uncovered, and an extra part is never broken by
// a credential replacement in front of it.
function trackedMaskApply(state, edits) {
  if (edits.length === 0) return state;
  const text = state.text;
  const origins = state.origins;
  let out = '';
  const nextOrigins = [];
  let at = 0;
  for (const [from, to, replacement] of edits) {
    if (from > at) {
      out += text.slice(at, from);
      for (let i = at; i < from; i++) nextOrigins.push(origins[i]);
    }
    out += replacement;
    for (let i = 0; i < replacement.length; i++) nextOrigins.push(-1);
    at = to;
  }
  if (at < text.length) {
    out += text.slice(at);
    for (let i = at; i < text.length; i++) nextOrigins.push(origins[i]);
  }
  return { text: out, origins: nextOrigins };
}

// The span maskPrivateKeys hides in each private key block: the same rule as maskPrivateKeys, with the body between the two
// groups replaced by *** (an empty body inserts *** at the same point).
function trackedPrivateKeyEdits(text) {
  const edits = [];
  const keyBlock = /(-{4,5} ?BEGIN [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5})[\s\S]*?(-{4,5} ?END [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5}|$)/g;
  for (const match of text.matchAll(keyBlock)) {
    const end = match.index + match[0].length - (match[2]?.length ?? 0);
    edits.push([match.index + match[1].length, end, '***']);
  }
  return edits;
}

// The edits maskSplitValues makes, in the coordinates of its input. Every line is masked at most once, so the edits of the
// original lines stay in order; the masked line text is kept for the name test of a later line as maskSplitValues does.
function trackedSplitEdits(state) {
  const text = state.text;
  if (!/[=:]/.test(text)) return [];
  const lines = text.split(SPLIT_BREAK);
  const starts = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length;
  }
  const edits = [];
  for (let i = 0; i + 2 < lines.length; i += 2) {
    if (!SPLIT_NAME.test(lines[i])) continue;
    let at = i + 2;
    while (at < lines.length && /^[ \t]*$/.test(lines[at])) at += 2;
    if (at >= lines.length) continue;
    const keyHead = SPLIT_KEY_HEAD.exec(lines[at])?.[0] ?? '';
    if (!keyHead && SPLIT_NOT_VALUE.test(lines[at])) continue;
    const line = lines[at];
    const rest = line.slice(keyHead.length);
    const runs = [...rest.matchAll(SPLIT_VALUE_RUN)];
    const words = runs.filter((run) => SPLIT_VALUE_WORD.test(run[0]));
    if (words.length) {
      const kept = new Set([words[0], words[words.length - 1]]);
      const base = starts[at] + keyHead.length;
      for (const run of runs) {
        if (!kept.has(run) && !(run[0].length >= 4 && /[0-9]/.test(run[0]) && /[A-Za-z]/.test(run[0]))) continue;
        edits.push([base + run.index, base + run.index + run[0].length, '***']);
      }
    }
    const masked = keyHead + splitValueLineMasked(rest);
    if (masked !== line) lines[at] = masked;
  }
  return edits;
}

// maskParts with the masked spans tracked back to the original text.
function trackedMaskParts(state, rules, scan) {
  const source = state.text;
  const parts = [];
  for (const [pattern, keep = (m) => m[1].length, replacement = '***'] of rules) {
    if (typeof pattern === 'function') {
      for (const part of pattern(source)) parts.push(part);
      continue;
    }
    for (const match of source.matchAll(pattern)) {
      const from = match.index + (typeof keep === 'function' ? keep(match) : keep);
      const to = match.index + match[0].length;
      if (from < to) parts.push([from, to, typeof replacement === 'function' ? replacement(match) : replacement]);
    }
  }
  const all = parts.concat(scan(source));
  if (all.length === 0) return state;
  all.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const edits = [];
  for (let i = 0; i < all.length;) {
    const [from, , replacement] = all[i];
    let to = all[i][1];
    for (i++; i < all.length && all[i][0] <= to; i++) to = Math.max(to, all[i][1]);
    edits.push([from, to, replacement]);
  }
  return trackedMaskApply(state, edits);
}

// maskSecrets with the origins of its output characters: a kept character maps to its index in the original text, a mask
// marker to -1.
function trackedMaskSecrets(text, rules, lastRules) {
  let state = { text, origins: Array.from({ length: text.length }, (_, index) => index) };
  state = trackedMaskApply(state, trackedPrivateKeyEdits(text));
  state = trackedMaskApply(state, trackedSplitEdits(state));
  const scan = (source) => pairParts(source).concat(keyParts(source));
  const pass = (current) => trackedMaskParts(trackedMaskParts(current, rules, scan), lastRules, () => []);
  const once = pass(state);
  return once.text === state.text ? once : pass(once);
}

// The original text and its masked output as pieces in output order. A kept piece maps one to one to its original span; a
// masked piece is a mask marker and owns the original span between the kept pieces around it.
function trackedPieces(text, state) {
  const pieces = [];
  let at = 0;
  let origin = 0;
  while (at < state.text.length) {
    const mapped = state.origins[at];
    if (mapped >= 0) {
      const startAt = at;
      const startOrigin = mapped;
      while (at < state.text.length && state.origins[at] === startOrigin + (at - startAt)) at++;
      const length = at - startAt;
      pieces.push({ text: state.text.slice(startAt, at), origStart: startOrigin, origEnd: startOrigin + length, masked: false });
      origin = startOrigin + length;
    } else {
      const startAt = at;
      while (at < state.text.length && state.origins[at] < 0) at++;
      const nextOrigin = at < state.text.length ? state.origins[at] : text.length;
      pieces.push({ text: state.text.slice(startAt, at), origStart: origin, origEnd: nextOrigin, masked: true });
      origin = nextOrigin;
    }
  }
  let outPos = 0;
  for (const piece of pieces) {
    piece.outStart = outPos;
    outPos += piece.text.length;
    piece.outEnd = outPos;
  }
  return pieces;
}

// The text masked with the credential rules and the extra parts together: the extra parts are found on the original text, the
// credential spans are tracked back to it, and the union of both sets of spans is replaced once. A span all of whose
// characters a credential rule already hides keeps that rule's marker. Any other span takes the replacement of its extra part,
// or '***' where a credential rule widened it beyond that part. Adjacent extra spans are merged.
function mergeTrackedExtraParts(text, state, extraParts) {
  const extras = extraParts
    .map((part) => (Array.isArray(part)
      ? { from: part[0], to: part[1], replacement: part[2] ?? '***' }
      : { from: part.from, to: part.to, replacement: part.replacement ?? '***' }))
    .filter((part) => Number.isInteger(part.from) && Number.isInteger(part.to) && part.from >= 0 && part.from < part.to && part.to <= text.length)
    .sort((a, b) => a.from - b.from || b.to - a.to);
  if (extras.length === 0) return state.text;
  const mergedExtras = [];
  for (const extra of extras) {
    const last = mergedExtras[mergedExtras.length - 1];
    if (last && extra.from <= last.to) last.to = Math.max(last.to, extra.to);
    else mergedExtras.push({ ...extra });
  }
  const pieces = trackedPieces(text, state);
  const credPieces = pieces.filter((piece) => piece.masked && piece.origEnd > piece.origStart);
  // Both lists are ordered and their pieces do not overlap, so the expansion is one forward pass over the credential pieces.
  const expanded = [];
  let credAt = 0;
  for (const extra of mergedExtras) {
    while (credAt < credPieces.length && credPieces[credAt].origEnd <= extra.from) credAt++;
    const range = { ...extra };
    let pieceAt = credAt;
    while (pieceAt < credPieces.length && credPieces[pieceAt].origStart < range.to) {
      const piece = credPieces[pieceAt++];
      if (piece.origEnd <= range.from) continue;
      range.from = Math.min(range.from, piece.origStart);
      range.to = Math.max(range.to, piece.origEnd);
    }
    credAt = pieceAt;
    range.widened = range.from < extra.from || range.to > extra.to;
    expanded.push(range);
  }
  expanded.sort((a, b) => a.from - b.from || a.to - b.to);
  const intervals = [];
  for (const range of expanded) {
    const last = intervals[intervals.length - 1];
    if (last && range.from <= last.to) {
      last.to = Math.max(last.to, range.to);
      last.widened = true;
    } else intervals.push(range);
  }
  // The pieces and the intervals are both ordered and disjoint, so each interval's output span is found with a forward pass.
  const replacements = [];
  let pieceAt = 0;
  for (const interval of intervals) {
    while (pieceAt < pieces.length && pieces[pieceAt].origEnd <= interval.from) pieceAt++;
    let outStart = Infinity;
    let outEnd = -1;
    let hasPreserved = false;
    for (let j = pieceAt; j < pieces.length; j++) {
      const piece = pieces[j];
      if (piece.origStart >= interval.to) break;
      if (piece.origEnd === piece.origStart) {
        if (interval.from < piece.origStart && piece.origStart < interval.to) {
          outStart = Math.min(outStart, piece.outStart);
          outEnd = Math.max(outEnd, piece.outEnd);
        }
        continue;
      }
      if (piece.origEnd <= interval.from) continue;
      if (piece.masked) {
        outStart = Math.min(outStart, piece.outStart);
        outEnd = Math.max(outEnd, piece.outEnd);
      } else {
        hasPreserved = true;
        const from = Math.max(interval.from, piece.origStart);
        const to = Math.min(interval.to, piece.origEnd);
        outStart = Math.min(outStart, piece.outStart + (from - piece.origStart));
        outEnd = Math.max(outEnd, piece.outStart + (to - piece.origStart));
      }
    }
    if (outEnd < 0 || !hasPreserved) continue;
    replacements.push({ from: outStart, to: outEnd, token: interval.widened ? '***' : interval.replacement });
  }
  let result = '';
  let at = 0;
  for (const replacement of replacements) {
    result += state.text.slice(at, replacement.from) + replacement.token;
    at = replacement.to;
  }
  return result + state.text.slice(at);
}

function maskSecretsUnion(text, extraParts, rules, lastRules) {
  return mergeTrackedExtraParts(text, trackedMaskSecrets(text, rules, lastRules), extraParts);
}

// The spellings of a path with a drive letter that name one place: "C:/x" as Windows writes it, "/c/x" as Git Bash
// writes it and "/mnt/c/x" under WSL. The input is a path normalized as the path mask normalizes it (single slashes, none
// at the end). A bare drive ("C:", "/c", "/mnt/c") has the same three spellings and names the whole drive. Shared by the path
// mask (scripts/lib/jev-private-paths.mjs), which ignores an entry shorter than three characters before it is expanded, so a
// bare drive entry ("C:") is ignored there.
export function driveForms(form) {
  const drive = /^([a-z]):(\/.*)?$/i.exec(form);
  if (drive) return [form, `/${drive[1]}${drive[2] ?? ''}`, `/mnt/${drive[1]}${drive[2] ?? ''}`];
  const mounted = /^\/mnt\/([a-z])(\/.*)?$/i.exec(form);
  if (mounted) return [form, `${mounted[1]}:${mounted[2] ?? ''}`, `/${mounted[1]}${mounted[2] ?? ''}`];
  const gitBash = /^\/([a-z])(\/.*)?$/i.exec(form);
  if (gitBash) return [form, `${gitBash[1]}:${gitBash[2] ?? ''}`, `/mnt/${gitBash[1]}${gitBash[2] ?? ''}`];
  return [form];
}

// The right end of a listed form in the path mask: no name character after it, nor a dot
// and a name character ("/c/src.bak" is not "/c/src"). A form followed by more dots and a name is a longer name the mask hides too.
export const NAME_END = '(?![\\p{L}\\p{N}_-])(?!\\.[\\p{L}\\p{N}_-])';
// The left boundary of a Git Bash form ("/c/x") that driveForms derives from a drive letter, read on text where every run of slashes
// and backslashes is one "/": nothing that is a name character, ".", "~", "-" or "/" stands before it, or a JSON escape letter (n, t, r)
// behind a separator ("x\n/c/x" reads "x/n/c/x"). A folder named n, t or r before "/c/" counts too.
const GIT_BASH_FORM_LEFT = '(?:(?<![\\p{L}\\p{N}_/.~-])|(?<=\\/[ntr]))';
/**
 * The left boundary of a form driveForms derives from a drive letter: "/c/x" has the Git Bash boundary; "c:/x" and the WSL form
 * "/mnt/c/x" have none ("c:" counts after anything, and a UNC path has a distribution name before a WSL form).
 */
export function derivedFormLeft(form) {
  return /^\/[a-z](?:\/|$)/i.test(form) ? GIT_BASH_FORM_LEFT : '';
}
/**
 * The source of a RegExp that finds a form derived from a drive letter in text read with every run of slashes as one "/": its left
 * boundary, the form with each "/" as a run of slashes, and NAME_END. The path mask builds its matches from it.
 */
export function derivedFormSource(form) {
  const body = form.split('/').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/+');
  return `${derivedFormLeft(form)}${body}${NAME_END}`;
}

// The narrow profile: credential shapes that are certain by their form. Unlike maskSecrets it has no long-string rule, no rule for
// field names in other languages, no keyword assignment rule and no rule for names that are not environment names. No rule matches
// across a line end, so a text cut after a line end masks the same as the whole text (the tool-result masker scans long results in parts).
// The uppercase assignment (`NAME=value`) of a credential name: a name in capitals that holds KEY, TOKEN, SECRET, PASSWORD, PASSWD or
// CREDENTIAL, or ends in _PASS or _PWD (`API_KEY_PROD`, `DB_PASSWORD`). It counts after a line start, a space or a `;`, so `export`, `-e`
// and `env` count through the space before the name. The value is a quoted string (read to its closing quote, an escaped `\"` too, or
// to the end of the line when none closes) or a word read to the next whitespace; a trailing `;`, `,`, `)`, `}`, `]` or `"` stays
// visible. A value stays when it is empty, when it is a reference or a placeholder as a whole (`$X`, `${...}`, `$(...)`, `<...>`), or
// when it is a number at a counter name (*_TOKENS, *_LIMIT, *_COUNT, *_GATE, *_TTL, *_TIMEOUT). No other value is kept.
const UPPER_ASSIGNMENT = /(?<![^\s;])([A-Z0-9_]+)=/g;
const UPPER_SECRET_NAME = /^[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*$|^[A-Z0-9_]*_(?:PASS|PWD)$/;
const COUNTER_NAME = /_(?:TOKENS|LIMIT|COUNT|GATE|TTL|TIMEOUT)$/;
const KEPT_VALUE = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]*\}|\$\([^)]*\)|<[^<>]*>)$/;
const TRAILING_PUNCTUATION = ';,)}]"';
// A switch value stays under any name: 0, 1, true, false, on, off, yes, no in any case.
const SWITCH_VALUE = /^(?:0|1|true|false|on|off|yes|no)$/i;
// The index of the closing quote of a value that opens at `from` on this line: a quote that no backslash precedes, or a `\"` (or `\'`)
// when the value opened with one (`escaped`). -1 when the line ends first.
function closingQuote(source, from, quote, escaped) {
  for (let k = from; k < source.length && source[k] !== '\n' && source[k] !== '\r'; k += 1) {
    if (escaped ? source[k] === '\\' && source[k + 1] === quote : source[k] === quote && source[k - 1] !== '\\') return k;
  }
  return -1;
}
// The end of a reference or placeholder that holds spaces (`$(cat x)`, `<your key>`) when it closes on this line within 256 characters and
// stands as a whole value (a space, a line end or a trailing punctuation follows it), or -1.
function referenceEnd(source, start) {
  const opener = source[start] === '$' ? source[start + 1] : source[start];
  const closer = opener === '(' ? ')' : opener === '{' ? '}' : opener === '<' ? '>' : '';
  if (!closer) return -1;
  const stop = Math.min(source.length, start + 256);
  for (let k = start + 1; k < stop && source[k] !== '\n' && source[k] !== '\r'; k += 1) {
    if (source[k] !== closer) continue;
    const end = k + 1;
    return KEPT_VALUE.test(source.slice(start, end)) && (end === source.length || /[\s;,)}\]"]/.test(source[end])) ? end : -1;
  }
  return -1;
}
function uppercaseAssignmentParts(source) {
  const parts = [];
  UPPER_ASSIGNMENT.lastIndex = 0;
  let match;
  while ((match = UPPER_ASSIGNMENT.exec(source)) !== null) {
    const name = match[1];
    const start = UPPER_ASSIGNMENT.lastIndex;
    if (!UPPER_SECRET_NAME.test(name)) continue;
    // A command substitution that starts the value (`SESSION_KEY=$(cat f)`) is code, not a secret: it stays as it is.
    if (source[start] === '$' && source[start + 1] === '(') continue;
    const first = source[start];
    const escaped = first === '\\' && (source[start + 1] === '"' || source[start + 1] === "'");
    const quoted = first === '"' || first === "'" || escaped;
    const close = quoted ? closingQuote(source, escaped ? start + 2 : start + 1, escaped ? source[start + 1] : first, escaped) : -1;
    let from = start;
    let to;
    let end;
    if (close >= 0) {
      from = escaped ? start + 2 : start + 1;
      to = close;
      end = close + (escaped ? 2 : 1);
    } else {
      end = start;
      while (end < source.length && !/\s/.test(source[end])) end += 1;
      const spanEnd = KEPT_VALUE.test(source.slice(start, end)) ? end : referenceEnd(source, start);
      if (spanEnd >= 0) {
        UPPER_ASSIGNMENT.lastIndex = spanEnd;
        continue;
      }
      to = end;
      while (to > start && TRAILING_PUNCTUATION.includes(source[to - 1])) to -= 1;
    }
    UPPER_ASSIGNMENT.lastIndex = end;
    const value = source.slice(from, to);
    if (value === '' || KEPT_VALUE.test(value) || SWITCH_VALUE.test(value) || (COUNTER_NAME.test(name) && /^\d+$/.test(value))) continue;
    parts.push([from, to, '***']);
  }
  return parts;
}

const HIGH_CONFIDENCE_RULES = [
  [urlPasswordParts],
  [uppercaseAssignmentParts],
  [/((?:authorization|proxy-authorization)(?:["'][ \t]*:[ \t]*["']?|[ \t]*:[ \t]*(?:["'][ \t]*(?=(?:bearer|basic|token)[ \t]+))?)(?:(?:bearer|basic|token)[ \t]*)?)[^\s"']+/gi],
  [/((?:authorization|proxy-authorization)(?:["'][ \t]*:[ \t]*["']?|[ \t]*:[ \t]*(?:["'][ \t]*(?=[A-Za-z][A-Za-z0-9._-]*[ \t]+))?))(?!(?:bearer|basic|token)[ \t])(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+[A-Za-z][A-Za-z0-9_-]*=[^\r\n]*|[A-Za-z][A-Za-z0-9._-]*[ \t]+[^\s"']+)/gi],
  [/((?:set-)?cookie(?:["'][ \t]*:[ \t]*["']?|[ \t]*:[ \t]*))[^\r\n"']+/gi],
  [/(\bbearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi],
  [/((?:^|\s)(?:-u|--user)(?:[ \t]+|=)["']?[^\s:"']+:)[^\s"']+/g],
  [/((?:^|\s)--(?:password|passwd|pass|token|secret|api-key|apikey|access-token|auth-token|client-secret)(?:[ \t]+|=)["']?)[^\s"']+/gi],
  [/(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n|;&]*?)(?:([ \t]-p)[^\s"']+|(?=[\n|;&]|$))/g, (m) => m[1].length + (m[2]?.length ?? Infinity)],
  [/(\bsshpass[ \t]+-p[ \t]*["']?)[^\s"']+/g],
  [/(?<![A-Za-z0-9])(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{12,}/g],
  [/(?<![A-Za-z0-9])(gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{10,}/g],
  [/(?<![A-Za-z0-9])((?:sk|rk|pk)_(?:live|test)_|hf_|npm_)[A-Za-z0-9]{16,}/g],
  [/(?<![A-Za-z0-9])(gsk_|xai-)[A-Za-z0-9]{20}[A-Za-z0-9_-]*/g],
  [/(?<![A-Za-z0-9])(AIza)[0-9A-Za-z_-]{35}/g],
  [/(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, 4],
  [/\beyJ(?:[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]*)/g, (m) => m[0].includes('.') ? 3 : Infinity],
  // An environment assignment: the name is upper case and holds one of the credential words; the value is the rest of the line.
  // The keyword is found by a lookahead first: a name without one is read once, and a run with many keywords is not read again from each.
  [/^(?=[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL))([A-Z0-9_]*=)[^\r\n]*/gm],
  // A Slack incoming webhook (services), workflow or trigger URL: the path is the secret.
  [/(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9\/_-]+/g],
];

/**
 * The narrow masking profile for tool results: private key blocks, URL credentials, Authorization and Cookie headers,
 * bearer tokens, password flags in commands, token prefixes, AWS access key ids, JWTs and environment assignments of a
 * credential name. Returns the text with each such value replaced; ordinary text comes back unchanged.
 */
export function maskHighConfidenceSecrets(text, { extraParts = null } = {}) {
  const source = String(text ?? '');
  if (!extraParts || extraParts.length === 0) return maskParts(maskPrivateKeys(source), HIGH_CONFIDENCE_RULES, () => []);
  let state = { text: source, origins: Array.from({ length: source.length }, (_, index) => index) };
  state = trackedMaskApply(state, trackedPrivateKeyEdits(source));
  state = trackedMaskParts(state, HIGH_CONFIDENCE_RULES, () => []);
  return mergeTrackedExtraParts(source, state, extraParts);
}

/**
 * The spans in `text` that maskHighConfidenceSecrets hides, in the coordinates of the original text: [from, to, '***'].
 * Used where those spans are combined with the stored literals per string before serialization (the structured result).
 */
export function highConfidenceSecretParts(text) {
  const source = String(text ?? '');
  let state = { text: source, origins: Array.from({ length: source.length }, (_, index) => index) };
  state = trackedMaskApply(state, trackedPrivateKeyEdits(source));
  state = trackedMaskParts(state, HIGH_CONFIDENCE_RULES, () => []);
  if (state.text === source) return [];
  return trackedPieces(source, state)
    .filter((piece) => piece.masked && piece.origEnd > piece.origStart)
    .map((piece) => [piece.origStart, piece.origEnd, '***']);
}
