/**
 * Public/private text owner: recognizes credential shapes, local filesystem paths, raw remote locations and
 * organization markers in text that is about to leave the machine (a public tool call, a push).
 *
 * Ported from loopx/public_safe_text.py and tests/fixtures/public_safe_text_corpus.json (Apache-2.0). The
 * credential, local-path and remote-location patterns and the corpus follow those sources; the organization
 * markers are not ported (loopx's own company markers): they come from the caller's configuration. The masking
 * owner (jev-mask.mjs) is not a source here: its long-string rule reads ordinary prose such as "Bearer authentication"
 * as a secret, which the corpus keeps as a credential word.
 *
 * Detection only: a hit names a category, a reason and a span. The matched text is never returned.
 */

export const CATEGORY_CREDENTIAL = 'credential';
export const CATEGORY_CREDENTIAL_WORD = 'credential_word';
// A credential label followed by a value. The program drops this category for the identifiers it builds from a goal title
// (packet_id, goal_id): a title word such as `token` is not a value there.
export const CATEGORY_CREDENTIAL_LABEL = 'credential_label';
export const CATEGORY_LOCAL_PATH = 'local_path';
export const CATEGORY_REMOTE_LOCATION = 'remote_location';
export const CATEGORY_ORG_MARKER = 'org_marker';

export const ALL_CATEGORIES = new Set([
  CATEGORY_CREDENTIAL,
  CATEGORY_CREDENTIAL_WORD,
  CATEGORY_CREDENTIAL_LABEL,
  CATEGORY_LOCAL_PATH,
  CATEGORY_REMOTE_LOCATION,
  CATEGORY_ORG_MARKER,
]);

// The boundary policy: a bare credential word and a plain URL are not private here (the word names a credential,
// it does not carry one; an https link is a public reference). Both stay recognized under ALL_CATEGORIES.
export const PUBLIC_BOUNDARY_CATEGORIES = new Set([
  CATEGORY_CREDENTIAL,
  CATEGORY_CREDENTIAL_LABEL,
  CATEGORY_LOCAL_PATH,
  CATEGORY_ORG_MARKER,
]);

const LOCAL_ROOTS = 'Users|home|Volumes|private|tmp|var|etc|opt|srv|mnt|root|data|workspace|workspaces';
// Every run of non-space characters that a path or a URL can hold (a backtick is written as \x60).
const TOKEN_RUN = String.raw`[^\s\x60'"<>]`;

// Credential value shapes (loopx: CREDENTIAL_VALUE_CONNECTOR, _SHAPE_VALUE_TOKEN, _OPAQUE_VALUE_RUN).
const LABEL = '(?:Bearer|token|password|secret)';
const HTTP_STATUS_EXCLUSION = String.raw`(?!(?:Bearer|token)\s+[1-5][0-9]{2}(?![A-Za-z0-9._~+/=-]))`;
const CONNECTOR = String.raw`(?:\s*[,;-]|\s+(?:set\s+to|is|are|was|were|set|to|of|with)\b|\s)\s*`;
// A value never starts with '=' (`token = getToken();` is code: the '=' would otherwise be the whole shaped value).
const SHAPE_VALUE_TOKEN = String.raw`(?=[A-Za-z0-9._~+/=-]*[0-9+/=])[A-Za-z0-9._~+/-][A-Za-z0-9._~+/=-]*`;
const OPAQUE_VALUE_RUN = '[A-Za-z]{16,}';
// A quoted literal without a space: a space makes it a sentence that names a credential (`password: "Password is required"`).
// Prose reads only double and single quotes: a backtick names code (`fix refresh token `expiresAt` handling`).
const QUOTED_SECRET_VALUE = String.raw`["'][^"'\s]+["']`;
// After an assignment a backtick literal is a value, unless it interpolates (`tok_${id}` is code).
const BACKTICK_SECRET_VALUE = String.raw`\x60(?![^\x60\s]*\$\{)[^\x60\s]+\x60`;
const ASSIGNED_QUOTED_VALUE = String.raw`(?:${QUOTED_SECRET_VALUE}|${BACKTICK_SECRET_VALUE})`;
// An unquoted value after an assignment label is the whole run of value characters. The run never starts with '='
// (`token == x`). A run ends at a space, a quote, a bracket or a separator. `isCodeValue` decides whether the run is code:
// the named group `run` hands it to the rule's `accept` hook.
const VALUE_RUN = String.raw`[^\s\x60'"<>(){}\[\];,]`;
const UNQUOTED_RUN = String.raw`(?<run>[^\s\x60'"<>(){}\[\];,=]${VALUE_RUN}*)`;
// The separator of an unquoted assignment: `:=` (a Makefile line), or `:` or `=`.
const ASSIGNMENT = String.raw`(?::=|[=:])`;
const VALUE_END = String.raw`(?!${VALUE_RUN})(?!\()`;

