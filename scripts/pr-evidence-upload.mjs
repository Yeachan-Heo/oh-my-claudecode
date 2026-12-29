#!/usr/bin/env node
/* global process, Buffer, fetch, FormData, Blob, URL, AbortSignal */
/**
 * Uploads evidence files (text logs, reviewed images) to a pull request as GitHub user attachments through the web session
 * of the owner, and prints one line per file: the attachment URL, the file name, the size in bytes and the content type.
 *
 *   OMC_PR_EVIDENCE_UPLOAD=1 OMC_GH_WEB_COOKIE_FILE=<cookie file> node scripts/pr-evidence-upload.mjs <pr-url> <file>... [--reviewed]
 *
 * Exit codes: 0 uploaded; 1 failed (usage, network, unexpected answer, no web session, a file outside the project and the OMC
 * state directory, a file under a dot directory of the project, a file that is not a regular file or is too large, an image whose content does not match its extension, text that is neither UTF-8 nor UTF-16 with a byte order mark, or holds NUL characters after decoding); 2 the switch is off; 3 an image was not marked --reviewed; 4 the
 * cookie file is readable by others than its owner.
 *
 * An off-record session (`omc: off-record`, the session of CLAUDE_CODE_SESSION_ID) sends nothing: both the upload and the probe
 * refuse it before the first request. As for `omc publish`, the marker of the session alone decides.
 *
 * A file must lie inside the project (the working directory) or the OMC state directory. Its real path is checked, so a symlink
 * whose target leaves both is refused. The extension of the real path must match the name given.
 *
 * The upload flow (the page, the policy, the storage host, the finish request) is not documented by GitHub. Its fields are read
 * from the answers as they are and checked for shape; scripts/pr-evidence-probe.mjs prints the field names of a live answer.
 * The calls to GitHub carry the page's fetch nonce and the Sec-Fetch headers of a same-origin request, and the session cookie follows
 * the Set-Cookie answers. Cookies go only to the GitHub origin of the PR. The storage host gets the bytes and no cookie. Stdout and
 * stderr never carry a cookie, a token or a form field value.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { maskSecrets } from './lib/jev-mask.mjs';
import { offRecordMarkerExists } from './lib/off-record-gate.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const SWITCH = 'OMC_PR_EVIDENCE_UPLOAD';
const COOKIE_FILE = 'OMC_GH_WEB_COOKIE_FILE';
const DEFAULT_BASE_URL = 'https://github.com';
const EXIT = { ok: 0, failed: 1, switchOff: 2, notReviewed: 3, cookieExposed: 4 };
const TEXT_TYPES = new Map([
  ['.txt', 'text/plain'],
  ['.log', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.json', 'application/json'],
]);
const IMAGE_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
]);
// The two forms GitHub gives an attachment: images are `assets/<id>`, text files are `files/<number>/<name>`
// (as in https://github.com/IPADS-SAI/Mobiinfer-Android/issues/436, which has both). The name is one path segment without
// white space or control characters, so the URL stays one field of the output line.
const ASSET_URL = /^https:\/\/github\.com\/user-attachments\/(?:assets\/[A-Za-z0-9-]+|files\/\d+\/[^/?#\s\p{Cc}]+)$/u;
const MAX_BYTES = 25 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const UTF16LE_BOM = [0xff, 0xfe];
const UTF16BE_BOM = [0xfe, 0xff];

class UploadFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  return new UploadFailure(code, message);
}

// An off-record session sends nothing out. The host sets CLAUDE_CODE_SESSION_ID in Bash.
function assertOnRecord(env) {
  if (offRecordMarkerExists(env.CLAUDE_CODE_SESSION_ID, env)) {
    throw fail(EXIT.failed, 'this session is off-record (marked with `omc: off-record`): nothing is sent to GitHub');
  }
}

// The PR path of `<base>/<owner>/<repo>/pull/<number>`. A URL on another origin is refused, so the cookie never leaves the host.
function pullPath(prUrl, base) {
  let url;
  try {
    url = new URL(prUrl);
  } catch {
    throw fail(EXIT.failed, 'the PR argument is not a URL');
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url.pathname);
  if (!match || url.origin !== base.origin || url.search || url.hash) {
    throw fail(EXIT.failed, 'the PR argument must be <github-url>/<owner>/<repo>/pull/<number>');
  }
  return `/${match[1]}/${match[2]}/pull/${match[3]}`;
}

function realPathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isInside(file, dir) {
  const rel = relative(dir, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// The name is a field of the output line: a control character in it (a tab, a newline) would split or forge a line.
// The message does not repeat the name.
function assertPrintableName(file) {
  if (/\p{Cc}/u.test(basename(file))) throw fail(EXIT.failed, 'a file name holds control characters: rename the file');
}

// A file may lie in the project or in the OMC state directory. Its real path decides, so a symlink whose target leaves both is
// refused. A dot directory of the project (credentials, tool config) is refused even when it lies inside the project.
// The cookie file is refused under any name: its identity is compared, so a link to it is refused too. The state directory is checked
// for dot directories as well. The real path is returned: it is the file that is read.
function assertLocation(file, { project, stateRoot, cookieId }) {
  const name = basename(file);
  const real = realPathOrNull(file);
  if (real === null) throw fail(EXIT.failed, `${name}: the file cannot be read`);
  if (cookieId !== null && fileId(real) === cookieId) throw fail(EXIT.failed, `${name}: the cookie file cannot be uploaded`);
  const state = realPathOrNull(stateRoot);
  if (state !== null && isInside(real, state)) {
    if (hasDotPart(relative(state, real))) throw fail(EXIT.failed, `${name}: files under a dot directory are not uploaded`);
    return real;
  }
  if (!isInside(real, project)) throw fail(EXIT.failed, `${name}: the file is outside the project and the OMC state directory`);
  if (hasDotPart(relative(project, real))) throw fail(EXIT.failed, `${name}: files under a dot directory are not uploaded`);
  return real;
}

// A text file is masked before it leaves the machine. An image cannot be scanned, so it needs --reviewed, which the agent sets after
// it opened the image itself. The file is read at its real path, the one that was checked, and the real path must have the extension
// of the name given: a link named `shot.png` to a text file would otherwise send the text unmasked.
function readEvidence(path, real, reviewed) {
  const extension = extname(path).toLowerCase();
  const name = basename(path);
  const isText = TEXT_TYPES.has(extension);
  if (!isText && !IMAGE_TYPES.has(extension)) throw fail(EXIT.failed, `${name}: unsupported file type`);
  if (extname(real).toLowerCase() !== extension) throw fail(EXIT.failed, `${name}: the link target has another extension`);
  const stats = statSync(real);
  if (!stats.isFile()) throw fail(EXIT.failed, `${name}: not a regular file`);
  if (stats.size > MAX_BYTES) throw fail(EXIT.failed, `${name}: larger than ${MAX_BYTES} bytes`);
  if (isText) {
    return { name, type: TEXT_TYPES.get(extension), bytes: Buffer.from(maskSecrets(decodeText(readFileSync(real), name)), 'utf8') };
  }
  if (!reviewed) throw fail(EXIT.notReviewed, `${name} is an image: open it with Read, then pass --reviewed`);
  const raw = readFileSync(real);
  if (!hasImageSignature(raw, extension)) throw fail(EXIT.failed, `${name}: the content is not an image of its extension`);
  return { name, type: IMAGE_TYPES.get(extension), bytes: raw };
}

// The text of a file: UTF-8, or UTF-16 with a byte order mark (Windows PowerShell's `>` writes UTF-16LE). Text with NUL bytes and no
// byte order mark is refused. UTF-32 with a byte order mark starts like UTF-16LE and decodes to text with NUL characters between the
// letters, so decoded text with a NUL character is refused too. Text that is not valid UTF-8 is refused. The masking reads every
// character of what it sends. ASCII bytes appended to a UTF-16 file decode to other characters, so the bytes are checked too: a secret
// the mask recognizes in them refuses the file.
function decodeText(raw, name) {
  if (startsWith(raw, UTF16LE_BOM) || startsWith(raw, UTF16BE_BOM)) {
    const body = Buffer.from(raw.subarray(2));
    if (body.length % 2 !== 0) throw fail(EXIT.failed, `${name}: the UTF-16 text has an odd number of bytes`);
    if (startsWith(raw, UTF16BE_BOM)) body.swap16();
    const text = body.toString('utf16le');
    if (text.includes('\0')) throw fail(EXIT.failed, `${name}: the text has NUL characters after decoding (UTF-32 is not supported)`);
    const bytes = raw.toString('latin1');
    if (maskSecrets(bytes) !== bytes) throw fail(EXIT.failed, `${name}: the text mixes UTF-16 with ASCII that holds a secret`);
    return text;
  }
  if (raw.includes(0)) throw fail(EXIT.failed, `${name}: the text has NUL bytes and no UTF-16 byte order mark`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw fail(EXIT.failed, `${name}: the text is not valid UTF-8`);
  }
}

function startsWith(raw, bytes, offset = 0) {
  const expected = Buffer.from(bytes);
  return raw.length >= offset + expected.length && raw.subarray(offset, offset + expected.length).equals(expected);
}

function hasImageSignature(raw, extension) {
  if (extension === '.png') return startsWith(raw, PNG_SIGNATURE);
  if (extension === '.jpg' || extension === '.jpeg') return startsWith(raw, JPEG_SIGNATURE);
  if (extension === '.gif') return startsWith(raw, 'GIF87a') || startsWith(raw, 'GIF89a');
  return startsWith(raw, 'RIFF') && startsWith(raw, 'WEBP', 8);
}

// The identity of a file (device and inode), or null when it cannot be read or the platform reports no inode number.
function fileId(path) {
  try {
    const stats = statSync(path);
    return stats.ino === 0 ? null : `${stats.dev}:${stats.ino}`;
  } catch {
    return null;
  }
}

function hasDotPart(relativePath) {
  return relativePath.split(sep).some((part) => part.startsWith('.'));
}

// True when `dir` is `path` or holds it.
function contains(dir, path) {
  return path === dir || isInside(path, dir);
}

// The OMC state directory is an evidence directory only when it holds neither the project nor the home directory: a broader one (a
// mis-set OMC_STATE_DIR) would let every file under it through the checks.
function assertStateRoot(stateRoot, project) {
  const state = realPathOrNull(stateRoot);
  if (state === null) return;
  const home = realPathOrNull(homedir()) ?? resolve(homedir());
  if (contains(state, project) || contains(state, home)) {
    throw fail(EXIT.failed, 'the OMC state directory holds the project or the home directory: it cannot be an evidence directory');
  }
}

// The reason of a failure for stderr. Only our own messages carry text; any other error reports the system code (of the error or of its
// cause) or else its name, since a fetch error can quote a header value, such as the cookie.
function reason(error) {
  if (error instanceof UploadFailure) return error.message;
  const code = [error?.cause?.code, error?.code].find((value) => typeof value === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value));
  return `unexpected ${code ?? error?.name ?? 'error'}`;
}

// The cookie file holds one line: the cookie pairs, or a copied `Cookie:` header line with its name. Any permission broader than 0600 is
// refused; Windows has no POSIX mode bits to check.
function readCookie(path) {
  if (!path) throw fail(EXIT.failed, `set ${COOKIE_FILE} to a file with the web session cookie`);
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw fail(EXIT.failed, 'the cookie file cannot be read');
  }
  if (!stats.isFile()) throw fail(EXIT.failed, 'the cookie file is not a regular file');
  if (process.platform !== 'win32' && (stats.mode & 0o177) !== 0) {
    throw fail(EXIT.cookieExposed, 'the cookie file must be readable and writable by its owner only (0600)');
  }
  const cookie = readFileSync(path, 'utf8').trim().replace(/^cookie:\s*/i, '');
  if (!/^[\x20-\x7e]+$/.test(cookie)) throw fail(EXIT.failed, 'the cookie file must hold one line of printable ASCII');
  return cookie;
}

