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
// A number of at most five digits is a count or a code, not a credential value (`token = 0`).
const SHORT_NUMBER_VALUE = String.raw`(?![0-9]{1,5}(?![A-Za-z0-9._~+/=-]))`;
// The value an assignment label carries. A quoted literal without a space is a value. So is an unquoted run that is not a
// short number (at most five digits), not an identifier chain (`res.v2.next`) and not a call (`md5(input)`), when the run
// has a digit, a base64-only character or one of `!@#%^&*`. A bare word after the label (`token: string;`, `const token =
// getToken();`) is code, not a credential, so it is not matched here. A value is the whole run: a run character or a `(`
// after it means the run is something else.
const VALUE_RUN = String.raw`[^\s\x60'"<>(){}\[\];,]`;
const VALUE_END = String.raw`(?!${VALUE_RUN})(?!\()`;
// A chain of identifiers starts with a letter run (`res.v2.next`); a provider token starts with digits (`ya29.a0AfH6...`).
// A chain that ends in two digits (`john.Smith99`) is a value; one digit is a code suffix (`req.body.password2`, `AUTH_SECRET_1`).
const IDENTIFIER_CHAIN = String.raw`(?![A-Za-z]+(?:\.[A-Za-z_][A-Za-z0-9_]*)+(?<![0-9]{2})${VALUE_END})`;
// A value that starts with an operator or a placeholder is code (`&str`, `&&str`, `&cfg.Password`, `*default`, `!!process.env.X`,
// `$1`, `%s`). A `!` before a run with a digit is a value (`!Passw0rd`). A `?.` member access is code (`config?.s3Secret`) when
// letters and dots come before it. A value that ends with `!` or `?` is a non-null or optional marker: a letter run or a dotted
// chain that ends in one is code (`String!`, `pwd!!`, `process.env.JWT_SECRET!`). A password with a digit may end in one
// (`Summer2024!`).
const CODE_IDENT = String.raw`[A-Za-z_$][A-Za-z0-9_$]*`;
const CODE_OPERATOR = String.raw`(?:[&*]+|!{1,2}(?=(?:(?!${VALUE_RUN}*[0-9])|${VALUE_RUN}*\.)))\$?(?:${CODE_IDENT}(?:(?:!?\??\.|::)${CODE_IDENT})*)?-?${VALUE_END}`;
const CODE_MEMBER = String.raw`[A-Za-z_$][A-Za-z_$]*(?:(?:!?\.|::)${CODE_IDENT})*\?\.${CODE_IDENT}(?:(?:!?\??\.|::)${CODE_IDENT})*${VALUE_END}`;
const CODE_MARK = String.raw`(?:[A-Za-z_$-]+|${CODE_IDENT}(?:(?:!?\??\.|::)${CODE_IDENT})+)[!?]+${VALUE_END}`;
const CODE_VALUE_START = String.raw`(?!${CODE_OPERATOR}|\$[0-9]+${VALUE_END}|%[a-zA-Z]${VALUE_END}|${CODE_MEMBER}|${CODE_MARK})`;
const SPECIAL_VALUE = String.raw`${CODE_VALUE_START}(?=${VALUE_RUN}*[0-9!@#%^&*])${VALUE_RUN}+${VALUE_END}`;
const UNQUOTED_SECRET_VALUE = String.raw`${SHORT_NUMBER_VALUE}${IDENTIFIER_CHAIN}(?:${SHAPE_VALUE_TOKEN}${VALUE_END}|${SPECIAL_VALUE})`;
const ASSIGNED_SECRET_VALUE = String.raw`(?:${QUOTED_SECRET_VALUE}|${BACKTICK_SECRET_VALUE}|${UNQUOTED_SECRET_VALUE})`;

// URL userinfo (`scheme://user:secret@host`), anchored at the start of a scheme run (RFC 3986 section 3.1).
const URL_USERINFO = String.raw`(?<![a-z0-9+.-])(?:(?:(?<=\w)[a-z][a-z0-9]*|[0-9][a-z0-9]*)?[+.-]+(?:[0-9][a-z0-9]*[+.-]+)*)?\b[a-z][a-z0-9+.-]*://[^/\s:@\x60'"<>]+:[^/\s@\x60'"<>]+@[^\s\x60'"<>]*`;

// Provider-issued token shapes: the issuer prefix makes them recognizable without a label. A SendGrid key (`SG.` and two
// segments: the first of 20 characters or more with a digit, then one of 30 or more (a real key has 22 and 43).
const PROVIDER_TOKEN = String.raw`\bgh[pousr]_[a-z0-9]{16,}\b|\bgithub_pat_[a-z0-9_]{20,}|\b(?:akia|asia)[a-z0-9]{16}\b|\bxox[baprs]-[a-z0-9-]{10,}|\baiza[a-z0-9_-]{20,}|\b(?:sk|rk)_(?:live|test)_[a-z0-9]{12,}|\bsk-(?:proj|svcacct|admin)-[a-z0-9_-]{20,}|\bsk-ant-[a-z0-9_-]{20,}|\bnpm_[a-z0-9]{20,}|\bpypi-[a-z0-9_-]{20,}|\beyj[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\b|\bglpat-[a-z0-9_-]{20,}|\bhf_[a-z0-9]{30,}|\bsg\.(?=[a-z0-9_-]*[0-9])[a-z0-9_-]{20,}\.[a-z0-9_-]{30,}`;