// An identifier (`res`, `s3Client`, `$el`) and a chain of at least two members (`res.v2.next`, `req?.body`, `user!.name`,
// `a::b`). A member after the first is an identifier or a number (`&self.0`).
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MEMBER_CHAIN = /^[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\?\.|!\.|::|\.)(?:[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+))+$/;
const MEMBER_SEPARATOR = /\?\.|!\.|::|\./;
// A member with a digit is a name only with one digit between letters (`s3Client`, `db2Config`, `auth0`, `S3_SECRET`,
// `AUTH_SECRET_1`). Two digits, or two digit groups (`P4ssw0rd`, `ya29`), make the chain a value.
const NAME_DIGIT_MEMBER = /^[A-Za-z_$]*[0-9][A-Za-z_$]*$/;
const MEMBER_MAX_LENGTH = 40;
const LEADING_OPERATOR = /^(?:!!|[&*!$])/;
// A `*` that closes the run is markup emphasis (`**Admin123**`, `*Admin*`), not a dereference.
const CLOSING_STAR = /\*\.?$/;

/**
 * Whether an unquoted run after an assignment label is code rather than a value. `next` is the character after the run.
 *
 * Code, in order: a call (`md5(input)`, `next` is `(`); a short number (at most five digits, with `|`, `%` or `*` between
 * numbers: `0|1`, `100%`, `4096*2`), `$1` or `%s`; a run that is only operators (`********`) or nothing after the operators
 * and suffixes are stripped; an identifier chain (`res.v2.next`, `req.body.password2`, `process.env.S3_SECRET`), whose members
 * are at most 40 characters, whose members with a digit are names (`NAME_DIGIT_MEMBER`), and whose last member is a number only
 * after `&` or `*` (`&self.0`; `Welcome.123` and `P4ssw0rd.Prod` are values); a single identifier without a digit, or with one
 * after `!!`, `&`, or a `*` that does not close the run (`!!s3Secret`, `*Admin123`). `**Admin123**` is a value.
 * Stripped first: leading `&`, `*`, `!!`, `!`, `$` (and the `.` of `*.key`), trailing `!`, `?`, `*`, `*.`, and `-` before `>`
 * (`*cfg->secret`). Anything else is a value when it has a digit or one of `!@#%^&*+/=` (`Summer2024!`, `!Passw0rd`,
 * `*Qz7#kLm9`, `Summer!2024`), and code otherwise. By design, `Ab1?.xyz9`, `Pa.ss1!`, `!Secret`, `Summer!` and `&Pass1`
 * are code.
 */