// The web session of one run: the cookie jar of the GitHub origin. GitHub rotates _gh_sess on its answers, so each Set-Cookie
// replaces the value in the jar and the next call sends the newest one.
function webSession(cookie) {
  const jar = new Map();
  for (const pair of cookie.split(';')) {
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return jar;
}

async function github(base, jar, path, init) {
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const response = await fetch(new URL(path, base), {
    ...init,
    headers: { cookie, ...init.headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  for (const setCookie of response.headers.getSetCookie()) {
    const [pair] = setCookie.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value === '') jar.delete(name);
    else jar.set(name, value);
  }
  return response;
}

// The headers a browser sends with the upload calls of the PR page: the fetch nonce, and the Sec-Fetch set of a same-origin call.
function uploadHeaders(context) {
  return {
    ...(context.nonce ? { 'x-fetch-nonce': context.nonce } : {}),
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
  };
}

// The repository id and the CSRF token of the PR page. A page without them is a page without a web session (a login redirect or a
// sign-in page), which the caller reports as a blocker.
async function pageContext(base, jar, pathName) {
  const response = await github(base, jar, pathName, { headers: { accept: 'text/html' } });
  const html = await response.text();
  // A redirect is not followed (redirect: 'manual').
  if (response.status >= 300 && response.status < 400) {
    throw fail(EXIT.failed, 'the PR page redirects: the web session is missing or expired, or the PR URL moved');
  }
  if (response.status === 404) throw fail(EXIT.failed, 'the PR page answered 404: the PR URL is wrong, or the web session is missing or expired');
  if (!response.ok) throw fail(EXIT.failed, `the PR page answered ${response.status}`);
  const repository = /<meta name="octolytics-dimension-repository_id" content="(\d+)"/.exec(html);
  const tokenInput = /<input\b[^>]*\bname="authenticity_token"[^>]*>/.exec(html);
  const token = tokenInput && /\bvalue="([^"]+)"/.exec(tokenInput[0]);
  if (!repository || !token) throw fail(EXIT.failed, 'the PR page shows no repository id or upload token: the web session is missing or expired');
  const nonce = /<meta name="fetch-nonce" content="([^"]+)"/.exec(html);
  return { repositoryId: repository[1], csrf: token[1], nonce: nonce?.[1] };
}

