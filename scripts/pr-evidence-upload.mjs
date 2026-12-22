#!/usr/bin/env node
/* global process, Buffer, fetch, FormData, Blob, URL */
/**
 * Uploads evidence files (text logs, reviewed images) to a pull request as GitHub user attachments through the web session
 * of the owner, and prints one line per file: the attachment URL, the file name, the size in bytes and the content type.
 *
 *   OMC_PR_EVIDENCE_UPLOAD=1 OMC_GH_WEB_COOKIE_FILE=<cookie file> node scripts/pr-evidence-upload.mjs <pr-url> <file>... [--reviewed]
 *
 * Exit codes: 0 uploaded; 1 failed (usage, network, unexpected answer, no web session, a file outside the project and the OMC
 * state directory, a file under a dot directory of the project); 2 the switch is off; 3 an image was not marked --reviewed; 4 the
 * cookie file is readable by others than its owner.
 *
 * A file must lie inside the project (the working directory) or the OMC state directory. Its real path is checked, so a symlink
 * whose target leaves both is refused.
 *
 * The upload flow (the page, the policy, the storage host, the finish request) is not documented by GitHub. Its fields are read
 * from the answers as they are and checked for shape; scripts/pr-evidence-probe.mjs prints the field names of a live answer.
 * The calls to GitHub carry the page's fetch nonce and the Sec-Fetch headers of a same-origin request, and the session cookie follows
 * the Set-Cookie answers. Cookies go only to the GitHub origin of the PR. The storage host gets the bytes and no cookie. Stdout and
 * stderr never carry a cookie, a token or a form field value.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { maskSecrets } from './lib/jev-mask.mjs';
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
const ASSET_URL = /^https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9-]+$/;

class UploadFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  return new UploadFailure(code, message);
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

// A file may lie in the project or in the OMC state directory. Its real path decides, so a symlink whose target leaves both is
// refused. A dot directory of the project (credentials, tool config) is refused even when it lies inside the project.
function assertLocation(file, { project, stateRoot }) {
  const name = basename(file);
  const real = realPathOrNull(file);
  if (real === null) throw fail(EXIT.failed, `${name}: the file cannot be read`);
  const state = realPathOrNull(stateRoot);
  if (state !== null && isInside(real, state)) return;
  if (!isInside(real, project)) throw fail(EXIT.failed, `${name}: the file is outside the project and the OMC state directory`);
  if (relative(project, real).split(sep).some((part) => part.startsWith('.'))) {
    throw fail(EXIT.failed, `${name}: files under a dot directory are not uploaded`);
  }
}

// A text file is masked before it leaves the machine. An image cannot be scanned, so it needs --reviewed, which the agent sets after
// it opened the image itself.
function readEvidence(path, reviewed) {
  const extension = extname(path).toLowerCase();
  const name = basename(path);
  const raw = readFileSync(path);
  if (TEXT_TYPES.has(extension)) {
    return { name, type: TEXT_TYPES.get(extension), bytes: Buffer.from(maskSecrets(raw.toString('utf8')), 'utf8') };
  }
  if (IMAGE_TYPES.has(extension)) {
    if (!reviewed) throw fail(EXIT.notReviewed, `${name} is an image: open it with Read, then pass --reviewed`);
    return { name, type: IMAGE_TYPES.get(extension), bytes: raw };
  }
  throw fail(EXIT.failed, `${name}: unsupported file type`);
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
  if (cookie === '' || /[\r\n]/.test(cookie)) throw fail(EXIT.failed, 'the cookie file must hold one non-empty line');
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
  const response = await fetch(new URL(path, base), { ...init, headers: { cookie, ...init.headers }, redirect: 'manual' });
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
  // A redirect is not followed (redirect: 'manual'): a private PR without a session redirects to the sign-in page.
  if (response.status >= 300 && response.status < 400) {
    throw fail(EXIT.failed, 'the PR page redirects: the web session is missing or expired, or the PR URL moved');
  }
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
    typeof policy?.upload_url === 'string' &&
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
  const response = await fetch(uploadUrl, { method: 'POST', body: form, redirect: 'manual' });
  await response.arrayBuffer();
  if (!response.ok) throw fail(EXIT.failed, `the upload answered ${response.status}`);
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
  if (typeof href !== 'string' || !ASSET_URL.test(href)) throw fail(EXIT.failed, 'the asset finish gave no user-attachments URL');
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
    const reviewed = argv.includes('--reviewed');
    const [prUrl, ...paths] = argv.filter((arg) => arg !== '--reviewed');
    if (!prUrl || paths.length === 0) throw fail(EXIT.failed, 'usage: pr-evidence-upload.mjs <pr-url> <file>... [--reviewed]');
    const base = new URL(baseUrl);
    const pathName = pullPath(prUrl, base);
    const project = realpathSync(resolve(cwd));
    const omcStateRoot = stateRoot ?? await resolveOmcStateRoot(project);
    const files = paths.map((path) => resolve(project, path));
    for (const file of files) assertLocation(file, { project, stateRoot: omcStateRoot });
    const evidence = files.map((file) => readEvidence(file, reviewed));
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
    stderr.write(`pr-evidence-upload: ${error.message}\n`);
    return error instanceof UploadFailure ? error.code : EXIT.failed;
  }
}

/**
 * Owner probe: reads the PR page and asks for an upload policy of an empty file, then prints the field names of the answers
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
    return EXIT.ok;
  } catch (error) {
    stderr.write(`pr-evidence-probe: ${error.message}\n`);
    return error instanceof UploadFailure ? error.code : EXIT.failed;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runPrEvidenceUpload({ argv: process.argv.slice(2) });
}
