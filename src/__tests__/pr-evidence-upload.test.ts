import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { probePrEvidence, runPrEvidenceUpload } from '../../scripts/pr-evidence-upload.mjs';

const COOKIE = 'user_session=SESSION-SECRET-VALUE; logged_in=yes';
const CSRF = 'CSRF-TOKEN-XYZ';
const REPOSITORY_ID = '4242';
const ASSET_ID = 'ASSET-1';
const ASSET_TOKEN = 'ASSET-TOKEN-QQQ';
const ASSET_URL = 'https://github.com/user-attachments/assets/0f8e1c2a-7b3d-4e5f-9a1b-2c3d4e5f6a7b';
const TOKEN = 'ghp_aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5';
const FETCH_NONCE = 'FETCH-NONCE-ABC';
const SCRIPT = resolve('scripts', 'pr-evidence-upload.mjs');
// Windows creates symlinks only with a privilege and has no POSIX file modes: the tests that need either are skipped there.
const WINDOWS = process.platform === 'win32';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SESSION_PART = 'user_session=SESSION-SECRET-VALUE';
const PAGE_WITH_SESSION = `<html><head><meta name="octolytics-dimension-repository_id" content="${REPOSITORY_ID}"><meta name="fetch-nonce" content="${FETCH_NONCE}"></head>` +
  `<body><form><input type="hidden" name="authenticity_token" value="${CSRF}"></form></body></html>`;

interface Seen { method: string; path: string; cookie: string | undefined; body: string }

let server: Server;
let base: string;
let dir: string;
let project: string;
let state: string;
let cookiePath: string;
let widePath: string;
let imagePath: string;
let logPath: string;
let secretPath: string;
let dotPath: string;
let statePath: string;
let stateInProjectPath: string;
let prefixedCookiePath: string;
let leakPath: string;
let utf16Path: string;
let utf16BePath: string;
let nulPath: string;
let badUtf8Path: string;
let bigPath: string;
let aliasPath: string;
let fakeImagePath: string;
let cookieInProjectPath: string;
let nulCookiePath: string;
let cookieLinkPath: string;
let utf32Path: string;
let mixedPath: string;
let stateDotPath: string;
let page: string;
let pageRedirect = false;
let seen: Seen[];
// The asset id the policy answers with: GitHub's public description of the endpoint gives a number.
let assetId: string | number;
// When set, the upload calls must carry the fetch nonce, the Sec-Fetch headers and the newest _gh_sess value, as GitHub's upload endpoint needs.
let enforceWebHeaders: boolean;
// The _gh_sess value the server expects next; each answer rotates it.
let rotation: number;
// When set, the policy answer uses this upload_url instead of the stub's own host.
let uploadUrlOverride: string | null;
// When set, the policy answer leaves this field out.
let dropPolicyField: string | null;
// The status of the PR page answer.
let pageStatus: number;
// The policy request (1-based, counted per test) that answers 500, or null.
let failOnPolicy: number | null;
let policyCalls: number;
// The href the asset finish answers with.
let finishHref: string;

function json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