function isCodeValue(run, next) {
  if (next === '(') return true;
  // Each digit group is 1 to 5 digits between operator runs, and the trailing operators are a single run. Every string
  // has one parse, so the match is linear (an empty digit group inside the repeat made it exponential).
  if (/^(?:[0-9]{1,5}(?:[|%*]+[0-9]{1,5})*[|%*]*|\$[0-9]+|%[a-zA-Z])$/.test(run)) return true;
  let rest = run;
  const prefix = [];
  for (let found = LEADING_OPERATOR.exec(rest); found !== null; found = LEADING_OPERATOR.exec(rest)) {
    prefix.push(found[0]);
    rest = rest.slice(found[0].length);
  }
  if (prefix[prefix.length - 1] === '*' && rest.startsWith('.')) rest = rest.slice(1);
  for (;;) {
    if (rest.endsWith('*.')) rest = rest.slice(0, -2);
    else if (/[!?*]$/.test(rest) || (next === '>' && rest.endsWith('-'))) rest = rest.slice(0, -1);
    else break;
  }
  if (rest === '') return true;
  const reference = prefix.some((operator) => operator === '&' || (operator === '*' && !CLOSING_STAR.test(run)));
  if (MEMBER_CHAIN.test(rest)) return isCodeChain(rest, reference);
  if (IDENT.test(rest)) {
    if (!/[0-9]/.test(rest)) return true;
    return reference || prefix.includes('!!');
  }
  return !/[0-9!@#%^&*+/=]/.test(rest);
}

/**
 * Whether an identifier chain is code (`isCodeValue`, `isBacktickValue`). Every member is at most 40 characters; a member with
 * a digit must be a name (`NAME_DIGIT_MEMBER`); a last member that is a number is code only as a reference (`reference`: `&` or
 * `*` before the chain). `Welcome.123` is a value, `&self.0` is code.
 */
function isCodeChain(rest, reference) {
  const members = rest.split(MEMBER_SEPARATOR);
  if (members.some((member) => member.length > MEMBER_MAX_LENGTH)) return false;
  if (/^[0-9]+$/.test(members[members.length - 1])) return reference;
  return members.every((member) => !/[0-9]/.test(member) || NAME_DIGIT_MEMBER.test(member));
}

// The accept hook of an unquoted assignment rule: the match is a credential value unless its run is code.
function isUnquotedValue(match) {
  return !isCodeValue(match.groups.run, match.input.charAt(match.index + match[0].length));
}

/**
 * The accept hook of a backtick value after `is`, `set to` or `is set to`: a value when it is at least seven characters with
 * a digit, and neither a constant name (`S3_SECRET`) nor an identifier chain (`process.env.S3_TOKEN`). A short number
 * (`3600`) is under the length floor, so it is prose. The floor is deliberate: shorter literals (`utf8`, `sha256`, `base64`,
 * `abc123`) name encodings or identifiers more often than they are values, so a short real password in backticks is a known miss.
 */
function isBacktickValue(tick) {
  if (tick.length < 7 || !/[0-9]/.test(tick) || /^[A-Z0-9]*_[A-Z0-9_]*$/.test(tick)) return false;
  return !(MEMBER_CHAIN.test(tick) && isCodeChain(tick, false));
}

// URL userinfo (`scheme://user:secret@host`), anchored at the start of a scheme run (RFC 3986 section 3.1).
const URL_USERINFO = String.raw`(?<![a-z0-9+.-])(?:(?:(?<=\w)[a-z][a-z0-9]*|[0-9][a-z0-9]*)?[+.-]+(?:[0-9][a-z0-9]*[+.-]+)*)?\b[a-z][a-z0-9+.-]*://[^/\s:@\x60'"<>]+:[^/\s@\x60'"<>]+@[^\s\x60'"<>]*`;

// Provider-issued token shapes: the issuer prefix makes them recognizable without a label. A SendGrid key (`SG.` and two
// segments: the first of 20 characters or more with a digit, then one of 30 or more (a real key has 22 and 43).
const PROVIDER_TOKEN = String.raw`\bgh[pousr]_[a-z0-9]{16,}\b|\bgithub_pat_[a-z0-9_]{20,}|\b(?:akia|asia)[a-z0-9]{16}\b|\bxox[baprs]-[a-z0-9-]{10,}|\baiza[a-z0-9_-]{20,}|\b(?:sk|rk)_(?:live|test)_[a-z0-9]{12,}|\bsk-(?:proj|svcacct|admin)-[a-z0-9_-]{20,}|\bsk-ant-[a-z0-9_-]{20,}|\bnpm_[a-z0-9]{20,}|\bpypi-[a-z0-9_-]{20,}|\beyj[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\b|\bglpat-[a-z0-9_-]{20,}|\bhf_[a-z0-9]{30,}|\bsg\.(?=[a-z0-9_-]*[0-9])[a-z0-9_-]{20,}\.[a-z0-9_-]{30,}`;

const SECRET_LIKE = new RegExp(
  String.raw`(?:\bbearer\s+[a-z0-9._~+/=-]{16,}|${URL_USERINFO}|` +
    String.raw`(?:(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:access|api|secret)[_-]?key)["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}|` +
    String.raw`\b(?:ak|sk)["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}|` +
    String.raw`(?<![a-z0-9_])(?:ak|sk)[-_=:][a-z0-9_=-]{10,}|` +
    `(?:${PROVIDER_TOKEN})|` +
    String.raw`(?:password|secret)["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}|` +
    String.raw`-{3,}\s*BEGIN (?:[A-Z]+ )?PRIVATE KEY[\s\S]*?(?:-{3,}\s*END (?:[A-Z]+ )?PRIVATE KEY-{3,}|$)|` +
    // A quoted header name is code (`'x-api-key': resolvedProviderKey`): no quote may stand between the name and the colon.
    String.raw`(?<![A-Za-z0-9])x-[a-z0-9-]*(?:key|token|secret)\s*:\s*[a-z]{16,}${VALUE_END}|` +
    // A camel-case label (`botToken`, `maxToken`) carries a value only when quoted: unquoted it is code (`maxToken: 200000`).
    String.raw`(?:(?<![A-Za-z0-9])token["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}|[A-Za-z0-9]token["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}))`,
  'gi',
);
// The unquoted value of the same key, token and password labels as SECRET_LIKE. `isUnquotedValue` drops the code runs.
const SECRET_LIKE_UNQUOTED = new RegExp(
  String.raw`(?:(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:access|api|secret)[_-]?key|\b(?:ak|sk)|(?:password|secret)|(?<![A-Za-z0-9])token)["']?\s*${ASSIGNMENT}\s*${UNQUOTED_RUN}`,
  'gi',
);

// A `:` before a home root starts a list element (`PATH=$PATH:/home/x`); URLs are masked before this rule. A UNC path needs
// a server and a share (two or more characters, or a letter and `$` such as `c$`), after a single backslash, so a regex source such as `'\\btoken\\b'`
// is not one.
const LOCAL_PATH_SURFACE = new RegExp(
  String.raw`(?:(?<![:/A-Za-z0-9])(?:/(?:${LOCAL_ROOTS})/(?:${TOKEN_RUN}+)?|[A-Za-z]:[\\/](?:${TOKEN_RUN}+)?|\\\\[A-Za-z0-9_.-]{2,}\\(?!\\)(?:[A-Za-z0-9_.-]{2}|[A-Za-z]\$)${TOKEN_RUN}*)|(?<=:)/(?:home|Users|root)/(?:${TOKEN_RUN}+)?)`,
  'gi',
);
const MULTI_SLASH_LOCAL_PATH = new RegExp(
  String.raw`(?<![:/A-Za-z0-9])(?:/{2,})(?:${LOCAL_ROOTS})/(?:${TOKEN_RUN}+)?`,
  'gi',
);
// An explicit `file:` or `path:` locator names a local path after one or more slashes or backslashes, whatever its root.
const EXPLICIT_LOCAL_PATH = new RegExp(String.raw`(?<![A-Za-z0-9_])(?:file|path):[\\/]+(?:${LOCAL_ROOTS})[\\/]`, 'gi');
const REMOTE_LOCATION = /\b(?:https?|file|s3|gs|tos|hdfs):\/\//gi;
// A home path starts a path, so `/Users/` inside a repository path (`src/models/Users/x.ts`, `/api/Users/42`) is not one.
const CATEGORIZED_LOCAL_PATH = /(?<![A-Za-z0-9_.-])\/Users\//g;
const HTTP_URL = new RegExp(String.raw`\bhttps?://${TOKEN_RUN}+`, 'gi');
const EXPLICIT_PATH_PREFIX_AT_END = /(?<![\w:])path:[\\/]$/i;

// The ordered rules. Each reads the masked text (local paths) or the raw text. A rule without a `subject` reads the raw text.
// A rule with an `accept` hook keeps a match only when the hook returns true.
const CATEGORIZED_RULES = [
  { pattern: CATEGORIZED_LOCAL_PATH, category: CATEGORY_LOCAL_PATH, reason: 'absolute home-directory path', subject: 'masked' },
  { pattern: new RegExp(String.raw`\b${HTTP_STATUS_EXCLUSION}${LABEL}${CONNECTOR}(?:${SHAPE_VALUE_TOKEN}|${OPAQUE_VALUE_RUN})`, 'gi'), category: CATEGORY_CREDENTIAL_LABEL, reason: 'credential label carrying a shaped value' },
  { pattern: new RegExp(String.raw`\b${LABEL}${CONNECTOR}${QUOTED_SECRET_VALUE}`, 'gi'), category: CATEGORY_CREDENTIAL_LABEL, reason: 'credential label carrying a quoted value' },
  // A copula before a backtick value names the value when the value is a credential (`isBacktickValue`). Without the
  // copula a backtick is prose (a Markdown cell), which the rule above does not read.
  { pattern: new RegExp(String.raw`\b${LABEL}\s+(?:is\s+set\s+to|is|set\s+to)\s*(?=\x60[^\x60\s]*[0-9])\x60(?![^\x60\s]*\$\{)(?<tick>[^\x60\s]+)\x60`, 'gi'), category: CATEGORY_CREDENTIAL_LABEL, reason: 'credential label carrying a quoted value', accept: (match) => isBacktickValue(match.groups.tick) },
  { pattern: /\bAuthorization["']?\s*[:=]/gi, category: CATEGORY_CREDENTIAL, reason: 'authorization header/assignment shape' },
  { pattern: /[Bb]asic\s+(?=[A-Za-z0-9+/=]*[a-z])(?=[A-Za-z0-9+/=]*[A-Z])[A-Za-z0-9+/=]{16,}/g, category: CATEGORY_CREDENTIAL, reason: 'basic-auth credential value' },
  { pattern: new RegExp(String.raw`\b${LABEL}["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}`, 'gi'), category: CATEGORY_CREDENTIAL, reason: 'credential-word assignment shape' },
  { pattern: new RegExp(String.raw`\b${LABEL}["']?\s*${ASSIGNMENT}\s*${UNQUOTED_RUN}`, 'gi'), category: CATEGORY_CREDENTIAL, reason: 'credential-word assignment shape', accept: isUnquotedValue },
  { pattern: /\bBearer\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: 'bearer auth scheme word' },
  { pattern: /\bpassword\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: 'password word' },
  { pattern: /\bsecret\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: 'secret word' },
];

const SHAPE_RULES = [
  { pattern: SECRET_LIKE, category: CATEGORY_CREDENTIAL, reason: 'credential-like value shape' },
  { pattern: SECRET_LIKE_UNQUOTED, category: CATEGORY_CREDENTIAL, reason: 'credential-like value shape', accept: isUnquotedValue },
  // An env line (`NAME=value`, optionally after `export`) whose value is a letter run of 16 characters or more.
  // The uppercase name at the start of a line is what makes it env syntax; `const NAME=...` is code. The name must carry a
  // credential word (KEY, TOKEN, SECRET, PASS, PWD, CREDENTIAL): `NODE_ENV=productionenvironment` is configuration.
  { pattern: new RegExp(String.raw`^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL)[A-Z0-9_]*=[A-Za-z]{16,}${VALUE_END}`, 'gm'), category: CATEGORY_CREDENTIAL, reason: 'credential-like value shape' },
  { pattern: LOCAL_PATH_SURFACE, category: CATEGORY_LOCAL_PATH, reason: 'local filesystem path', subject: 'masked' },
  { pattern: MULTI_SLASH_LOCAL_PATH, category: CATEGORY_LOCAL_PATH, reason: 'local filesystem path', subject: 'masked' },
  { pattern: EXPLICIT_LOCAL_PATH, category: CATEGORY_LOCAL_PATH, reason: 'file or path: local location', subject: 'masked' },
  { pattern: REMOTE_LOCATION, category: CATEGORY_REMOTE_LOCATION, reason: 'raw remote location URL' },
];

/**
 * Blanks ordinary http(s) URLs (same length) so the local-path rules do not read URL syntax as a path. A URL that
 * follows an explicit `path:` locator is kept: the locator owns the path it introduces.
 */
function maskHttpUrlPaths(text) {
  return text.replace(HTTP_URL, (match, offset) => {
    if (EXPLICIT_PATH_PREFIX_AT_END.test(text.slice(0, offset))) return match;
    return ' '.repeat(match.length);
  });
}

export function compileExpressions(name, expressions, flags) {
  return expressions.map((expression, index) => {
    if (typeof expression !== 'string' || expression === '') {
      throw new TypeError(`${name}[${index}] must be a non-empty regular expression string`);
    }
    try {
      return new RegExp(expression, flags);
    } catch {
      throw new TypeError(`${name}[${index}] is not a valid regular expression`);
    }
  });
}

// A URL the caller allows (a private documentation link) is blanked before any rule runs, so no rule reads it.
function blankAllowedUrls(text, allowed) {
  if (allowed.length === 0) return text;
  return text.replace(HTTP_URL, (match) => (allowed.some((pattern) => pattern.test(match)) ? ' '.repeat(match.length) : match));
}

/**
 * Recognizes private-looking text within the named categories.
 *
 * Returns the hits in rule order (categorized rules, then shape detectors): one hit per
 * category per overlapping span, as `{ category, reason, index, length }`. The matched text is not returned. An empty
 * array means no hit in the requested categories.
 *
 * @param {string} text
 * @param {Set<string>} [categories=ALL_CATEGORIES]
 * @param {{ orgMarkers?: string[], allowedUrls?: string[], privatePaths?: string[] }} [options] organization-marker,
 *   allowed URL and private path expressions (all default: none). A private path is a local_path hit.
 */
export function classifyPrivateText(text, categories = ALL_CATEGORIES, { orgMarkers = [], allowedUrls = [], privatePaths = [] } = {}) {
  const raw = typeof text === 'string' ? text : '';
  const value = blankAllowedUrls(raw, compileExpressions('allowedUrls', allowedUrls, 'i'));
  if (value === '') return [];
  const masked = maskHttpUrlPaths(value);
  const orgRules = compileExpressions('orgMarkers', orgMarkers, 'gi').map((pattern) => ({
    pattern,
    category: CATEGORY_ORG_MARKER,
    reason: 'organization marker',
  }));
  const pathRules = compileExpressions('privatePaths', privatePaths, 'gi').map((pattern) => ({
    pattern,
    category: CATEGORY_LOCAL_PATH,
    reason: 'configured private path',
    subject: 'raw',
  }));
  const hits = [];
  const record = (category, reason, index, length) => {
    const overlaps = hits.some(
      (hit) => hit.category === category && index < hit.index + hit.length && hit.index < index + length,
    );
    if (!overlaps) hits.push({ category, reason, index, length });
  };
  const scan = (rule) => {
    if (!categories.has(rule.category)) return;
    const subject = rule.subject === 'masked' ? masked : value;
    const pattern = rule.pattern.global ? rule.pattern : new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
    for (const match of subject.matchAll(pattern)) {
      if (rule.accept && !rule.accept(match)) continue;
      record(rule.category, rule.reason, match.index, match[0].length);
    }
  };
  // Local paths come first among the categorized rules; the organization markers follow them, as the rule order pins.
  CATEGORIZED_RULES.slice(0, 1).forEach(scan);
  pathRules.forEach(scan);
  orgRules.forEach(scan);
  CATEGORIZED_RULES.slice(1).forEach(scan);
  SHAPE_RULES.forEach(scan);
  return hits;
}