const SECRET_LIKE = new RegExp(
  String.raw`(?:\bbearer\s+[a-z0-9._~+/=-]{16,}|${URL_USERINFO}|` +
    String.raw`(?:(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:access|api|secret)[_-]?key)["']?\s*[=:]\s*${ASSIGNED_SECRET_VALUE}|` +
    String.raw`\b(?:ak|sk)["']?\s*[=:]\s*${ASSIGNED_SECRET_VALUE}|` +
    String.raw`(?<![a-z0-9_])(?:ak|sk)[-_=:][a-z0-9_=-]{10,}|` +
    `(?:${PROVIDER_TOKEN})|` +
    String.raw`(?:password|secret)["']?\s*[=:]\s*${ASSIGNED_SECRET_VALUE}|` +
    String.raw`-{3,}\s*BEGIN (?:[A-Z]+ )?PRIVATE KEY[\s\S]*?(?:-{3,}\s*END (?:[A-Z]+ )?PRIVATE KEY-{3,}|$)|` +
    // A quoted header name is code (`'x-api-key': resolvedProviderKey`): no quote may stand between the name and the colon.
    String.raw`(?<![A-Za-z0-9])x-[a-z0-9-]*(?:key|token|secret)\s*:\s*[a-z]{16,}${VALUE_END}|` +
    // A camel-case label (`botToken`, `maxToken`) carries a value only when quoted: unquoted it is code (`maxToken: 200000`).
    String.raw`(?:(?<![A-Za-z0-9])token["']?\s*[=:]\s*${ASSIGNED_SECRET_VALUE}|[A-Za-z0-9]token["']?\s*[=:]\s*${ASSIGNED_QUOTED_VALUE}))`,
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
const CATEGORIZED_RULES = [
  { pattern: CATEGORIZED_LOCAL_PATH, category: CATEGORY_LOCAL_PATH, reason: 'absolute home-directory path', subject: 'masked' },
  { pattern: new RegExp(String.raw`\b${HTTP_STATUS_EXCLUSION}${LABEL}${CONNECTOR}(?:${SHAPE_VALUE_TOKEN}|${OPAQUE_VALUE_RUN})`, 'gi'), category: CATEGORY_CREDENTIAL_LABEL, reason: 'credential label carrying a shaped value' },
  { pattern: new RegExp(String.raw`\b${LABEL}${CONNECTOR}${QUOTED_SECRET_VALUE}`, 'gi'), category: CATEGORY_CREDENTIAL_LABEL, reason: 'credential label carrying a quoted value' },
  // A copula before a backtick value names the value when the value has a digit (`the password is `Summer2024!``). Without the
  // copula a backtick is prose (a Markdown cell), which the rule above does not read.
  { pattern: new RegExp(String.raw`\b${LABEL}\s+(?:is|set\s+to)\s*(?=\x60[^\x60\s]*[0-9])${BACKTICK_SECRET_VALUE}`, 'gi'), category: CATEGORY_CREDENTIAL_LABEL, reason: 'credential label carrying a quoted value' },
  { pattern: /\bAuthorization["']?\s*[:=]/gi, category: CATEGORY_CREDENTIAL, reason: 'authorization header/assignment shape' },
  { pattern: /[Bb]asic\s+(?=[A-Za-z0-9+/=]*[a-z])(?=[A-Za-z0-9+/=]*[A-Z])[A-Za-z0-9+/=]{16,}/g, category: CATEGORY_CREDENTIAL, reason: 'basic-auth credential value' },
  { pattern: new RegExp(String.raw`\b${LABEL}["']?\s*[:=]\s*${ASSIGNED_SECRET_VALUE}`, 'gi'), category: CATEGORY_CREDENTIAL, reason: 'credential-word assignment shape' },
  { pattern: /\bBearer\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: 'bearer auth scheme word' },
  { pattern: /\bpassword\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: 'password word' },
  { pattern: /\bsecret\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: 'secret word' },
];

const SHAPE_RULES = [
  { pattern: SECRET_LIKE, category: CATEGORY_CREDENTIAL, reason: 'credential-like value shape' },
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
 * @param {{ orgMarkers?: string[], allowedUrls?: string[] }} [options] organization-marker expressions and allowed URL
 *   expressions (both default: none)
 */
export function classifyPrivateText(text, categories = ALL_CATEGORIES, { orgMarkers = [], allowedUrls = [] } = {}) {
  const raw = typeof text === 'string' ? text : '';
  const value = blankAllowedUrls(raw, compileExpressions('allowedUrls', allowedUrls, 'i'));
  if (value === '') return [];
  const masked = maskHttpUrlPaths(value);
  const orgRules = compileExpressions('orgMarkers', orgMarkers, 'gi').map((pattern) => ({
    pattern,
    category: CATEGORY_ORG_MARKER,
    reason: 'organization marker',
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
      record(rule.category, rule.reason, match.index, match[0].length);
    }
  };
  // Local paths come first among the categorized rules; the organization markers follow them, as the rule order pins.
  CATEGORIZED_RULES.slice(0, 1).forEach(scan);
  orgRules.forEach(scan);
  CATEGORIZED_RULES.slice(1).forEach(scan);
  SHAPE_RULES.forEach(scan);
  return hits;
}