// A fake of the three web endpoints of a PR asset upload, plus the storage host that receives the bytes.
function serve(req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const path = req.url ?? '';
    seen.push({ method: req.method ?? '', path, cookie: req.headers.cookie, body });
    if (path === '/s3') {
      const fields = /\bname="key"/.test(body) && /\bname="policy"/.test(body) && /name="file"; filename="/.test(body);
      res.writeHead(fields ? 204 : 400).end();
      return;
    }
    if (!req.headers.cookie?.includes(SESSION_PART)) {
      res.writeHead(403).end();
      return;
    }
    const upload = req.method !== 'GET';
    if (enforceWebHeaders && upload) {
      const headers = req.headers['x-fetch-nonce'] === FETCH_NONCE && req.headers['sec-fetch-site'] === 'same-origin' &&
        req.headers['sec-fetch-mode'] === 'cors' && req.headers['sec-fetch-dest'] === 'empty';
      if (!headers || !req.headers.cookie.includes(`_gh_sess=R${rotation}`)) {
        res.writeHead(403).end();
        return;
      }
    }
    rotation += 1;
    const rotated = { 'set-cookie': `_gh_sess=R${rotation}; path=/; secure; httponly` };
    if (req.method === 'GET' && path === '/o/r/pull/1' && pageRedirect) {
      res.writeHead(302, { location: '/login', ...rotated }).end();
      return;
    }
    if (req.method === 'GET' && path === '/o/r/pull/1') {
      res.writeHead(pageStatus, { 'content-type': 'text/html', ...rotated }).end(page);
      return;
    }
    if (req.method === 'POST' && path === '/upload/policies/assets') {
      policyCalls += 1;
      if (policyCalls === failOnPolicy) {
        json(res, 500, {}, rotated);
        return;
      }
      const form = new URLSearchParams(body);
      if (form.get('authenticity_token') !== CSRF || form.get('repository_id') !== REPOSITORY_ID) {
        json(res, 422, {}, rotated);
        return;
      }
      const policy: Record<string, unknown> = {
        upload_url: uploadUrlOverride ?? `http://${req.headers.host}/s3`,
        form: { key: 'uploads/evidence', policy: 'POLICY' },
        asset: { id: assetId },
        asset_upload_authenticity_token: ASSET_TOKEN,
      };
      if (dropPolicyField) delete policy[dropPolicyField];
      json(res, 200, policy, rotated);
      return;
    }
    if (req.method === 'PUT' && path === `/upload/assets/${assetId}`) {
      if (JSON.parse(body).authenticity_token !== ASSET_TOKEN) {
        json(res, 422, {}, rotated);
        return;
      }
      json(res, 200, { href: finishHref }, rotated);
      return;
    }
    res.writeHead(404).end();
  });
}

async function run(argv: string[], env: Record<string, string> = {}, stateRoot = state) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runPrEvidenceUpload({
    argv,
    env: { OMC_PR_EVIDENCE_UPLOAD: '1', OMC_GH_WEB_COOKIE_FILE: cookiePath, ...env },
    baseUrl: base,
    cwd: project,
    stateRoot,
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
  });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

