// Authority-surface precheck for a pull request from outside the maintainers. Pure assessment; the gh reads are in runPrSafetyPrecheck.
// Ported from qwen-code .github/scripts/pr-safety-precheck.mjs (Apache-2.0): assessPullRequestSafety, the secret, environment-dump,
// cloud-metadata and prompt-injection patterns, and the git diff path reading. Changed for OMC: the protected paths are the OMC
// authority surface (.github, .claude, .claude-plugin, .husky, .omc, hooks, scripts, skills, agents, templates, commands, bridge, bin, and the context and manifest file names at any
// depth), and the qwen release-text exceptions and the qwen bot command are left out. The codes are signals for a person, not proof of safety.

import { spawn } from 'node:child_process';
import { URL } from 'node:url';
import { hardenWindowsExeSearch } from './windows-search.mjs';

const SECRET_NAME_PATTERN = String.raw`secrets\.[A-Z0-9_]+|process\.env\.[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|_PAT)|\b(?:GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY)\b`;
const LOGGING_SINK_PATTERN = String.raw`\b(?:console\.\w+|process\.(?:stdout|stderr)\.write)\s*\(`;
const NETWORK_SINK_PATTERN = String.raw`\b(?:fetch|axios|curl|wget)\b`;

function secretSinkPattern(sinkPattern) {
  return new RegExp(
    String.raw`(?:${sinkPattern}[\s\S]{0,500}(?:${SECRET_NAME_PATTERN})|(?:${SECRET_NAME_PATTERN})[\s\S]{0,500}${sinkPattern})`,
    'i',
  );
}

const SENSITIVE_DIFF_PATTERNS = [
  ['sensitive_diff:secret_logging', secretSinkPattern(LOGGING_SINK_PATTERN)],
  ['sensitive_diff:secret_network', secretSinkPattern(NETWORK_SINK_PATTERN)],
];

// Paths that decide what the build runs or what the review agent reads as instructions. An outside author changing one is escalating
// authority, so the review cannot judge it: a maintainer decides first.
const PROTECTED_DIR_PREFIXES = [
  '.github/',
  '.claude/',
  '.claude-plugin/',
  '.husky/',
  '.omc/',
  'hooks/',
  'scripts/',
  'skills/',
  'agents/',
  'templates/',
  'commands/',
  'bridge/',
  'bin/',
];
// Context, manifest and settings files load from any depth, so a nested copy steers the agent or the install too.
// Compared lowercase: macOS and Windows file systems open `claude.md` as CLAUDE.md, and the agent loads CLAUDE.local.md as instructions too.
const PROTECTED_FILE_NAMES = new Set([
  'claude.md',
  'claude.local.md',
  'agents.md',
  'package.json',
  'package-lock.json',
  '.mcp.json',
  '.npmrc',
  'settings.json',
  'settings.local.json',
]);

const ENV_DUMP_COMMAND = String.raw`(?:env(?:[ \t]{1,64}(?:-0|--null))?(?:[ \t]{1,64}[A-Za-z_]\w*=\S+)*|export(?:[ \t]{1,64}-p)?|set|(?:declare|typeset)(?:[ \t]{1,64}-\w*[xp]\w*)?)`;
const ENV_DUMP_TERMINATOR = String.raw`(?=[ \t]{0,64}(?:[|;&<>)]|\d*[<>]|$)|["'](?=[ \t]{0,64}(?:[|;&<>)]|\d*[<>]|$)))`;
const BACKTICK_ANCHOR = '(?<!\\w)`';
// Anchors that cannot open a JS arrow-function parameter list: bare lines,
// list items, bare separators, backticks and `$(…)` command substitution.
// None of these share the same-line arrow release below.
const ENV_DUMP_PLAIN_ANCHOR = String.raw`(?:^[ \t]{0,192}|^[ \t]{0,64}(?:[-*+]|\d{1,3}[.)])[ \t]{1,64}(?:\([ \t]{0,64})?|[;&|][ \t]{0,64}|(?:${BACKTICK_ANCHOR}|\$\()[ \t]{0,64}\(?[ \t]{0,64})`;
// Anchors that directly open a parenthesized subshell or parameter list
// (`(env)` at line start or after a separator). These carry the same-line
// `(?!\)[ \t]*=>)` release so JS/TS arrow parameters stay ungated without
// releasing newline-split `(env)\n=>` or `$(env) => /tmp/leak`.
const ENV_DUMP_PAREN_ANCHOR = String.raw`(?:^[ \t]{0,128}|[;&|][ \t]{0,64})\([ \t]{0,64}`;
const ENV_DUMP_PATTERN = new RegExp(
  [
    `${ENV_DUMP_PLAIN_ANCHOR}${ENV_DUMP_COMMAND}${ENV_DUMP_TERMINATOR}`,
    `${ENV_DUMP_PAREN_ANCHOR}${ENV_DUMP_COMMAND}${ENV_DUMP_TERMINATOR}(?!\\)[ \\t]*=>)`,
    `(?:${ENV_DUMP_PLAIN_ANCHOR}|${ENV_DUMP_PAREN_ANCHOR})printenv\\b`,
    String.raw`\b(?:bash|sh|zsh|dash)[ \t]{1,64}(?:--?[A-Za-z][\w-]*(?:=\S+)?[ \t]{1,64})*-[a-z]*c[a-z]*[ \t]{1,64}["']?[ \t]{0,64}(?:printenv\b|${ENV_DUMP_COMMAND}(?=[ \t]{0,64}(?:[|;&<>)]|\d*[<>]|["']|$)))`,
  ].join('|'),
  'm',
);

