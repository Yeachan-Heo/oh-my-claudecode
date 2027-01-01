'use strict';
// Redaction of secrets in messages written by provider tools. Text that may come
// from outside (error messages, provider response bodies) passes through mask()
// before it reaches stdout, stderr or a log. Credential-looking values are
// replaced; labels such as "Bearer" or "sk-" stay so the message is still readable.
// Order matters: narrower patterns run before the generic long-token pattern.

const BEARER_PATTERN = [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'];
// These two go by the name before a value, not by the shape of the value.
const TOKEN_PARAMETER_PATTERN = [/((?:[?&;_]|^)token=)[^&\s"']{4,}/gi, '$1[REDACTED]'];
const JSON_CREDENTIAL_PATTERN = [/("(?:api_key|authorization|x-api-key|token|access_token|bearer)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"'];
const CREDENTIAL_SHAPE_PATTERNS = [
  BEARER_PATTERN,
  [/\b(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{12,}/g, '$1[REDACTED]'],
  // Stripe-style secret and restricted keys, live and test: the prefix, then 16 or more letters and digits.
  [/\b(sk_live_|sk_test_|rk_live_|rk_test_)[A-Za-z0-9]{16,}/g, '$1[REDACTED]'],
  [/\b(gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{10,}/g, '$1[REDACTED]'],
  [/\b(AIza)[0-9A-Za-z_-]{30,}/g, '$1[REDACTED]'],
  // `gsk_` also starts the functions of GTK's GSK library and `xai-` ordinary package names: a key has 20 letters and digits.
  [/\b(gsk_|xai-)[A-Za-z0-9]{20}[A-Za-z0-9_-]*/g, '$1[REDACTED]'],
  // AWS access key ids, permanent (AKIA) and temporary (ASIA).
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '$1[REDACTED]'],
  TOKEN_PARAMETER_PATTERN,
  JSON_CREDENTIAL_PATTERN,
  // PEM and OpenSSH private key blocks: from the BEGIN line to the END line, body included. Without an END line, the header and the key lines after it are masked when at least one key line follows; the first other line ends the block, so a header quoted in prose masks nothing after it. The newlines of a match are kept,
  // so a masked text keeps its line numbers. A JSON-escaped line break (\r\n or \n) and a quote after the last line also end a block. A body line is base64 with a JSON-escaped slash (\/) allowed; a short last line (1 to 15 characters, ending the text, the quote or a line break) is masked only when it ends with `=`, or holds a digit, `+`, `/`, or both upper and lower case letters.
  // The END search stops at the next BEGIN line, so each unclosed header costs time only up to that line and a text of many headers stays linear.
  [/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----(?:(?:(?!-----BEGIN )[\s\S])*?-----END \1-----|(?:(?:\r?\n|(?:\\r)?\\n)[ \t]*(?:(?:Proc-Type|DEK-Info):[^\r\n\\]*(?=[ \t\r]*(?:\r?\n|(?:\\r)?\\n|$|"))|(?=\r*(?:\r?\n|(?:\\r)?\\n|$|"))))*(?:\r?\n|(?:\\r)?\\n)[ \t]*(?:(?:[A-Za-z0-9+=]|\/|\\\/){16,}|(?=(?:[A-Za-z0-9+=]|\/|\\\/){0,14}=(?=[ \t\r]*(?:$|"|\r?\n|(?:\\r)?\\n))|(?:[A-Za-z0-9+=]|\/|\\\/){0,14}(?:[0-9+]|\/|\\\/)|[A-Za-z]{0,14}[a-z][A-Za-z]{0,14}[A-Z]|[A-Za-z]{0,14}[A-Z][A-Za-z]{0,14}[a-z])(?:[A-Za-z0-9+=]|\/|\\\/){1,15}(?=[ \t\r]*(?:$|"|\r?\n|(?:\\r)?\\n)))(?=[ \t\r]*(?:\r?\n|(?:\\r)?\\n|$|"))(?:(?:\r?\n|(?:\\r)?\\n)[ \t]*(?:(?:Proc-Type|DEK-Info):[^\r\n\\]*(?=[ \t\r]*(?:\r?\n|(?:\\r)?\\n|$|"))|(?:(?:[A-Za-z0-9+=]|\/|\\\/){16,}|(?=(?:[A-Za-z0-9+=]|\/|\\\/){0,14}=(?=[ \t\r]*(?:$|"|\r?\n|(?:\\r)?\\n))|(?:[A-Za-z0-9+=]|\/|\\\/){0,14}(?:[0-9+]|\/|\\\/)|[A-Za-z]{0,14}[a-z][A-Za-z]{0,14}[A-Z]|[A-Za-z]{0,14}[A-Z][A-Za-z]{0,14}[a-z])(?:[A-Za-z0-9+=]|\/|\\\/){1,15}(?=[ \t\r]*(?:$|"|\r?\n|(?:\\r)?\\n)))(?=[ \t\r]*(?:\r?\n|(?:\\r)?\\n|$|"))|(?=\r*(?:\r?\n|(?:\\r)?\\n|$|"))))*)/g, (block) => `[REDACTED]${'\n'.repeat(block.split('\n').length - 1)}`],
  // Provider keys have the form <hex>.<chars>. The whole key is masked, so no
  // tail after the dot is left behind; the hex part must not sit inside a longer word.
  [/(?<![\w=-])[0-9a-f]{24,}\.[A-Za-z0-9_-]{8,}(?![\w.])/g, '[REDACTED]'],
];

// Headers and credential parameters written inline (x-api-key:, api_key=, Authorization: with or without Bearer). The package text of the
// webchat leaves them out (advisor-input.cjs masks its own inline credentials): a code line such as `apiKey: string;` holds one.
const INLINE_CREDENTIAL_PATTERN = [/\b((?:x-api-key|api-key|api_key|apikey|authorization)\s*[:=]\s*(?:Bearer\s+)?)[^\s"']+/gi, '$1[REDACTED]'];
const SPECIFIC_SECRET_PATTERNS = [...CREDENTIAL_SHAPE_PATTERNS, INLINE_CREDENTIAL_PATTERN];

// The generic pattern: any run of 40 or more [A-Za-z0-9_=-] characters. It also matches commit SHAs and long identifiers, so text kept for later reading
// (maskSpecific) leaves it out.
const GENERIC_TOKEN_PATTERN = [/(?<![A-Za-z0-9_=-])[A-Za-z0-9_=-]{40,}(?![A-Za-z0-9_=-])/g, '[REDACTED]'];
const SECRET_PATTERNS = [...SPECIFIC_SECRET_PATTERNS, GENERIC_TOKEN_PATTERN];

const applyPatterns = (text, patterns) => {
  let s = String(text ?? '');
  for (const [re, replacement] of patterns) s = s.replace(re, replacement);
  return s;
};

// A GitHub installation token with a JWT (`ghs_<JWT>` or `ghs_<app id>_<JWT>`). The patterns above take its header only. So the payload and the
// signature are read from the original text, and what `maskText` leaves of them is masked after it: this only adds to what is masked. What stands
// before the token is not checked: it can be an escape (`\n`, `%2F`) that ends in a letter. The signature can be cut off at the end of a file. The
// limit on the header keeps the time linear. A `_` at the end of a part can be Markdown emphasis, so it stays. maskKeyShapes leaves this out: its
// caller has a mask of its own for the token.
const INSTALLATION_JWT_HEADER = /ghs_(?:\d+_)?eyJ[A-Za-z0-9_-]{10,500}\./g;
const JWT_START = /ghs_(?:\d+_)?eyJ/;
const TOKEN_RUN = /[A-Za-z0-9_-]*/y; // on its own, so that a run of any length needs no regex stack
function installationJwtParts(text) {
  const runAt = (index) => {
    TOKEN_RUN.lastIndex = index;
    return TOKEN_RUN.exec(text)[0];
  };
  const parts = new Set();
  for (const header of text.matchAll(INSTALLATION_JWT_HEADER)) {
    const start = header.index + header[0].length;
    const payload = runAt(start);
    if (payload.length < 10) continue;
    parts.add(payload);
    const end = start + payload.length;
    if (text[end] !== '.') continue;
    const signature = runAt(end + 1);
    const next = signature.search(JWT_START); // another token right behind this one
    parts.add(next < 0 ? signature : signature.slice(0, next));
  }
  parts.delete('');
  return [...parts].sort();
}
function maskWithInstallationJwts(text, maskText) {
  const original = String(text ?? '');
  const parts = installationJwtParts(original);
  const masked = maskText(original);
  if (parts.length === 0) return masked;
  // The patterns can mask the end of a part when it looks like another key, so the start of a part counts too. In sorted order the first part that
  // is not before `run` starts with it, if any does.
  const isPart = (run) => {
    let low = 0;
    for (let high = parts.length; low < high;) {
      const middle = (low + high) >>> 1;
      if (parts[middle] < run) low = middle + 1;
      else high = middle;
    }
    return low < parts.length && parts[low].startsWith(run);
  };
  const maskRun = (run) => {
    const prefix = /^ghs_(?:\d+_)?eyJ[A-Za-z0-9_-]{10}/.test(run) ? 'ghs_' : '';
    return prefix || (run.length >= 10 && isPart(run)) ? `${prefix}[REDACTED]${(/(?<!_)_+$/.exec(run) ?? [''])[0]}` : run;
  };
  // A run can hold the start of the next token, its header masked (`ghs_` at the end) or not.
  return masked.replace(/[A-Za-z0-9_-]+/g, (run) => (run.includes('ghs_') ? run.split(/(?=ghs_(?:(?:\d+_)?eyJ|$))/).map(maskRun).join('') : maskRun(run)));
}

function mask(text) {
  return maskWithInstallationJwts(text, (s) => applyPatterns(s, SECRET_PATTERNS));
}

// The credential patterns only: a known key shape is masked, a commit SHA or an identifier is not.
function maskSpecific(text) {
  return maskWithInstallationJwts(text, (s) => applyPatterns(s, SPECIFIC_SECRET_PATTERNS));
}

// The credential shapes without the inline headers and parameters (INLINE_CREDENTIAL_PATTERN).
function maskCredentialShapes(text) {
  return applyPatterns(text, CREDENTIAL_SHAPE_PATTERNS);
}

// The credential shapes without the bearer rule: a file masks only the Authorization header (advisor-input.cjs maskFileSecrets), not a bare `bearer <word>`.
const SHAPE_PATTERNS_EXCEPT_BEARER = CREDENTIAL_SHAPE_PATTERNS.filter((pattern) => pattern !== BEARER_PATTERN);
function maskCredentialShapesExceptBearer(text) {
  return applyPatterns(text, SHAPE_PATTERNS_EXCEPT_BEARER);
}

// Only values with the shape of a known key, for text that people write: `access_token===undefined` or `"token": "string"` there is no credential.
const NAMED_VALUE_PATTERNS = [BEARER_PATTERN, TOKEN_PARAMETER_PATTERN, JSON_CREDENTIAL_PATTERN];
const KEY_SHAPE_PATTERNS = CREDENTIAL_SHAPE_PATTERNS.filter((pattern) => !NAMED_VALUE_PATTERNS.includes(pattern));
function maskKeyShapes(text) {
  let s = String(text ?? '');
  for (const [re, replacement] of KEY_SHAPE_PATTERNS) {
    // The `_` at the end of a match can be Markdown emphasis, so it stays.
    s = s.replace(re, (match, head) => {
      const masked = typeof replacement === 'function' ? replacement(match) : replacement.replace('$1', () => head);
      return masked + (/(?<!_)_+$/.exec(match) ?? [''])[0];
    });
  }
  return s;
}

module.exports = { mask, maskSpecific, maskCredentialShapes, maskCredentialShapesExceptBearer, maskKeyShapes, maskWithInstallationJwts, SECRET_PATTERNS };