beforeAll(async () => {
  server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'pr-evidence-upload-'));
  project = join(dir, 'project');
  state = join(dir, 'state');
  const outside = join(dir, 'outside');
  mkdirSync(join(project, '.ssh'), { recursive: true });
  mkdirSync(state);
  mkdirSync(outside);
  cookiePath = join(dir, 'cookie.txt');
  writeFileSync(cookiePath, `${COOKIE}\n`, { mode: 0o600 });
  chmodSync(cookiePath, 0o600);
  widePath = join(dir, 'wide-cookie.txt');
  writeFileSync(widePath, `${COOKIE}\n`);
  chmodSync(widePath, 0o644);
  imagePath = join(project, 'a.png');
  writeFileSync(imagePath, Buffer.concat([PNG_SIGNATURE, Buffer.alloc(4, 7)]));
  logPath = join(project, 'log.txt');
  writeFileSync(logPath, `build token ${TOKEN}\nCookie: a=b\nplain line\n`);
  secretPath = join(outside, 'secret.txt');
  writeFileSync(secretPath, 'OUTSIDE-SECRET-FILE');
  dotPath = join(project, '.ssh', 'config.txt');
  writeFileSync(dotPath, 'DOT-DIRECTORY-FILE');
  statePath = join(state, 'evidence.txt');
  writeFileSync(statePath, 'STATE-DIRECTORY-FILE');
  // The default state layout: <project>/.omc, a dot directory inside the project.
  mkdirSync(join(project, '.omc'));
  stateInProjectPath = join(project, '.omc', 'evidence.txt');
  writeFileSync(stateInProjectPath, 'DEFAULT-STATE-FILE');
  prefixedCookiePath = join(dir, 'prefixed-cookie.txt');
  writeFileSync(prefixedCookiePath, `Cookie: ${COOKIE}\n`, { mode: 0o600 });
  chmodSync(prefixedCookiePath, 0o600);
  leakPath = join(project, 'leak.txt');
  if (!WINDOWS) symlinkSync(secretPath, leakPath);
  const text = `build token ${TOKEN}\nCookie: a=b\nplain line\n`;
  utf16Path = join(project, 'log16.txt');
  writeFileSync(utf16Path, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  utf16BePath = join(project, 'log16be.log');
  const be = Buffer.from(text, 'utf16le');
  be.swap16();
  writeFileSync(utf16BePath, Buffer.concat([Buffer.from([0xfe, 0xff]), be]));
  nulPath = join(project, 'nul.txt');
  writeFileSync(nulPath, Buffer.from(`build token ${TOKEN}\n\u0000\u0000\n`));
  badUtf8Path = join(project, 'bad.txt');
  writeFileSync(badUtf8Path, Buffer.from([0x70, 0x6c, 0xf3, 0x0a]));
  bigPath = join(project, 'big.txt');
  writeFileSync(bigPath, '');
  truncateSync(bigPath, 26 * 1024 * 1024);
  aliasPath = join(project, 'alias.png');
  if (!WINDOWS) symlinkSync(logPath, aliasPath);
  fakeImagePath = join(project, 'fake.png');
  writeFileSync(fakeImagePath, `not an image ${TOKEN}`);
  cookieInProjectPath = join(project, 'cookie.txt');
  writeFileSync(cookieInProjectPath, `${COOKIE}\n`, { mode: 0o600 });
  chmodSync(cookieInProjectPath, 0o600);
  nulCookiePath = join(dir, 'nul-cookie.txt');
  writeFileSync(nulCookiePath, Buffer.from('user_session=FAKE\u0000SECRET-VALUE\n'), { mode: 0o600 });
  chmodSync(nulCookiePath, 0o600);
  mkdirSync(join(state, '.keys'));
  stateDotPath = join(state, '.keys', 'k.txt');
  writeFileSync(stateDotPath, 'STATE-DOT-FILE');
  cookieLinkPath = join(project, 'session-link.txt');
  if (!WINDOWS) symlinkSync(cookieInProjectPath, cookieLinkPath);
  utf32Path = join(project, 'log32.txt');
  const utf32 = [...text].flatMap((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return [code & 0xff, (code >> 8) & 0xff, (code >> 16) & 0xff, (code >>> 24) & 0xff];
  });
  writeFileSync(utf32Path, Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x00]), Buffer.from(utf32)]));
  mixedPath = join(project, 'mixed16.txt');
  const appended = Buffer.from(`build token ${TOKEN}\n`, 'latin1');
  writeFileSync(mixedPath, Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('plain line\n', 'utf16le'),
    appended.length % 2 ? Buffer.concat([appended, Buffer.from(' ')]) : appended,
  ]));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
  page = PAGE_WITH_SESSION;
  assetId = ASSET_ID;
  enforceWebHeaders = false;
  rotation = 0;
  uploadUrlOverride = null;
  dropPolicyField = null;
  pageStatus = 200;
  failOnPolicy = null;
  policyCalls = 0;
  finishHref = ASSET_URL;
});