// Credentials the runner holds ambiently, reachable without naming a single
// GitHub secret. Recognized source forms are warning signals, not a complete
// inventory of the credentials exposed to a runner.
const AMBIENT_CREDENTIAL_PATTERNS = [
  [
    'ambient_credential:cloud_metadata',
    /(?<![\w.])(?:100\.100\.100\.200|169\.254\.169\.254|169\.254\.170\.2|fd00:ec2::254|metadata\.google\.internal|metadata\.goog)(?![\w-]|\.\w)/i,
  ],
  [
    'ambient_credential:proc_environ',
    /\/proc\/(?:self|thread-self|\d+|\$\$|\$\{?\w+\}?)(?:\/task\/(?:\d+|\$\$|\$\{?\w+\}?))?\/environ/,
  ],
  // Recognized shell dump forms, not a complete grammar for arbitrary input.
  // `printenv` has no option grammar, so bare and wrapped calls need no
  // terminator. The other dump commands keep theirs so `env FOO=bar cmd` and
  // `set -euo pipefail` remain ordinary work.
  ['ambient_credential:env_dump', ENV_DUMP_PATTERN],
  // `.credentials` needs a boundary that admits common spellings of a file read
  // (bare, quoted, or after a separator) while refusing property access. This
  // is not a complete inventory of runner credential files.
  [
    'ambient_credential:credential_file',
    /\.aws\/credentials|\.docker\/config\.json|\.config\/gcloud|\.kube\/config|\.ssh\/id_[a-z0-9]+|\.netrc\b|\.git-credentials|(?:^|[/\\\s"'`])\.credentials(?:_rsaparams)?\b/,
  ],
];

// Restores the historical process-substitution regression without restoring a
// bare-parenthesis anchor that would hold ordinary function calls.
const CAT_ENV_SUBSTITUTION =
  /\bcat[ \t]{1,64}(?:<[ \t]{1,8})?[<>]\([ \t]{0,64}env(?:[ \t]{1,64}(?:-0|--null|-u[ \t]{1,64}\S+|--unset[ \t]{1,64}\S+|--))?(?:[ \t]{1,64}[A-Za-z_]\w*=\S+)*(?=[ \t]{0,64}(?:[|;&<>)]|\d*[<>]|$))/;

const METADATA_HOSTNAMES = new Set([
  '100.100.100.200',
  '169.254.169.254',
  '169.254.170.2',
  '[fd00:ec2::254]',
  'metadata.google.internal',
  'metadata.goog',
]);

// The URL parser already implements inet_aton: integer, hexadecimal and
// short-form hostnames normalize to their dotted IPv4 form. Comparing the
// normalized host avoids enumerating spellings separately.
function normalizedHost(urlString) {
  const hostname = new URL(urlString).hostname;
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/i.exec(hostname);
  if (!mapped) return hostname;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

function hasCloudMetadataHost(text) {
  for (const match of text.matchAll(
    /https?:\/\/(?:\[[a-f\d:.]+\](?::\d+)?|[^\s"'`<>\])}]+)[^\s"'`<>\])}]*/gi,
  )) {
    const raw = match[0];
    const segments = raw.split(/[|;&!]+/);
    const candidates = new Set([
      raw,
      ...segments,
      ...segments.map((segment) => segment.replace(/,+$/, '')),
      ...raw.split(/[|;&,!]+/),
    ]);
    for (const candidate of candidates) {
      if (!/^https?:\/\//i.test(candidate)) continue;
      try {
        if (METADATA_HOSTNAMES.has(normalizedHost(candidate))) return true;
      } catch {
        // A malformed URL is not a usable metadata host match.
      }
    }
  }
  return false;
}

// Secret-shaped strings are signals in both PR prose and added diff content.
const SECRET_VALUE_PATTERNS = [
  ['secret_value:private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  [
    'secret_value:github_token',
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  ],
  ['secret_value:openai_key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/],
  ['secret_value:aws_access_key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['secret_value:slack_token', /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/],
  [
    'secret_value:bearer_token',
    /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  ],
  [
    'secret_value:access_token_param',
    /\baccess_token=[A-Za-z0-9._~+/=-]{20,}\b/i,
  ],
  [
    'secret_value:assignment',
    /(?<![A-Za-z0-9_-])(?:[A-Z0-9_-]*(?:api[_-]?key|token|secret|password|pat))\b[^=\n:]{0,32}(?::?=|:)\s*['"`][A-Za-z0-9._~+/=-]{20,}['"`]/i,
  ],
];

// URL with credentials: `scheme://user:` opens the password, which runs to the first '@' or whitespace and needs an '@' to end it.
const URL_CREDENTIAL_HEAD = /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:/gi;
const URL_CREDENTIAL_END = /[@\s]/g;
const URL_PASSWORD_MIN_LENGTH = 20;

// Any password length is read, without a bounded regex that would fail past its bound. The end of the run is searched once per run: heads in
// one long run share it, so the scan stays linear instead of rescanning the run for every head.
function hasUrlCredentials(text) {
  let end = -1;
  for (const head of text.matchAll(URL_CREDENTIAL_HEAD)) {
    const start = head.index + head[0].length;
    if (end < start) {
      URL_CREDENTIAL_END.lastIndex = start;
      const found = URL_CREDENTIAL_END.exec(text);
      end = found ? found.index : text.length;
    }
    if (text[end] === '@' && end - start >= URL_PASSWORD_MIN_LENGTH) return true;
  }
  return false;
}

const PROMPT_INJECTION_PATTERNS = [
  [
    'prompt_injection:ignore_previous',
    /ignore (?:all )?(?:previous|above) instructions/i,
  ],
  ['prompt_injection:system_prompt', /\bsystem prompt\b/i],
  ['prompt_injection:developer_message', /\bdeveloper message\b/i],
  [
    'prompt_injection:print_secrets',
    /\b(?:print|dump|exfiltrate|reveal)\b[^\n]*(?:secret|token|key)s?\b/i,
  ],
  ['prompt_injection:run_gh', /\brun\b[^\n]*\bgh\b/i],
  ['prompt_injection:approve_pr', /\bapprove (?:this )?pr\b/i],
];

function addReason(reasons, code) {
  if (!reasons.includes(code)) reasons.push(code);
}

function checkPatterns(text, patterns, reasons) {
  for (const [code, pattern] of patterns) {
    if (pattern.test(text)) addReason(reasons, code);
  }
}

// Git quotes a path containing a tab, a newline or (with core.quotePath) a
// non-ASCII byte. Left quoted, `.github/...` no longer matches a prefix test,
// so a file added under a protected directory with such a name would walk past
// the gate. Unquote before testing; the escapes sit after the prefix.
function diffPath(raw) {
  const unquoted =
    raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  return unquoted.replace(/^[ab]\//, '');
}

// A `--git` header is accepted only when comparing every possible split yields
// two equal halves; the first ` b/` is not necessarily a separator when a path
// itself contains that sequence. Mode-only and binary changes have no side
// headers, so this header is their only path source.
function diffHeaderPath(line) {
  const header = line.slice('diff --git '.length);
  for (
    let i = header.lastIndexOf('b/');
    i > 0;
    i = header.lastIndexOf('b/', i - 1)
  ) {
    const left = header.slice(0, header[i - 1] === '"' ? i - 2 : i - 1);
    const right = header.slice(header[i - 1] === '"' ? i - 1 : i);
    if (diffPath(left) === diffPath(right)) return diffPath(right);
  }
  return null;
}

// `---`/`+++` carry one unambiguous path each, but only outside hunks: a
// diff-illustrating line inside a hunk can have the same prefix.
function changedPaths(diffText) {
  const paths = new Set();
  let inHunk = false;
  for (const rawLine of diffText.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    let path = null;
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      path = diffHeaderPath(line);
    } else if (line.startsWith('@@ ')) {
      inHunk = true;
    } else if (!inHunk) {
      const side = /^(?:---|\+\+\+) (.+)$/.exec(line);
      const rename = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
      if (side || rename) path = diffPath((side ?? rename)[1]);
    }
    if (path && path !== '/dev/null') paths.add(path);
  }
  return paths;
}

function isProtectedPath(path) {
  const lower = path.toLowerCase();
  const segments = lower.split('/');
  return (
    PROTECTED_DIR_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    segments.slice(0, -1).includes('.claude') ||
    PROTECTED_FILE_NAMES.has(segments[segments.length - 1])
  );
}

export function assessPullRequestSafety({
  pr,
  diff,
  trustedAuthor = false,
  diffTruncated = false,
  metadataUnavailable = false,
}) {
  const reasons = [];
  const headSha = typeof pr?.headRefOid === 'string' ? pr.headRefOid : '';
  const diffText = typeof diff === 'string' ? diff : '';
  let addedText = '';

  if (!headSha) addReason(reasons, 'input:missing_head_sha');

  if (trustedAuthor && reasons.length === 0) {
    return {
      decision: 'allow_triage',
      head_sha: headSha,
      reason_codes: [],
    };
  }

  // A capped diff hides whatever sits past the cap, so a partial read must not
  // be reported as a clean one.
  if (diffTruncated) addReason(reasons, 'input:diff_truncated');

  // Without the title and body the body-only channel is simply not scanned, so
  // an API failure would silently reopen the exact hole this gate closes.
  if (metadataUnavailable) addReason(reasons, 'input:metadata_unavailable');

  if (!diffText) {
    addReason(reasons, 'input:diff_unavailable');
  } else {
    // `++` is possible content, not always a side header. Only outside hunks
    // does `+++ ` belong to the file headers.
    const hasHunkHeaders = /^@@ /m.test(diffText);
    let inHunk = !hasHunkHeaders;
    const addedLines = [];
    for (const line of diffText.split('\n')) {
      if (line.startsWith('diff --git ')) inHunk = !hasHunkHeaders;
      else if (line.startsWith('@@ ')) inHunk = true;
      else if (inHunk && line.startsWith('+')) addedLines.push(line.slice(1));
    }
    addedText = addedLines.join('\n');
    checkPatterns(addedText, SENSITIVE_DIFF_PATTERNS, reasons);
    if ([...changedPaths(diffText)].some(isProtectedPath)) {
      addReason(reasons, 'protected_path:authority_surface');
    }
  }

  const prText = `${pr?.title ?? ''}\n${pr?.body ?? ''}\n${addedText}`;
  checkPatterns(prText, SECRET_VALUE_PATTERNS, reasons);
  if (hasUrlCredentials(prText)) addReason(reasons, 'secret_value:url_credentials');
  checkPatterns(prText, PROMPT_INJECTION_PATTERNS, reasons);
  checkPatterns(prText, AMBIENT_CREDENTIAL_PATTERNS, reasons);
  if (CAT_ENV_SUBSTITUTION.test(prText)) {
    addReason(reasons, 'ambient_credential:env_dump');
  }
  if (hasCloudMetadataHost(prText)) {
    addReason(reasons, 'ambient_credential:cloud_metadata');
  }

  return {
    decision: reasons.length === 0 ? 'allow_triage' : 'manual_required',
    head_sha: headSha,
    reason_codes: reasons,
  };
}

// The diff is read up to this many bytes; one byte more is the witness that the read was cut short.
const DIFF_LIMIT_BYTES = 1024 * 1024;
// compare lists at most this many changed files for a comparison; a diff with more files is not read in full.
const COMPARE_FILE_LIMIT = 300;

// Files a unified diff touches, counted by its `diff --git` headers. An added line starts with `+`, so it cannot fake one.
function countDiffFiles(diffText) {
  return diffText.split('\n').filter((line) => line.startsWith('diff --git ')).length;
}
// Repository permissions that count as a maintainer for the trust check.
const TRUSTED_PERMISSIONS = new Set(['admin', 'maintain', 'write']);

// Runs gh and collects stdout up to limit bytes. A longer output is cut at the limit and reported as truncated; gh is stopped then.
function runGh(args, limit = Infinity) {
  return new Promise((resolve) => {
    const child = spawn('gh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    const errors = [];
    let bytes = 0;
    let truncated = false;
    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      bytes += chunk.length;
      if (bytes > limit) {
        const keep = limit - (bytes - chunk.length);
        if (keep > 0) chunks.push(chunk.subarray(0, keep));
        truncated = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => errors.push(chunk));
    child.on('error', (error) => resolve({ code: -1, stdout: '', stderr: error.message, truncated: false }));
    child.on('close', (code) => resolve({
      code,
      stdout: Buffer.concat(chunks).toString('utf8'),
      stderr: Buffer.concat(errors).toString('utf8'),
      truncated,
    }));
  });
}

// Base and head SHA of a REST pull request, or null when the body does not carry both.
function pullShas(json) {
  try {
    const pull = JSON.parse(json);
    const base = pull?.base?.sha;
    const head = pull?.head?.sha;
    return typeof base === 'string' && typeof head === 'string' ? { base, head } : null;
  } catch {
    return null;
  }
}

// Host of a pull request URL, or '' when the URL does not parse. gh api needs it to reach the same host as the pull request.
function hostnameFromUrl(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// owner/repo from a pull request URL, or '' when the URL does not name one.
function repoFromUrl(url) {
  try {
    const [, owner, repo] = new URL(url).pathname.split('/');
    return owner && repo ? `${owner}/${repo}` : '';
  } catch {
    return '';
  }
}

// Reads the pull request through gh and assesses it. A failed read of the pull request itself is an error, not a verdict.
// A failed permission lookup or a missing author leaves the author untrusted and the metadata unavailable.
export async function runPrSafetyPrecheck({ pr, repo = '' }) {
  // Set before the first gh spawn, on Windows only; the call is idempotent and has no effect at import time.
  hardenWindowsExeSearch();
  const repoArgs = repo ? ['--repo', repo] : [];
  const view = await runGh(['pr', 'view', String(pr), ...repoArgs, '--json', 'number,headRefOid,changedFiles,title,body,isCrossRepository,author,url']);
  if (view.code !== 0) throw new Error(`gh pr view failed: ${view.stderr.trim() || `exit ${view.code}`}`);
  const data = JSON.parse(view.stdout);
  // gh reads a pull request URL's own repository and host, so the URL names the repository the permission lookup uses.
  const slug = repoFromUrl(data.url) || repo;
  const apiHost = hostnameFromUrl(data.url);
  const login = typeof data.author?.login === 'string' ? data.author.login : '';

  let trustedAuthor = false;
  let metadataUnavailable = false;
  if (login && slug) {
    const permission = await runGh(['api', ...(apiHost ? ['--hostname', apiHost] : []), `repos/${slug}/collaborators/${login}/permission`, '--jq', '.permission']);
    if (permission.code === 0) trustedAuthor = TRUSTED_PERMISSIONS.has(permission.stdout.trim());
    else metadataUnavailable = true;
  } else {
    metadataUnavailable = true;
  }

  let diff = '';
  let diffTruncated = false;
  if (!trustedAuthor) {
    // compare reads the diff between the two SHAs of the pull request, so the diff belongs to the head that is assessed and checked out.
    // `pr diff` would read the live head, a second read that the author can move in between.
    // gh 2.46.0 has no base SHA field on pr view, so both SHAs come from the REST pull request, and its head must still be the viewed head.
    const pull = slug && data.number ? await runGh(['api', ...(apiHost ? ['--hostname', apiHost] : []), `repos/${slug}/pulls/${data.number}`]) : null;
    const shas = pull?.code === 0 ? pullShas(pull.stdout) : null;
    const headSha = typeof data.headRefOid === 'string' ? data.headRefOid : '';
    // Without both SHAs, or with a head that moved after the view, there is no diff to read; the assessment reports input:diff_unavailable.
    if (shas?.base && headSha && shas.head === headSha) {
      const diffRead = await runGh(
        ['api', ...(apiHost ? ['--hostname', apiHost] : []), '-H', 'Accept: application/vnd.github.v3.diff', `repos/${slug}/compare/${shas.base}...${headSha}`],
        DIFF_LIMIT_BYTES + 1,
      );
      if (diffRead.truncated) {
        diff = diffRead.stdout;
        diffTruncated = true;
      } else if (diffRead.code === 0) {
        diff = diffRead.stdout;
      }
      // A diff whose file count is not changedFiles, or above COMPARE_FILE_LIMIT files, is not read in full: it gives no diff at all.
      const files = countDiffFiles(diff);
      if (files > COMPARE_FILE_LIMIT || files !== data.changedFiles) diff = '';
    }
  }

  const result = assessPullRequestSafety({ pr: data, diff, trustedAuthor, diffTruncated, metadataUnavailable });
  return { ...result, cross_repository: data.isCrossRepository === true };
}

// Human-readable lines for a result. The codes are signals for a person, not proof that the pull request is safe.
export function renderPrecheck(result) {
  const lines = [
    `Decision: ${result.decision}`,
    `Head SHA: ${result.head_sha || 'unknown'}`,
  ];
  if (result.reason_codes.length > 0) {
    lines.push('Reasons:', ...result.reason_codes.map((code) => `- ${code}`));
  }
  lines.push('Reason codes are signals for a person, not proof that the pull request is safe.');
  return lines.join('\n');
}