async function requestPolicy(base, jar, context, file) {
  const response = await github(base, jar, '/upload/policies/assets', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'x-requested-with': 'XMLHttpRequest', ...uploadHeaders(context) },
    body: new URLSearchParams({
      name: file.name,
      size: String(file.bytes.length),
      content_type: file.type,
      repository_id: context.repositoryId,
      authenticity_token: context.csrf,
    }),
  });
  const text = await response.text();
  if (!response.ok) throw fail(EXIT.failed, `the upload policy answered ${response.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw fail(EXIT.failed, 'the upload policy answer is not JSON');
  }
}

function assertPolicy(policy) {
  const shaped =
    typeof policy?.upload_url === 'string' && URL.canParse(policy.upload_url) &&
    typeof policy.form === 'object' && policy.form !== null &&
    ((typeof policy.asset?.id === 'string' && policy.asset.id !== '') || Number.isSafeInteger(policy.asset?.id)) &&
    typeof policy.asset_upload_authenticity_token === 'string';
  if (!shaped) throw fail(EXIT.failed, 'the upload policy has an unexpected shape');
}

// The bytes go to the storage host named by the policy, with its form fields and no cookie. The scheme must match the PR host.
async function sendBytes(base, policy, file) {
  const uploadUrl = new URL(policy.upload_url);
  if (uploadUrl.protocol !== base.protocol) throw fail(EXIT.failed, 'the upload URL uses another scheme than the PR host');
  const form = new FormData();
  for (const [key, value] of Object.entries(policy.form)) form.append(key, String(value));
  form.append('file', new Blob([file.bytes], { type: file.type }), file.name);
  const response = await fetch(uploadUrl, { method: 'POST', body: form, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  await response.arrayBuffer();
  if (!response.ok) throw fail(EXIT.failed, `the upload answered ${response.status}`);
}

// The shape of an href that is not an asset URL, for the report: its origin and path, never its query or fragment.
function hrefShape(href) {
  if (typeof href !== 'string') return 'no href';
  try {
    const url = new URL(href);
    return `${url.origin}${url.pathname}`.slice(0, 200);
  } catch {
    return 'not a URL';
  }
}

async function finishAsset(base, jar, context, policy) {
  const response = await github(base, jar, `/upload/assets/${encodeURIComponent(policy.asset.id)}`, {
    method: 'PUT',
    headers: { accept: 'application/json', 'content-type': 'application/json', ...uploadHeaders(context) },
    body: JSON.stringify({ authenticity_token: policy.asset_upload_authenticity_token }),
  });
  const text = await response.text();
  if (!response.ok) throw fail(EXIT.failed, `the asset finish answered ${response.status}`);
  let href;
  try {
    href = JSON.parse(text).href;
  } catch {
    throw fail(EXIT.failed, 'the asset finish answer is not JSON');
  }
  if (typeof href !== 'string' || !ASSET_URL.test(href)) {
    throw fail(EXIT.failed, `the asset finish gave no user-attachments URL (href: ${hrefShape(href)})`);
  }
  return href;
}

/**
 * Uploads the files of an argv list. The arguments are `<pr-url> <file>... [--reviewed]`. Writes one line per uploaded file to
 * `stdout` and the failure reason to `stderr`; resolves to the exit code.
 */
export async function runPrEvidenceUpload({
  argv,
  env = process.env,
  baseUrl = DEFAULT_BASE_URL,
  cwd = process.cwd(),
  stateRoot,
  stdout = process.stdout,
  stderr = process.stderr,
}) {
  try {
    if (env[SWITCH] !== '1') throw fail(EXIT.switchOff, `set ${SWITCH}=1 to upload evidence to a pull request`);
    assertOnRecord(env);
    const reviewed = argv.includes('--reviewed');
    const [prUrl, ...paths] = argv.filter((arg) => arg !== '--reviewed');
    if (!prUrl || paths.length === 0) throw fail(EXIT.failed, 'usage: pr-evidence-upload.mjs <pr-url> <file>... [--reviewed]');
    const base = new URL(baseUrl);
    const pathName = pullPath(prUrl, base);
    const project = realpathSync(resolve(cwd));
    const omcStateRoot = stateRoot ?? await resolveOmcStateRoot(project);
    assertStateRoot(omcStateRoot, project);
    const cookieId = fileId(env[COOKIE_FILE]);
    const evidence = paths.map((path) => {
      const file = resolve(project, path);
      assertPrintableName(file);
      return readEvidence(file, assertLocation(file, { project, stateRoot: omcStateRoot, cookieId }), reviewed);
    });
    const jar = webSession(readCookie(env[COOKIE_FILE]));
    const context = await pageContext(base, jar, pathName);
    for (const file of evidence) {
      const policy = await requestPolicy(base, jar, context, file);
      assertPolicy(policy);
      await sendBytes(base, policy, file);
      const href = await finishAsset(base, jar, context, policy);
      stdout.write(`${href}\t${file.name}\t${file.bytes.length}\t${file.type}\n`);
    }
    return EXIT.ok;
  } catch (error) {
    stderr.write(`pr-evidence-upload: ${reason(error)}\n`);
    return error instanceof UploadFailure ? error.code : EXIT.failed;
  }
}

/**
 * Owner probe: reads the PR page and asks for an upload policy of an empty file, then prints the field names of the answers and the host of the upload URL
 * (never their values). It uploads nothing and finishes no asset. Resolves to the exit code.
 */
export async function probePrEvidence({
  prUrl,
  env = process.env,
  baseUrl = DEFAULT_BASE_URL,
  stdout = process.stdout,
  stderr = process.stderr,
}) {
  try {
    if (env[SWITCH] !== '1') throw fail(EXIT.switchOff, `set ${SWITCH}=1 to probe the evidence upload`);
    assertOnRecord(env);
    const base = new URL(baseUrl);
    const pathName = pullPath(prUrl, base);
    const jar = webSession(readCookie(env[COOKIE_FILE]));
    const context = await pageContext(base, jar, pathName);
    stdout.write('page: repository id and upload token found\n');
    const policy = await requestPolicy(base, jar, context, { name: 'probe.txt', type: 'text/plain', bytes: Buffer.alloc(0) });
    stdout.write(`policy keys: ${Object.keys(policy ?? {}).sort().join(', ')}\n`);
    stdout.write(`asset keys: ${Object.keys(policy?.asset ?? {}).sort().join(', ')}\n`);
    stdout.write(`form keys: ${Object.keys(policy?.form ?? {}).sort().join(', ')}\n`);
    assertPolicy(policy);
    stdout.write('policy shape: as expected\n');
    stdout.write(`upload host: ${new URL(policy.upload_url).host}\n`);
    return EXIT.ok;
  } catch (error) {
    stderr.write(`pr-evidence-probe: ${reason(error)}\n`);
    return error instanceof UploadFailure ? error.code : EXIT.failed;
  }
}

// The script is also the CLI through a symlink: the real path of the entry is compared with this module, as scripts/runs-reconciler.mjs does.
function isCliEntry() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isCliEntry()) {
  process.exitCode = await runPrEvidenceUpload({ argv: process.argv.slice(2) });
}