describe('pr evidence upload', () => {
  it('uploads a reviewed image and prints one line with the asset URL, name, size and type', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result).toEqual({ code: 0, stdout: `${ASSET_URL}\ta.png\t12\timage/png\n`, stderr: '' });
    expect(seen.find((s) => s.path === '/s3')?.cookie).toBeUndefined();
    expect(seen.find((s) => s.path === `/upload/assets/${ASSET_ID}`)?.body).toContain(ASSET_TOKEN);
  });

  it('accepts a numeric asset id in the upload policy', async () => {
    assetId = 567411350;
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result).toEqual({ code: 0, stdout: `${ASSET_URL}\ta.png\t12\timage/png\n`, stderr: '' });
    expect(seen.some((s) => s.path === '/upload/assets/567411350')).toBe(true);
  });

  it('sends the page fetch nonce, the Sec-Fetch headers and the rotated session cookie on the upload calls', async () => {
    enforceWebHeaders = true;
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
  });

  it('keeps the session cookie, the upload token and the asset token out of stdout and stderr', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    for (const secret of [COOKIE, 'SESSION-SECRET-VALUE', CSRF, ASSET_TOKEN]) {
      expect(result.stdout).not.toContain(secret);
      expect(result.stderr).not.toContain(secret);
    }
  });

  it('refuses an image that was not reviewed (exit 3) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('--reviewed');
    expect(seen).toHaveLength(0);
  });

  it('masks secrets in a text file before it is uploaded', async () => {
    const result = await run([`${base}/o/r/pull/1`, logPath]);
    expect(result.code).toBe(0);
    const uploaded = seen.find((s) => s.path === '/s3')?.body ?? '';
    expect(uploaded).toContain('plain line');
    expect(uploaded).not.toContain(TOKEN);
    expect(uploaded).not.toContain('a=b');
  });

  it('refuses a file outside the project and the state directory (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, secretPath]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('outside the project');
    expect(result.stdout).toBe('');
    expect(seen).toHaveLength(0);
  });

  it('uploads a file from the default state layout <project>/.omc, which is a dot directory of the project', async () => {
    const result = await run([`${base}/o/r/pull/1`, stateInProjectPath], {}, join(project, '.omc'));
    expect(result.code).toBe(0);
    expect(seen.find((s) => s.path === '/s3')?.body).toContain('DEFAULT-STATE-FILE');
  });

  // Windows file names cannot hold control characters.
  it.skipIf(WINDOWS)('refuses a file name with control characters (exit 1) before any request', async () => {
    const forged = join(project, 'a\tforged\nline.txt');
    writeFileSync(forged, 'plain');
    const result = await run([`${base}/o/r/pull/1`, forged]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('control characters');
    expect(result.stderr).not.toContain('forged');
    expect(seen).toHaveLength(0);
  });

  it('refuses a file under a dot directory of the project (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, dotPath]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('dot directory');
    expect(seen).toHaveLength(0);
  });

  it.skipIf(WINDOWS)('refuses a symlink in the project whose target leaves the project (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, leakPath]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('outside the project');
    expect(result.stdout).toBe('');
    expect(seen).toHaveLength(0);
  });

  it('uploads a file inside the OMC state directory', async () => {
    const result = await run([`${base}/o/r/pull/1`, statePath]);
    expect(result.code).toBe(0);
    expect(seen.find((s) => s.path === '/s3')?.body).toContain('STATE-DIRECTORY-FILE');
  });

  it('accepts a cookie file that holds a copied Cookie: header line', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed'], { OMC_GH_WEB_COOKIE_FILE: prefixedCookiePath });
    expect(result).toEqual({ code: 0, stdout: `${ASSET_URL}\ta.png\t12\timage/png\n`, stderr: '' });
    expect(seen.find((s) => s.path === `/upload/assets/${ASSET_ID}`)?.cookie).toContain(SESSION_PART);
    expect(seen.find((s) => s.path === `/upload/assets/${ASSET_ID}`)?.cookie).not.toContain('Cookie:');
  });

  it('refuses a PR URL on another origin before any request, so no cookie leaves the GitHub origin', async () => {
    const result = await run(['https://example.com/o/r/pull/1', imagePath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('<github-url>/<owner>/<repo>/pull/<number>');
    expect(result.stdout).toBe('');
    expect(seen).toHaveLength(0);
  });

  it('refuses an upload URL with another scheme than the PR host (exit 1) and sends no bytes', async () => {
    uploadUrlOverride = 'https://127.0.0.1:1/s3';
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('another scheme');
    expect(seen.some((s) => s.path === '/s3')).toBe(false);
    expect(seen.some((s) => s.method === 'PUT')).toBe(false);
  });

  it('refuses an upload policy without the token field (unexpected shape, exit 1) and sends no bytes', async () => {
    dropPolicyField = 'asset_upload_authenticity_token';
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('unexpected shape');
    expect(seen.some((s) => s.path === '/s3')).toBe(false);
  });

  it('refuses an upload policy without the upload URL (unexpected shape, exit 1)', async () => {
    dropPolicyField = 'upload_url';
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('unexpected shape');
  });

  it.skipIf(WINDOWS)('refuses a cookie file that is readable by others (exit 4) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed'], { OMC_GH_WEB_COOKIE_FILE: widePath });
    expect(result.code).toBe(4);
    expect(seen).toHaveLength(0);
  });

  it('exits 2 without the switch, before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed'], { OMC_PR_EVIDENCE_UPLOAD: '' });
    expect(result.code).toBe(2);
    expect(seen).toHaveLength(0);
  });

  it('sends nothing from an off-record session, neither the upload nor the probe (exit 1)', async () => {
    const logDir = join(dir, 'jev');
    const offRecord = { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir, CLAUDE_CODE_SESSION_ID: 'off-record-session' };
    setOffRecord({ sessionId: 'off-record-session', offRecord: true }, offRecord);

    const upload = await run([`${base}/o/r/pull/1`, logPath], offRecord);
    const err: string[] = [];
    const probe = await probePrEvidence({
      prUrl: `${base}/o/r/pull/1`,
      env: { OMC_PR_EVIDENCE_UPLOAD: '1', OMC_GH_WEB_COOKIE_FILE: cookiePath, ...offRecord },
      baseUrl: base,
      stdout: { write: () => true },
      stderr: { write: (chunk: string) => err.push(chunk) },
    });

    expect(upload.code).toBe(1);
    expect(upload.stderr).toContain('off-record');
    expect(probe).toBe(1);
    expect(err.join('')).toContain('off-record');
    expect(seen).toHaveLength(0);
  });

  it('uploads from a session that has no off-record marker', async () => {
    const result = await run([`${base}/o/r/pull/1`, logPath], {
      OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(dir, 'jev'), CLAUDE_CODE_SESSION_ID: 'on-record-session',
    });
    expect(result.code).toBe(0);
  });

  it('fails with a session message when the PR page shows no login', async () => {
    page = '<html><body>Sign in</body></html>';
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('web session');
    expect(result.stderr).not.toContain(COOKIE);
  });

  it('fails with a session message when the PR page redirects to sign-in instead of answering 200', async () => {
    pageRedirect = true;
    try {
      const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('web session');
      expect(result.stderr).not.toContain(COOKIE);
    } finally {
      pageRedirect = false;
    }
  });

  it('probe without the switch exits 2 before any request', async () => {
    const err: string[] = [];
    const code = await probePrEvidence({
      prUrl: `${base}/o/r/pull/1`,
      env: { OMC_GH_WEB_COOKIE_FILE: cookiePath },
      baseUrl: base,
      stdout: { write: () => true },
      stderr: { write: (chunk: string) => err.push(chunk) },
    });
    expect(code).toBe(2);
    expect(err.join('')).toContain('OMC_PR_EVIDENCE_UPLOAD=1');
    expect(seen).toHaveLength(0);
  });

  it('probe prints key names of the upload policy and no values, and uploads nothing', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await probePrEvidence({
      prUrl: `${base}/o/r/pull/1`,
      env: { OMC_PR_EVIDENCE_UPLOAD: '1', OMC_GH_WEB_COOKIE_FILE: cookiePath },
      baseUrl: base,
      stdout: { write: (chunk: string) => out.push(chunk) },
      stderr: { write: (chunk: string) => err.push(chunk) },
    });
    const text = out.join('');
    expect(code).toBe(0);
    expect(text).toContain('upload_url');
    expect(text).toContain('asset_upload_authenticity_token');
    expect(text).toContain(`upload host: ${new URL(base).host}`);
    for (const secret of [COOKIE, 'SESSION-SECRET-VALUE', CSRF, ASSET_TOKEN, 'POLICY']) expect(text).not.toContain(secret);
    expect(err.join('')).toBe('');
    expect(seen.some((s) => s.path === '/s3' || s.method === 'PUT')).toBe(false);
  });

  it('uploads a UTF-16LE log with a byte order mark, masked and sent as UTF-8', async () => {
    const result = await run([`${base}/o/r/pull/1`, utf16Path]);
    expect(result.code).toBe(0);
    const uploaded = seen.find((s) => s.path === '/s3')?.body ?? '';
    expect(uploaded).toContain('plain line');
    expect(uploaded).not.toContain(TOKEN);
    expect(uploaded).not.toContain('a=b');
  });

  it('uploads a UTF-16BE log with a byte order mark, masked and sent as UTF-8', async () => {
    const result = await run([`${base}/o/r/pull/1`, utf16BePath]);
    expect(result.code).toBe(0);
    const uploaded = seen.find((s) => s.path === '/s3')?.body ?? '';
    expect(uploaded).toContain('plain line');
    expect(uploaded).not.toContain(TOKEN);
    expect(uploaded).not.toContain('a=b');
  });

  it('refuses UTF-32LE text with a byte order mark (exit 1) before any request, so its token is not sent', async () => {
    const result = await run([`${base}/o/r/pull/1`, utf32Path]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('NUL characters after decoding');
    expect(result.stderr).not.toContain(TOKEN);
    expect(result.stdout).toBe('');
    expect(seen).toHaveLength(0);
  });

  it('refuses UTF-16 text with ASCII appended that holds a secret (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, mixedPath]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('mixes UTF-16 with ASCII that holds a secret');
    expect(result.stderr).not.toContain(TOKEN);
    expect(result.stdout).toBe('');
    expect(seen).toHaveLength(0);
  });

  it('refuses text with NUL bytes and no byte order mark (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, nulPath]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('NUL bytes');
    expect(result.stdout).toBe('');
    expect(seen).toHaveLength(0);
  });

  it('refuses text that is not valid UTF-8 (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, badUtf8Path]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('not valid UTF-8');
    expect(seen).toHaveLength(0);
  });

  it('refuses a file larger than the limit before reading it (exit 1)', async () => {
    const result = await run([`${base}/o/r/pull/1`, bigPath]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('larger than');
    expect(seen).toHaveLength(0);
  });

  it.skipIf(WINDOWS)('refuses a link named .png whose target has another extension (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, aliasPath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('another extension');
    expect(result.stdout).toBe('');
    expect(seen).toHaveLength(0);
  });

  it('refuses an image whose content lacks the signature of its extension (exit 1) and sends no bytes', async () => {
    const result = await run([`${base}/o/r/pull/1`, fakeImagePath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('not an image');
    expect(result.stderr).not.toContain(TOKEN);
    expect(seen.some((s) => s.path === '/s3')).toBe(false);
  });

  it.skipIf(WINDOWS)('refuses a link to the cookie file under another name (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, cookieLinkPath], { OMC_GH_WEB_COOKIE_FILE: cookieInProjectPath });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('cookie file cannot be uploaded');
    expect(result.stderr).not.toContain('SESSION-SECRET-VALUE');
    expect(seen).toHaveLength(0);
  });

  it('refuses the cookie file as evidence, even inside the project (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, cookieInProjectPath], { OMC_GH_WEB_COOKIE_FILE: cookieInProjectPath });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('cookie file cannot be uploaded');
    expect(result.stderr).not.toContain('SESSION-SECRET-VALUE');
    expect(seen).toHaveLength(0);
  });

  it('refuses a cookie file with a NUL byte (exit 1) before any request, without echoing the cookie', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed'], { OMC_GH_WEB_COOKIE_FILE: nulCookiePath });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('printable ASCII');
    expect(result.stderr).not.toContain('SECRET-VALUE');
    expect(seen).toHaveLength(0);
  });

  it('refuses a state directory that holds the project (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed'], {}, dir);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('holds the project');
    expect(seen).toHaveLength(0);
  });

  it('refuses a dot directory inside the state directory (exit 1) before any request', async () => {
    const result = await run([`${base}/o/r/pull/1`, stateDotPath]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('dot directory');
    expect(seen).toHaveLength(0);
  });

  it('refuses a PR page that answers 404 and names the session as a possible cause (exit 1)', async () => {
    pageStatus = 404;
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('404');
    expect(result.stderr).toContain('web session');
  });

  it('stops at the failed file: the first file stays on stdout and the second is not sent (exit 1)', async () => {
    failOnPolicy = 2;
    const result = await run([`${base}/o/r/pull/1`, imagePath, logPath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe(`${ASSET_URL}\ta.png\t12\timage/png\n`);
    expect(result.stderr).toContain('upload policy answered 500');
    expect(seen.filter((s) => s.path === '/s3')).toHaveLength(1);
  });

  it('stops when the asset finish gives no user-attachments URL: the file and the files after it are not sent (exit 1)', async () => {
    // A query makes a files URL another form: the address is not an exact attachment URL.
    finishHref = 'https://github.com/user-attachments/files/1/log.txt?token=QUERY-SECRET';
    const result = await run([`${base}/o/r/pull/1`, imagePath, logPath, '--reviewed']);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('gave no user-attachments URL (href: https://github.com/user-attachments/files/1/log.txt)');
    expect(result.stderr).not.toContain('QUERY-SECRET');
    expect(seen.filter((s) => s.path === '/s3')).toHaveLength(1);
  });

  it('accepts the files/<number>/<name> URL that GitHub gives a text attachment', async () => {
    finishHref = 'https://github.com/user-attachments/files/36747815/log.txt';
    const result = await run([`${base}/o/r/pull/1`, logPath]);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout.startsWith(`${finishHref}\tlog.txt\t`)).toBe(true);
  });

  it.each([
    'https://github.com.example.com/user-attachments/files/1/log.txt',
    'http://github.com/user-attachments/files/1/log.txt',
    'https://github.com/user-attachments/files/abc/log.txt',
    'https://github.com/user-attachments/files/1',
    'https://github.com/user-attachments/files/1/a/log.txt',
    'https://github.com/user-attachments/files/1/log.txt#part',
    'https://github.com/user-attachments/files/1/log.txt\nhttps://example.com/',
    'https://github.com/user-attachments/files/1/log\u0007.txt',
  ])('refuses the finish href %j (exit 1)', async (href) => {
    finishHref = href;
    const result = await run([`${base}/o/r/pull/1`, logPath]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('gave no user-attachments URL');
  });

  it('sends the storage form with the key, the policy and the file last, as the file part', async () => {
    const result = await run([`${base}/o/r/pull/1`, imagePath, '--reviewed']);
    expect(result.code).toBe(0);
    const body = seen.find((s) => s.path === '/s3')?.body ?? '';
    const names = [...body.matchAll(/\bname="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(['key', 'policy', 'file']);
    expect(body).toContain('filename="a.png"');
  });

  it.skipIf(WINDOWS)('runs as the CLI through a symlink to the script (switch off: exit 2 with a message)', () => {
    const link = join(dir, 'pr-evidence-upload-link.mjs');
    symlinkSync(SCRIPT, link);
    const child = spawnSync(process.execPath, [link, `${base}/o/r/pull/1`, imagePath], {
      env: { ...process.env, OMC_PR_EVIDENCE_UPLOAD: '' },
      encoding: 'utf8',
    });
    expect(child.status).toBe(2);
    expect(child.stderr).toContain('OMC_PR_EVIDENCE_UPLOAD=1');
  });
});
