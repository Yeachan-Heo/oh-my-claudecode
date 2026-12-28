import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';
import { cloudflarePagesAssetId, createCloudflarePagesProvider } from '../../../tools/artifact/cloudflare-pages.js';
import { collectArtifactFiles, deleteArtifact, publishArtifact, type ArtifactReceipt } from '../../../tools/artifact/core.js';
import { artifactProviders } from '../../../tools/artifact/providers.js';
import { listProjectTranscripts, type SessionTarget } from '../../session-artifacts.js';
import { redactSession, renderSessionPage, type PublishSession } from '../render-html.js';
import { publishSession } from '../publish-session.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { readSessionFile } from '../session.js';

vi.mock('../../../tools/artifact/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/artifact/core.js')>();
  // Every call passes through to the real function; one test replaces a single call to refuse the page.
  return { ...actual, collectArtifactFiles: vi.fn(actual.collectArtifactFiles) };
});

let root: string;
let fixtures: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousClaudeConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'publish-project-'));
  fixtures = mkdtempSync(join(tmpdir(), 'publish-session-'));
  // Receipts resolve through the canonical state root; a non-git root falls back to home.
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  // The transcript folder honours CLAUDE_CONFIG_DIR; a developer's value must not move the fixtures.
  delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
  rmSync(root, { recursive: true, force: true });
  rmSync(fixtures, { recursive: true, force: true });
});

const CLOUD_ENV = {
  OMC_PUBLISH: '1',
  CLOUDFLARE_ACCOUNT_ID: 'acc',
  CLOUDFLARE_API_TOKEN: 'tok-secret',
  CLOUDFLARE_PAGES_PROJECT_NAME: 'omc-demo',
};

/** Writes JSON lines the way Claude Code writes a transcript: one record per line. */
function writeJsonl(filePath: string, records: unknown[]): void {
  writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
}

/**
 * The Claude transcript of session `abc`: a user text with a script tag, an assistant text with an Anthropic key and a
 * tool call, the tool result (no text, so no message), and a plain user text. That gives three messages.
 */
function transcriptTarget(): SessionTarget {
  const filePath = join(fixtures, 'abc.jsonl');
  writeJsonl(filePath, [
    { type: 'user', sessionId: 'abc', cwd: root, message: { role: 'user', content: '<script>alert(1)</script>' } },
    {
      type: 'assistant',
      sessionId: 'abc',
      cwd: root,
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
    },
    { type: 'user', sessionId: 'abc', cwd: root, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'user', sessionId: 'abc', cwd: root, message: { role: 'user', content: 'plain' } },
  ]);
  return { filePath, sourceType: 'project-transcript', fileSessionId: 'abc' };
}

/** The SessionMetrics summary the SessionEnd hook writes to `.omc/sessions/abc.json`. It has no messages. */
function summaryTarget(): SessionTarget {
  const filePath = join(fixtures, 'summary-abc.json');
  writeFileSync(filePath, JSON.stringify({
    session_id: 'abc',
    started_at: '2026-12-20T10:00:00.000Z',
    ended_at: '2026-12-20T10:30:00.000Z',
    reason: 'other',
    duration_ms: 1800000,
    agents_spawned: 0,
    agents_completed: 0,
    modes_used: [],
  }));
  return { filePath, sourceType: 'omc-session-summary', fileSessionId: 'abc' };
}

/** A transcript that holds only a tool result and a summary line: nothing to publish. */
function emptyTranscriptTarget(): SessionTarget {
  const filePath = join(fixtures, 'empty-abc.jsonl');
  writeJsonl(filePath, [
    { type: 'user', sessionId: 'abc', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'summary', summary: 'nothing said' },
  ]);
  return { filePath, sourceType: 'project-transcript', fileSessionId: 'abc' };
}

/** A fetch that fails the test when anything calls it. */
const refusedFetch = (): typeof fetch =>
  (async () => {
    throw new Error('fetch must not be called');
  }) as unknown as typeof fetch;

interface FakeCall {
  readonly method: string;
  readonly path: string;
  readonly auth?: string;
  readonly body?: unknown;
  readonly form?: FormData;
  readonly signal?: AbortSignal | null;
  readonly search?: string;
}

interface CloudflareFakeOptions {
  /** Status of the project read; 404 (the default) means the project does not exist yet. */
  readonly projectStatus?: number;
  /** check-missing reports every hash as already present. */
  readonly allPresent?: boolean;
  /** Status of the deployment delete. */
  readonly deleteStatus?: number;
  /** The message of every failed response. */
  readonly failure?: string;
  /** Deployment IDs whose delete is refused with the failure message. */
  readonly refusedIds?: readonly string[];
  /** Deployment IDs whose delete answers 404: they are already gone. */
  readonly goneIds?: readonly string[];
}

/**
 * A fake Cloudflare API that records every call. Without `allPresent`, every asset hash comes back as missing. `newest` maps
 * each branch to its newest deployment, which Cloudflare refuses to delete.
 */
function cloudflareFake(options: CloudflareFakeOptions = {}): { fetchFn: typeof fetch; calls: FakeCall[]; newest: Map<string, string> } {
  const calls: FakeCall[] = [];
  let deployments = 0;
  const newest = new Map<string, string>();
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace('/client/v4', '');
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    const form = init?.body instanceof FormData ? init.body : undefined;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    calls.push({ method, path, auth, body: form ?? body, form, signal: init?.signal, search: url.search });
    const json = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
    const failed = (status: number) =>
      json(status, { success: false, errors: [{ code: 1, message: options.failure ?? `status ${status}` }] });
    if (method === 'GET' && path === '/accounts/acc/pages/projects/omc-demo') {
      const status = options.projectStatus ?? 404;
      return status === 200 ? json(200, { success: true, result: {} }) : failed(status);
    }
    if (method === 'POST' && path === '/accounts/acc/pages/projects') return json(200, { success: true, result: {} });
    if (path === '/accounts/acc/pages/projects/omc-demo/upload-token') return json(200, { success: true, result: { jwt: 'jwt-1' } });
    if (path === '/pages/assets/check-missing') {
      const hashes = (body as { hashes: string[] }).hashes;
      return json(200, { success: true, result: options.allPresent ? [] : hashes });
    }
    if (path === '/pages/assets/upload' || path === '/pages/assets/upsert-hashes') return json(200, { success: true, result: {} });
    if (method === 'POST' && path === '/accounts/acc/pages/projects/omc-demo/deployments') {
      // Each new deployment is the newest one of its branch until the next one of that branch is created.
      deployments += 1;
      const id = `dep-new-${deployments}`;
      newest.set(String(form?.get('branch')), id);
      return json(200, { success: true, result: { id, url: 'https://omc-demo.pages.dev' } });
    }
    if (method === 'DELETE' && path.startsWith('/accounts/acc/pages/projects/omc-demo/deployments/')) {
      const id = path.slice(path.lastIndexOf('/') + 1);
      if (options.goneIds?.includes(id)) return failed(404);
      // Cloudflare refuses to delete the newest deployment of a branch.
      if ([...newest.values()].includes(id)) {
        return json(400, { success: false, errors: [{ code: 1, message: 'cannot delete the latest deployment of a branch' }] });
      }
      const status = options.deleteStatus ?? (options.refusedIds?.includes(id) ? 400 : 200);
      return status >= 400 ? failed(status) : json(200, { success: true, result: {} });
    }
    return json(500, { success: false, errors: [{ message: `unexpected ${method} ${path}` }] });
  }) as typeof fetch;
  return { fetchFn, calls, newest };
}

/** The manifest the deployment request carried. */
function manifestOf(calls: readonly FakeCall[]): Record<string, string> {
  return JSON.parse(String(calls.find((call) => call.form)?.form?.get('manifest'))) as Record<string, string>;
}

/** A publish request for the provider, with every file as HTML. */
function publishRequest(files: Array<{ path: string; bytes: Buffer }>) {
  return {
    id: 'session-abc',
    entry: 'index.html',
    files: files.map((file) => ({ ...file, contentType: 'text/html' })),
    serverFiles: {},
    manifest: { spa: false, bindings: [], crons: [] },
  };
}

/** A transcript whose user messages are the given texts; the rest of the fixture is the one `transcriptTarget` makes. */
function textTarget(texts: string[]): SessionTarget {
  const filePath = join(fixtures, 'texts-abc.jsonl');
  writeJsonl(filePath, texts.map((text) => ({ type: 'user', sessionId: 'abc', message: { role: 'user', content: text } })));
  return { ...transcriptTarget(), filePath };
}

/** The text of every page file the fake API received: the uploaded assets and the `_headers` form field. */
async function pageTexts(calls: readonly FakeCall[]): Promise<string[]> {
  const assets = calls
    .filter((call) => call.path === '/pages/assets/upload')
    .flatMap((call) => (call.body as Array<{ value: string }>).map((item) => Buffer.from(item.value, 'base64').toString('utf8')));
  const headers = calls.find((call) => call.form)?.form?.get('_headers');
  return headers instanceof Blob ? [...assets, await headers.text()] : assets;
}

describe('T1b the page holds no secret value, quoted, assigned or JSON-encoded', () => {
  const SECRETS = ['abc123def456', 'hunter2hunter2', 'zz9topsecretvalue'];

  it('publishes the page with none of the secret values, in any form, and the final scan passes', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [
        textTarget([`API_KEY="${SECRETS[0]}"`, `password: '${SECRETS[1]}'`, `{"apiKey": "${SECRETS[2]}"}`]),
      ],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    const pages = await pageTexts(calls);
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      for (const secret of SECRETS) expect(page).not.toContain(secret);
    }
    expect(pages.join('\n')).toContain('***');
  });
});

describe('T1c the page holds no secret of the Jev masks, of the Cookie and Authorization headers, or of the separated values', () => {
  const cases: Array<[string, string, string]> = [
    ['a PEM private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEfakeZmyslone1234\n-----END RSA PRIVATE KEY-----', 'MIIEfakeZmyslone1234'],
    ['a password in a URL', 'postgres://admin:Zmyslone77@db.example.test/app', 'Zmyslone77'],
    ['a password in a URL after DATABASE_URL=', 'DATABASE_URL=postgres://admin:Zmyslone77@db.example.test/app', 'Zmyslone77'],
    ['an Authorization Basic value', 'Authorization: Basic dXNlcjpmYWtlcGFzcw==', 'dXNlcjpmYWtlcGFzcw'],
    ['an Authorization token value', 'Authorization: token fakeopaque123456', 'fakeopaque123456'],
    ['a Cookie header', 'Cookie: sid=fakecookie987654', 'fakecookie987654'],
    ['a value with a comma', 'PASSWORD=Zm,Zmyslone77', 'Zmyslone77'],
    ['a password on the next line', 'password:\n  Zmyslone77', 'Zmyslone77'],
    ['a JSON apiKey on the next line', '{\n  "apiKey":\n  "Zmyslone77ab"\n}', 'Zmyslone77ab'],
    ['a mysql password flag', 'mysql --password Zmyslone77', 'Zmyslone77'],
    ['a curl user and password', 'curl -u admin:Zmyslone77 https://x.test', 'Zmyslone77'],
    ['a password with spaces', 'password: correct horse battery', 'horse battery'],
    ['a passwd with an equals sign and spaces', 'passwd=correct horse', 'horse'],
    ['a quoted token whose second line holds the secret', 'token="fakeline one\nZmyslone88" tail', 'Zmyslone88'],
    ['a quoted password with a space after the colon, whose second line holds the secret', 'password: "fakeline one\nZmyslone88"', 'Zmyslone88'],
    ['a bot password with spaces', 'the bot password: correct horse battery', 'horse battery'],
    ['a Bearer password with spaces', 'the Bearer password: correct horse battery', 'horse battery'],
    ['a quoted password with spaces after the word Bearer', 'the Bearer password: "correct horse battery"', 'horse battery'],
    ['a JSON Bearer password label with an apiKey on the next line', '{"auth":"Bearer password: x","apiKey":\n"Zmyslone77ab"}', 'Zmyslone77ab'],
    ['a PEM key header on the line of a Bearer password label', 'the Bearer password: x -----BEGIN PRIVATE KEY-----\nMIIEfakeZmyslone1234\n-----END PRIVATE KEY-----', 'MIIEfakeZmyslone1234'],
    ['a quoted Bearer password whose closing quote is on the next line', 'the Bearer password: "correct\nhorse battery"', 'horse battery'],
    ['an Authorization Bearer token with text after it', 'Authorization: Bearer fakebearer123456 and more text', 'fakebearer123456'],
    ['a quoted password and a quoted token whose second line holds the secret', 'connect(password=pw, token="aaa\nZmyslone99")', 'Zmyslone99'],
    ['a bot token with a quoted value and a word after it', 'set bot token="<your token>" in .env', 'your token'],
    ['a quoted password flag with spaces', 'mysql --password "correct horse battery"', 'horse battery'],
    ['a Key and Value pair with a password name', '{"Key":"DB_PASSWORD","Value":"hunter2zz"}', 'hunter2zz'],
    ['a ParameterKey and ParameterValue pair with a password name', '{"ParameterKey":"DBPassword","ParameterValue":"Zmyslone77"}', 'Zmyslone77'],
    ['a password label with a trailing space and its value on the next line', 'password: \nZmyslone77', 'Zmyslone77'],
    ['a YAML block password whose value is on the next line', 'password: |\n  Zmyslone77', 'Zmyslone77'],
    ['a YAML folded password block', 'password: >-\n  Zmyslone77', 'Zmyslone77'],
    ['a YAML folded token block', 'token: >-\n  Zmyslone77', 'Zmyslone77'],
    ['a YAML literal password block, its second line', 'password: |\n  Zmyslone77\n  Zmyslone88', 'Zmyslone88'],
    ['a private key built from concatenated string lines', 'const privateKey = "-----BEGIN PRIVATE KEY-----\\n" +\n"MIIEfakeZmyslone1234\\n" +\n"-----END PRIVATE KEY-----"', 'MIIEfakeZmyslone1234'],
  ];

  it.each(cases)('masks %s on the page, and the final check passes', async (_label, text, secret) => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget([text])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    expect((await pageTexts(calls)).join('\n')).not.toContain(secret);
  });
});

describe('T1 render: a YAML block under a secret key is masked, the text around it is not', () => {
  // [label, block, secrets that must not stay, text that must stay]. Each block sits after `config:` and before a plain line.
  const cases: Array<[string, string, string[], string[]]> = [
    ['a folded password block', 'password: >-\n  Zmyslone77\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['password:']],
    ['a literal token block', 'token: |\n  Zmyslone77\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['a keep-chomping password block in a list item', '- password: >+\n    Zmyslone77\n    Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['- password:']],
    ['a space after the indicator', 'password: >- \n  Zmyslone77', ['Zmyslone77'], ['password:']],
    ['a tab and a space after the indicator', 'token: | \t\n  Zmyslone77\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['a single-quoted key', "'token': >-\n  Zmyslone77", ['Zmyslone77'], ["'token':"]],
    ['a double-quoted key', '"password": |\n  Zmyslone77\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['"password":']],
    ['a key with a secret word in its middle', 'SECRET_KEY_BASE: >-\n  Zmyslone77', ['Zmyslone77'], ['SECRET_KEY_BASE:']],
    ['a key with a plural secret word', 'secrets: |\n  Zmyslone77\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['secrets:']],
    ['a key with a space in its name', 'API key: >-\n  Zmyslone77', ['Zmyslone77'], ['API key:']],
    ['a comment after the indicator', 'token: | # the value\n  Zmyslone77', ['Zmyslone77'], ['token:']],
    ['an indentation and a chomping indicator', 'password: |2-\n  Zmyslone77\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['password:']],
    ['a blank line inside the block', 'token: >-\n  Zmyslone77\n\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['CRLF line breaks', 'token: >-\r\n  Zmyslone77\r\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['a quote prefix on each line', '> token: >-\n>   Zmyslone77\n>   Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['> token:']],
    ['a diff prefix on each line', '+password: |\n+  Zmyslone77\n+  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['+password:']],
    ['line numbers', '12: token: >-\n13:   Zmyslone77\n14:   Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['12: token:']],
    ['a tag and an anchor', 'token: !!str &a |\n  Zmyslone77\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['a JSON-escaped block', 'token: >-\\n  Zmyslone77\\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['a JSON-escaped CRLF block', 'token: |\\r\\n  Zmyslone77\\r\\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['a JSON string that opens with the header', '"token: >-\\n  Zmyslone77"', ['Zmyslone77'], ['token:']],
    ['a folded token block whose first line holds only a serialized break, and the secret after it', 'token: >-\n  \\nZmyslone77', ['Zmyslone77'], ['token:']],
    ['a literal password block whose first line holds only a serialized break, and the secret after it', 'password: |\n  \\nZmyslone77', ['Zmyslone77'], ['password:']],
    ['a header whose comment holds a serialized break, and the indented line after it', 'password: |\n  abc\ntoken: | # C:\\new\n  Zmyslone88', ['Zmyslone88'], ['password:', 'token:']],
    ['a YAML block that ends in a JSON line whose header holds a serialized break', 'password: |\n  abc\n{"cfg":"token: >-\\n  Zmyslone88"}', ['abc', 'Zmyslone88'], ['password:', 'token:']],
    ['three YAML blocks in a row, with real line breaks', 'password: |\n  Zmyslone77\ntoken: >-\n  Zmyslone88\nkey: |\n  Zmyslone99', ['Zmyslone77', 'Zmyslone88', 'Zmyslone99'], ['password:', 'token:', 'key:']],
    ['three YAML blocks in a row, with serialized line breaks', '  token: >-\\n    Zmyslone88\\n  key: |\\n    Zmyslone99\\n  password: |\\n    Zmyslone77', ['Zmyslone77', 'Zmyslone88', 'Zmyslone99'], ['password:', 'token:', 'key:']],
    ['a description block, which is not a secret', 'description: |\n  Plain description text.', [], ['description: |\n  Plain description text.']],
    ['a sentence with the word password and no block', 'Ask the admin for the password, then restart.', [], ['Ask the admin for the password, then restart.']],
    ['a serialized newline inside a real block does not end its line', "secret: |\n  printf 'a\\n'\n  Zmyslone88", ['Zmyslone88', 'printf'], ['secret:']],
    ['a serialized newline inside a real block, with a secret on both sides of it', 'token: |\n  Zmy\\nslone77', ['Zmy', 'slone77'], ['token:']],
    ['a lone carriage return inside a real block', 'token: |\n  Zmy\rslone77', ['Zmy', 'slone77'], ['token:']],
    ['a diff prefix on a dash key and on its block lines', '-password: |\n-  Zmyslone77\n-  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['-password:']],
    ['a key that opens with two dashes', '--token: |\n  Zmyslone77\n  Zmyslone88', ['Zmyslone77', 'Zmyslone88'], ['--token:']],
    ['a grep line number with a dash before a block line', '12:password: |\n13-  Zmyslone77', ['Zmyslone77'], ['12:password:']],
    ['a cat -n line with a tab after its padded number', '     1\tpassword: |\n     2\t  Zmyslone77', ['Zmyslone77'], ['password:']],
    ['a nested quote prefix on each line', '>> token: |\n>>   Zmyslone77', ['Zmyslone77'], ['>> token:']],
    ['a JSON object whose value opens with the header', '{"text":"token: >-\\n  Zmyslone77"}', ['Zmyslone77'], ['token:']],
    ['a JSON array whose second item opens with the header', '["a","token: |\\n  Zmyslone77"]', ['Zmyslone77'], ['token:']],
    ['a JSON object with a space after its colon, and a real line break', '{"text": "token: >-\n  Zmyslone77"}', ['Zmyslone77'], ['token:']],
    ['a JSON object with a space after its colon, and a serialized line break', '{"text": "token: >-\\n  Zmyslone77"}', ['Zmyslone77'], ['token:']],
    ['a JSON object with spaces and two block lines, and a real line break', '{"text": "token: |\n  Zmyslone77\n  Zmyslone88"}', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['a JSON object with spaces and two block lines, and a serialized line break', '{"text": "token: |\\n  Zmyslone77\\n  Zmyslone88"}', ['Zmyslone77', 'Zmyslone88'], ['token:']],
    ['a JSON array with spaces whose second item opens with the header, and a real line break', '["a", "token: >-\n  Zmyslone77"]', ['Zmyslone77'], ['token:']],
    ['a JSON array with spaces whose second item opens with the header, and a serialized line break', '["a", "token: >-\\n  Zmyslone77"]', ['Zmyslone77'], ['token:']],
    ['a JSON object whose header comment has a colon and a quote', '{"a":"token: >- # note: "x"\n  Zmyslone77"}', ['Zmyslone77'], ['token:']],
    ['a JSON object whose header comment has a comma and a quote', '{"a":"token: >- # a, "b"\n  Zmyslone77"}', ['Zmyslone77'], ['token:']],
    ['a JSON object whose header comment has a bracket and a quote', '{"a":"token: >- # [ "b"\n  Zmyslone77"}', ['Zmyslone77'], ['token:']],
    ['a JSON array whose first item has a colon, and whose second item opens with the header', '["a: b", "token: >-\n  Zmyslone77"]', ['Zmyslone77'], ['token:']],
    ['a JSON object whose value is an array that opens with the header', '{"list": [ "token: >-\n  Zmyslone77"]}', ['Zmyslone77'], ['token:']],
    ['a folded token block whose header comment holds a serialized break', 'token: >- # prod\\n  Zmyslone77', ['Zmyslone77'], ['token:']],
    ['a one-line JSON header whose comment holds a serialized break', '{"cfg":"token: >- # x\\n  Zmyslone77"}', ['Zmyslone77'], ['token:']],
    ['a folded token block whose lone CR is followed by a serialized break and a secret', 'token: >-\r  \\nZmyslone77', ['Zmyslone77'], ['token:']],
    ['a JSON line that ends a real block, then a header whose comment holds a serialized break', '{"cfg":"token: >-\n  abc"}\ntoken: | # C:\\new\n  Zmyslone88', ['abc', 'Zmyslone88'], ['token:']],
    ['a JSON header with a non-secret key after the secret header, and the indented line after it', '{"a":"token: >- # see, "a: |\n  Zmyslone77"}', ['Zmyslone77'], ['token:']],
    ['a secret header followed by a shallower header on the next piece, and the indented line after it', '  token: | # x\\npassword: |\n  Sekret', ['Sekret'], ['token:', 'password:']],
    ['a long comment of spaces before a lone CR, and the indented line after it', 'token: | #' + ' '.repeat(20000) + '\r  Zmyslone77', ['Zmyslone77'], ['token:']],
    ['three blocks in a row, the last two with a JSON header and a serialized break', 'password: |\n  abc\n{"cfg":"token: >-\\n  Zmyslone88"}\n{"cfg":"apiKey: |\\n  Zmyslone89"}', ['abc', 'Zmyslone88', 'Zmyslone89'], ['token:', 'apiKey:']],
    ['a line ending with an arrow, and the code below it', 'items.forEach((key) =>\n  run(key);', [], ['items.forEach((key) =>', '  run(key);']],
    ['a Rust match arm with an arrow', 'Some(token) =>\n  handle(token);', [], ['Some(token) =>', '  handle(token);']],
    ['a test callback with an arrow', "test('passes', async () =>\n  run();", [], ["test('passes', async () =>", '  run();']],
  ];
  it.each(cases)('masks or keeps %s', (_label, block, secrets, kept) => {
    const session: PublishSession = {
      id: 'abc',
      title: 'Demo',
      messages: [{ role: 'user', text: `config:\n${block}\nplain text after the block` }],
    };
    const text = redactSession(session).session.messages[0]?.text ?? '';
    for (const secret of secrets) expect(text).not.toContain(secret);
    for (const part of kept) expect(text).toContain(part);
    expect(text).toContain('config:\n');
    expect(text).toMatch(/\nplain text after the block$/);
  });

  it('leaves code with an arrow exactly as it was', () => {
    const code = 'items.forEach((key) =>\n  run(key);\n});\nSome(token) =>\n  handle(token);';
    const session: PublishSession = { id: 'abc', title: 'Demo', messages: [{ role: 'user', text: code }] };
    expect(redactSession(session).session.messages[0]?.text).toBe(code);
  });
});

describe('T1d a staging folder that cannot be made ends the publish with an error result', () => {
  it('returns exit 1 and sends nothing when the state folder is a file', async () => {
    writeFileSync(join(root, '.omc'), 'not a folder');
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget(['hello'])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('Publish failed');
    expect(calls).toHaveLength(0);
  });
});

describe('T1 render: escaped content, masked keys, strict headers', () => {
  it('escapes the script, masks the key, and sends a CSP that allows only inline styles', () => {
    const session: PublishSession = {
      id: 'abc',
      title: 'Demo',
      messages: [
        { role: 'user', text: '<script>alert(1)</script>' },
        { role: 'assistant', text: 'key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA' },
        { role: 'user', text: 'plain' },
      ],
    };
    const masked = redactSession(session);
    expect(masked.masks).toBe(1);
    const files = renderSessionPage(masked.session);
    const html = files['index.html'] ?? '';
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('key sk-ant-***');
    expect(html).not.toContain('sk-ant-api03');
    expect(html).not.toContain('<script');
    expect(files['_headers']).toContain("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'");
    expect(files['_headers']).toContain('X-Robots-Tag: noindex');
    expect(files['_headers']).toContain('Referrer-Policy: no-referrer');
  });
});

describe('T1 render: the session id in the title and the heading is not masked', () => {
  it('keeps a UUID session id whole, with no mask counted', () => {
    const id = '3f2b9c1e-8a4d-4e6f-9b7a-1c2d3e4f5a6b';
    const masked = redactSession({ id, title: `Session ${id}`, messages: [{ role: 'user', text: 'plain' }] });
    expect(masked.masks).toBe(0);
    const html = renderSessionPage(masked.session)['index.html'] ?? '';
    expect(html).toContain(`<title>Session ${id}&#8203;</title>`);
    expect(html).toContain(`<h1>Session ${id}&#8203;</h1>`);
  });
});

describe('T2b ordinary code does not block the publish', () => {
  const texts = ['const key: string = load()', 'tokens: 1200', 'PASS: 12'];

  it('refuses nothing: the consent step and the publish both pass, and the page keeps the code with its values masked', async () => {
    const consent = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget(texts)],
      confirm: false,
      env: CLOUD_ENV,
      fetchFn: refusedFetch(),
    });
    expect(consent.exitCode).toBe(2);
    expect(consent.lines.join('\n')).toContain('3 message(s)');

    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget(texts)],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    const page = (await pageTexts(calls)).join('\n');
    expect(page).toContain('const key: ****');
    expect(page).toContain('tokens: ****');
    expect(page).toContain('PASS: ****');
  });

  it.each(['I renamed the bot', 'see Dependabot', 'the token bearer', 'bump by dependabot\n'])(
    'publishes a message that ends with %j, where the Bot and Bearer rules find no value',
    async (text) => {
      const { fetchFn } = cloudflareFake({ projectStatus: 200 });
      const result = await publishSession({
        projectRoot: root,
        sessionId: 'abc',
        targets: [textTarget([text])],
        confirm: true,
        env: CLOUD_ENV,
        fetchFn,
      });
      expect(result.exitCode).toBe(0);
    },
  );

  it.each(['fix the telegram bot handler', 'close the Dependabot PR', 'Authorization: Bearer abc123def456'])(
    'publishes a message whose Bot or Bearer value is masked, %j',
    async (text) => {
      const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
      const result = await publishSession({
        projectRoot: root,
        sessionId: 'abc',
        targets: [textTarget([text])],
        confirm: true,
        env: CLOUD_ENV,
        fetchFn,
      });
      expect(result.exitCode).toBe(0);
      expect((await pageTexts(calls)).join('\n')).not.toContain('abc123def456');
    },
  );

  it.each([
    ['export API_KEY=\\"zmyslone123\\"', 'zmyslone123'],
    ['sh -c "export TOKEN=\\"$TOKEN\\""', '$TOKEN'],
  ])('publishes the quoted code %j with its value masked', async (text, secret) => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget([text])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    expect((await pageTexts(calls)).join('\n')).not.toContain(secret);
  });
});

describe('T2 local record without Cloudflare credentials', () => {
  it('writes a local receipt and sends nothing', async () => {
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: true,
      env: { OMC_PUBLISH: '1' },
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(0);
    const receipt = JSON.parse(readFileSync(join(root, '.omc', 'artifacts', 'session-abc.json'), 'utf8')) as Record<string, unknown>;
    expect(receipt.status).toBe('local');
    expect(receipt.url).toBe('');
    expect(JSON.stringify(receipt)).not.toContain('tok-secret');
  });
});

describe('T3 Direct Upload with a fake Cloudflare API', () => {
  it('reads or creates the project, uploads missing assets, then deploys the manifest', async () => {
    const { fetchFn, calls } = cloudflareFake();

    // The folder the publish renders does not exist yet; the test drives the provider through the orchestrator.
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: true,
      env: { ...CLOUD_ENV, OMC_PUBLISH_CREATE_PROJECT: '1' },
      fetchFn,
    });

    expect(result.exitCode).toBe(0);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /accounts/acc/pages/projects/omc-demo',
      'POST /accounts/acc/pages/projects',
      'GET /accounts/acc/pages/projects/omc-demo/upload-token',
      'POST /pages/assets/check-missing',
      'POST /pages/assets/upload',
      'POST /pages/assets/upsert-hashes',
      'POST /accounts/acc/pages/projects/omc-demo/deployments',
    ]);
    const manifest = manifestOf(calls);
    // The page is the only asset; _headers goes in its own form field, with the security headers the page relies on.
    expect(Object.keys(manifest)).toEqual(['/index.html']);
    const headers = calls.find((call) => call.form)?.form?.get('_headers');
    expect(headers).toBeInstanceOf(Blob);
    expect(await (headers as Blob).text()).toContain('X-Robots-Tag: noindex');
    expect(Object.values(manifest).every((key) => /^[0-9a-f]{32}$/.test(key))).toBe(true);
    expect(calls[2]?.auth).toBe('Bearer tok-secret');
    expect(calls[4]?.auth).toBe('Bearer jwt-1');
    const receipt = JSON.parse(readFileSync(join(root, '.omc', 'artifacts', 'session-abc.json'), 'utf8')) as Record<string, unknown>;
    expect(receipt.status).toBe('published');
    expect(receipt.url).toBe('https://omc-demo.pages.dev');
    expect(readFileSync(join(root, '.omc', 'artifacts', 'session-abc.json'), 'utf8')).not.toContain('tok-secret');
    expect(result.lines.join('\n')).not.toContain('tok-secret');
  });
});

describe('T3b Direct Upload: the requests the provider makes', () => {
  const index = [{ path: 'index.html', bytes: Buffer.from('hi') }];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips the upload of an asset the account already has', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200, allPresent: true });
    const result = await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).publish(publishRequest(index));
    expect(result.status).toBe('published');
    const paths = calls.map((call) => call.path);
    expect(paths).not.toContain('/pages/assets/upload');
    expect(paths).toContain('/pages/assets/upsert-hashes');
  });

  it('refuses a missing project unless OMC_PUBLISH_CREATE_PROJECT=1, and creates nothing', async () => {
    const { fetchFn, calls } = cloudflareFake();
    await expect(createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).publish(publishRequest(index))).rejects.toThrow(
      'OMC_PUBLISH_CREATE_PROJECT=1',
    );
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /accounts/acc/pages/projects/omc-demo']);
  });

  it('stops at a project read that fails with other than 404, and creates nothing', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 403, failure: 'forbidden' });
    const env = { ...CLOUD_ENV, OMC_PUBLISH_CREATE_PROJECT: '1' };
    await expect(createCloudflarePagesProvider({ env, fetchFn }).publish(publishRequest(index))).rejects.toThrow('returned 403: forbidden');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /accounts/acc/pages/projects/omc-demo']);
  });

  it('sends at most 100 assets in one upload request', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const files = Array.from({ length: 101 }, (_, number) => ({ path: `file-${number}.txt`, bytes: Buffer.from(String(number)) }));
    await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).publish(publishRequest(files));
    const uploads = calls.filter((call) => call.path === '/pages/assets/upload');
    expect(uploads.map((call) => (call.body as unknown[]).length)).toEqual([100, 1]);
  });

  it('uploads each missing asset as base64 under its asset key, with its content type, using the upload token', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).publish(publishRequest(index));
    const upload = calls.find((call) => call.path === '/pages/assets/upload');
    const key = cloudflarePagesAssetId(index[0] as { path: string; bytes: Buffer });
    expect(upload?.body).toEqual([{ key, value: 'aGk=', metadata: { contentType: 'text/html' }, base64: true }]);
    expect(upload?.auth).toBe('Bearer jwt-1');
  });

  it('sends CLOUDFLARE_PAGES_BRANCH as the deployment branch and as the production branch of a new project', async () => {
    const { fetchFn, calls } = cloudflareFake();
    const env = { ...CLOUD_ENV, CLOUDFLARE_PAGES_BRANCH: 'preview', OMC_PUBLISH_CREATE_PROJECT: '1' };
    await createCloudflarePagesProvider({ env, fetchFn }).publish(publishRequest(index));
    const create = calls.find((call) => call.method === 'POST' && call.path === '/accounts/acc/pages/projects');
    expect(create?.body).toEqual({ name: 'omc-demo', production_branch: 'preview' });
    expect(calls.find((call) => call.form)?.form?.get('branch')).toBe('preview');
  });

  it('gives every request a timeout signal, so a stalled request cannot hang the publish', async () => {
    const timeouts: number[] = [];
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeouts.push(ms);
      return new AbortController().signal;
    });
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).publish(publishRequest(index));
    expect(calls.every((call) => call.signal instanceof AbortSignal)).toBe(true);
    expect(timeouts).toHaveLength(calls.length);
    expect(timeouts).toContain(300_000);
  });

  it.each(['tok FAKE SECRET', 'tok\tFAKE', 'tok\u0000FAKE'])(
    'refuses a token with a white or control character before any request, and does not show it',
    async (token) => {
      const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
      const env = { ...CLOUD_ENV, CLOUDFLARE_API_TOKEN: token };
      const error = await createCloudflarePagesProvider({ env, fetchFn }).publish(publishRequest(index)).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('CLOUDFLARE_API_TOKEN');
      expect((error as Error).message).not.toMatch(/FAKE|SECRET/);
      expect(calls).toEqual([]);
    },
  );

  it('ends a request that never answers when its timeout fires', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new Error('timed out')));
    const stalled = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal?.reason));
      })) as typeof fetch;
    await expect(createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: stalled }).publish(publishRequest(index))).rejects.toThrow(
      'timed out',
    );
  });
});

/** The requests of a removal's placeholder page: the upload and deployment calls of a publish, without the project read. */
const placeholderCalls = [
  'GET /accounts/acc/pages/projects/omc-demo/upload-token',
  'POST /pages/assets/check-missing',
  'POST /pages/assets/upload',
  'POST /pages/assets/upsert-hashes',
  'POST /accounts/acc/pages/projects/omc-demo/deployments',
];
/** The only page a removal uploads: empty, with no content of the session. */
const PLACEHOLDER = '<!doctype html>\n<meta charset="utf-8">\n<title></title>\n';

describe('T3c delete of the Cloudflare Pages deployment', () => {
  const receipt = {
    id: 'session-abc',
    status: 'published' as const,
    provider: 'cloudflare-pages',
    target: 'cloudflare-pages:acc/omc-demo',
    url: 'https://omc-demo.pages.dev',
    objects: ['index.html'],
    state: { project: 'omc-demo', branch: 'main', deploymentId: 'dep-1' },
    updated: '2026-12-20T10:00:00.000Z',
  };

  it('deletes the deployment the receipt names with force, and publishes no placeholder when it is not the newest', async () => {
    const { fetchFn, calls } = cloudflareFake();
    await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).remove(receipt);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'DELETE /accounts/acc/pages/projects/omc-demo/deployments/dep-1',
    ]);
    expect(calls[0]?.search).toBe('?force=true');
    expect(calls[0]?.auth).toBe('Bearer tok-secret');
    expect(calls.some((call) => call.form !== undefined)).toBe(false);
  });

  it('keeps the receipt when Cloudflare refuses the delete', async () => {
    const { fetchFn } = cloudflareFake({ deleteStatus: 400, failure: 'cannot delete the active deployment' });
    mkdirSync(join(root, '.omc', 'artifacts'), { recursive: true });
    writeFileSync(join(root, '.omc', 'artifacts', 'session-abc.json'), JSON.stringify(receipt));
    vi.stubGlobal('fetch', fetchFn);
    const deps = { root, providers: artifactProviders(CLOUD_ENV) };
    await expect(deleteArtifact('session-abc', deps)).rejects.toThrow('cannot delete the active deployment');
    expect(existsSync(join(root, '.omc', 'artifacts', 'session-abc.json'))).toBe(true);
  });
});

describe('T3d a published session is removed through the production provider map', () => {
  const receipt = {
    id: 'session-abc',
    status: 'published',
    provider: 'cloudflare-pages',
    target: 'cloudflare-pages:acc/omc-demo',
    url: 'https://omc-demo.pages.dev',
    objects: ['index.html'],
    state: { project: 'omc-demo', branch: 'main', deploymentId: 'dep-1' },
    updated: '2026-12-20T10:00:00.000Z',
  };
  const receiptFile = () => join(root, '.omc', 'artifacts', 'session-abc.json');

  beforeEach(() => {
    mkdirSync(join(root, '.omc', 'artifacts'), { recursive: true });
    writeFileSync(receiptFile(), JSON.stringify(receipt));
  });

  it('deletes the deployment and then the receipt when the switch and the credentials are set', async () => {
    const { fetchFn, calls } = cloudflareFake();
    vi.stubGlobal('fetch', fetchFn);
    const result = await deleteArtifact('session-abc', { root, providers: artifactProviders(CLOUD_ENV) });
    expect(result).toContain('Deleted session-abc from Cloudflare Pages');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'DELETE /accounts/acc/pages/projects/omc-demo/deployments/dep-1',
    ]);
    expect(existsSync(receiptFile())).toBe(false);
  });

  it('artifact_publish refuses cloudflare-pages before any request and names omc publish', async () => {
    // The describe's beforeEach records a published receipt; the refusal is tested for a session with no receipt yet.
    rmSync(join(root, '.omc', 'artifacts', 'session-abc.json'), { force: true });
    mkdirSync(join(root, 'site'));
    writeFileSync(join(root, 'site', 'index.html'), '<h1>hi</h1>');
    const fake = cloudflareFake({ projectStatus: 200 });
    vi.stubGlobal('fetch', fake.fetchFn);
    const providers = artifactProviders(CLOUD_ENV);
    await expect(
      publishArtifact({ dir: 'site', provider: 'cloudflare-pages', id: 'session-abc', confirm_public: true }, { root, providers }),
    ).rejects.toThrow('omc publish');
    expect(fake.calls).toEqual([]);
    expect(existsSync(join(root, '.omc', 'artifacts', 'session-abc.json'))).toBe(false);
  });

  it('is registered without OMC_PUBLISH=1, so a published session can still be removed', async () => {
    const fake = cloudflareFake();
    vi.stubGlobal('fetch', fake.fetchFn);
    const providers = artifactProviders({ ...CLOUD_ENV, OMC_PUBLISH: '' });
    const result = await deleteArtifact('session-abc', { root, providers });
    expect(result).toContain('Deleted session-abc from Cloudflare Pages');
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'DELETE /accounts/acc/pages/projects/omc-demo/deployments/dep-1',
    ]);
    expect(existsSync(receiptFile())).toBe(false);
  });
});

describe('T3e a new publish replaces the previous page of the session', () => {
  const index = [{ path: 'index.html', bytes: Buffer.from('hi') }];
  const previous = (state: Record<string, unknown>): ArtifactReceipt => ({
    id: 'session-abc',
    status: 'published',
    provider: 'cloudflare-pages',
    target: 'cloudflare-pages:acc/omc-demo',
    url: 'https://omc-demo.pages.dev',
    objects: ['index.html'],
    state,
    updated: '2026-12-20T10:00:00.000Z',
  });

  it('deletes the deployment the previous receipt names, after the new deployment is created', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).publish({
      ...publishRequest(index),
      previous: previous({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-0' }),
    });
    const order = calls.map((call) => `${call.method} ${call.path}`);
    const created = order.indexOf('POST /accounts/acc/pages/projects/omc-demo/deployments');
    expect(order.indexOf('DELETE /accounts/acc/pages/projects/omc-demo/deployments/dep-0')).toBeGreaterThan(created);
    expect(result.state).toEqual({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-new-1', retired: [] });
  });

  it('keeps a previous deployment that Cloudflare refuses to delete, and the next remove deletes it', async () => {
    const refused = cloudflareFake({ projectStatus: 200, deleteStatus: 400, failure: 'refused' });
    const result = await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: refused.fetchFn }).publish({
      ...publishRequest(index),
      previous: previous({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-0', retired: [{ id: 'dep-00', branch: 'main' }] }),
    });
    expect(result.state).toEqual({
      project: 'omc-demo',
      branch: 'main',
      deploymentId: 'dep-new-1',
      retired: [
        { id: 'dep-0', branch: 'main' },
        { id: 'dep-00', branch: 'main' },
      ],
    });
    expect(result.leftPublic).toEqual(['dep-0', 'dep-00']);

    const later = cloudflareFake();
    await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: later.fetchFn }).remove(
      previous({
        project: 'omc-demo',
        branch: 'main',
        deploymentId: 'dep-1',
        retired: [
          { id: 'dep-0', branch: 'main' },
          { id: 'dep-00', branch: 'main' },
        ],
      }),
    );
    expect(later.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'DELETE /accounts/acc/pages/projects/omc-demo/deployments/dep-1',
      'DELETE /accounts/acc/pages/projects/omc-demo/deployments/dep-0',
      'DELETE /accounts/acc/pages/projects/omc-demo/deployments/dep-00',
    ]);
  });
  it('refuses a previous receipt of this project that names no branch, before any request', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    await expect(
      createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).publish({
        ...publishRequest(index),
        previous: previous({ project: 'omc-demo', deploymentId: 'dep-0' }),
      }),
    ).rejects.toThrow('not valid');
    expect(calls).toEqual([]);
  });
});

describe('T3f a publish names an earlier page that stays public, and records the new one before it deletes the old one', () => {
  const receiptFile = () => join(root, '.omc', 'artifacts', 'session-abc.json');
  const writePreviousReceipt = (state: Record<string, unknown>) => {
    mkdirSync(join(root, '.omc', 'artifacts'), { recursive: true });
    writeFileSync(
      receiptFile(),
      JSON.stringify({
        id: 'session-abc',
        status: 'published',
        provider: 'cloudflare-pages',
        target: 'cloudflare-pages:acc/omc-demo',
        url: 'https://omc-demo.pages.dev',
        objects: ['index.html'],
        state,
        updated: '2026-12-20T10:00:00.000Z',
      }),
    );
  };
  const publishWith = (fetchFn: typeof fetch) =>
    publishSession({ projectRoot: root, sessionId: 'abc', targets: [transcriptTarget()], confirm: true, env: CLOUD_ENV, fetchFn });

  it('names the earlier deployment in the publish output and keeps it in the receipt', async () => {
    writePreviousReceipt({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-0' });
    const { fetchFn } = cloudflareFake({ projectStatus: 200, deleteStatus: 400, failure: 'refused' });
    const result = await publishWith(fetchFn);
    expect(result.exitCode).toBe(0);
    expect(result.lines.join('\n')).toContain('could not be deleted and stay public: dep-0');
    const receipt = JSON.parse(readFileSync(receiptFile(), 'utf8')) as { state: unknown };
    expect(receipt.state).toEqual({
      project: 'omc-demo',
      branch: 'main',
      deploymentId: 'dep-new-1',
      retired: [{ id: 'dep-0', branch: 'main' }],
    });
  });

  it('adds no warning when the earlier deployment is deleted', async () => {
    writePreviousReceipt({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-0' });
    const { fetchFn } = cloudflareFake({ projectStatus: 200 });
    const result = await publishWith(fetchFn);
    expect(result.exitCode).toBe(0);
    expect(result.lines.join('\n')).not.toContain('stay public');
  });

  it('has the new deployment in the receipt on disk while the earlier one is being deleted', async () => {
    writePreviousReceipt({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-0' });
    const { fetchFn } = cloudflareFake({ projectStatus: 200 });
    // What the receipt on disk holds at the moment of each delete: an interrupted publish leaves this record behind.
    const onDisk: string[] = [];
    const watched = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'DELETE') onDisk.push(readFileSync(receiptFile(), 'utf8'));
      return fetchFn(input, init);
    }) as typeof fetch;
    await publishWith(watched);
    expect(onDisk).toHaveLength(1);
    expect((JSON.parse(onDisk[0] ?? '{}') as { state: unknown }).state).toEqual({
      project: 'omc-demo',
      branch: 'main',
      deploymentId: 'dep-new-1',
      retired: [{ id: 'dep-0', branch: 'main' }],
    });
  });
});

describe('T3g a removal names what it kept and refuses a receipt that is not this project', () => {
  const receipt = (state: Record<string, unknown>): ArtifactReceipt => ({
    id: 'session-abc',
    status: 'published',
    provider: 'cloudflare-pages',
    target: 'cloudflare-pages:acc/omc-demo',
    url: 'https://omc-demo.pages.dev',
    objects: ['index.html'],
    state,
    updated: '2026-12-20T10:00:00.000Z',
  });

  it.each([
    ['another project', { project: 'other-project', branch: 'main', deploymentId: 'dep-1' }],
    ['a deployment ID with a path part', { project: 'omc-demo', branch: 'main', deploymentId: '../dep-1' }],
    ['a retired ID with a space', { project: 'omc-demo', branch: 'main', deploymentId: 'dep-1', retired: [{ id: 'dep 0', branch: 'main' }] }],
    ['a retired entry that is only an ID', { project: 'omc-demo', branch: 'main', deploymentId: 'dep-1', retired: ['dep-0'] }],
    ['a retired entry without a branch', { project: 'omc-demo', branch: 'main', deploymentId: 'dep-1', retired: [{ id: 'dep-0' }] }],
  ])('refuses %s before any request', async (_label, state) => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    await expect(createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).remove(receipt(state))).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('keeps going after a refused delete, and names what stays public', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200, refusedIds: ['dep-0'], failure: 'refused' });
    const removal = createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).remove(
      receipt({
        project: 'omc-demo',
        branch: 'main',
        deploymentId: 'dep-1',
        retired: [
          { id: 'dep-0', branch: 'main' },
          { id: 'dep-00', branch: 'main' },
        ],
      }),
    );
    await expect(removal).rejects.toThrow('Still public: dep-0');
    expect(calls.map((call) => call.path)).toContain('/accounts/acc/pages/projects/omc-demo/deployments/dep-00');
  });
});

describe('T3h a removal publishes a placeholder only on a branch where Cloudflare refuses a delete', () => {
  const index = [{ path: 'index.html', bytes: Buffer.from('hi') }];
  const PREVIEW_ENV = { ...CLOUD_ENV, CLOUDFLARE_PAGES_BRANCH: 'preview' };
  const dep = (id: string) => `DELETE /accounts/acc/pages/projects/omc-demo/deployments/${id}`;
  const receiptOf = (state: Record<string, unknown>): ArtifactReceipt => ({
    id: 'session-abc',
    status: 'published',
    provider: 'cloudflare-pages',
    target: 'cloudflare-pages:acc/omc-demo',
    url: 'https://omc-demo.pages.dev',
    objects: ['index.html'],
    state,
    updated: '2026-12-20T10:00:00.000Z',
  });

  it('puts the placeholder on the branch of the receipt, not on the branch of the environment', async () => {
    const fake = cloudflareFake({ projectStatus: 200 });
    const published = await createCloudflarePagesProvider({ env: PREVIEW_ENV, fetchFn: fake.fetchFn }).publish(publishRequest(index));
    const before = fake.calls.length;
    await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: fake.fetchFn }).remove(receiptOf(published.state as Record<string, unknown>));
    const removal = fake.calls.slice(before);
    expect(removal.map((call) => `${call.method} ${call.path}`)).toEqual([dep('dep-new-1'), ...placeholderCalls, dep('dep-new-1')]);
    expect(removal.find((call) => call.form)?.form?.get('branch')).toBe('preview');
  });

  it('does not take a request timeout on a deployment that is not the newest for a refusal: no placeholder, and the page stays', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200, deleteStatus: 408, failure: 'request timeout' });
    await expect(
      createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).remove(receiptOf({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-1' })),
    ).rejects.toThrow('Still public: dep-1');
    expect(calls.some((call) => call.form !== undefined)).toBe(false);
  });

  it('deletes an earlier deployment that is not the newest without a placeholder, and the newer page stays', async () => {
    const fake = cloudflareFake({ projectStatus: 200 });
    const provider = createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: fake.fetchFn });
    const older = await provider.publish(publishRequest(index));
    const newer = await provider.publish(publishRequest(index));
    const before = fake.calls.length;
    await provider.remove(receiptOf(older.state as Record<string, unknown>));
    expect(fake.calls.slice(before).map((call) => `${call.method} ${call.path}`)).toEqual([dep('dep-new-1')]);
    expect(fake.newest.get('main')).toBe((newer.state as { deploymentId: string }).deploymentId);
  });

  it('publishes the placeholder only after Cloudflare refuses to delete the newest deployment, then deletes it', async () => {
    const fake = cloudflareFake({ projectStatus: 200 });
    const published = await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: fake.fetchFn }).publish(publishRequest(index));
    const before = fake.calls.length;
    await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: fake.fetchFn }).remove(receiptOf(published.state as Record<string, unknown>));
    const removal = fake.calls.slice(before);
    expect(removal.map((call) => `${call.method} ${call.path}`)).toEqual([dep('dep-new-1'), ...placeholderCalls, dep('dep-new-1')]);
    expect(removal[0]?.search).toBe('?force=true');
    expect(removal.find((call) => call.form)?.form?.get('branch')).toBe('main');
    expect(await pageTexts(removal)).toEqual([PLACEHOLDER]);
  });

  it('puts each placeholder on the branch of the refused deployment, not on the branch of the environment', async () => {
    const fake = cloudflareFake({ projectStatus: 200 });
    const preview = await createCloudflarePagesProvider({ env: PREVIEW_ENV, fetchFn: fake.fetchFn }).publish(publishRequest(index));
    // The second publish of the session moves it to main; the preview deployment is refused and stays in the receipt.
    const main = await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: fake.fetchFn }).publish({
      ...publishRequest(index),
      previous: receiptOf(preview.state as Record<string, unknown>),
    });
    expect(main.state).toEqual({
      project: 'omc-demo',
      branch: 'main',
      deploymentId: 'dep-new-2',
      retired: [{ id: 'dep-new-1', branch: 'preview' }],
    });
    const before = fake.calls.length;
    await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: fake.fetchFn }).remove(receiptOf(main.state as Record<string, unknown>));
    const removal = fake.calls.slice(before);
    expect(removal.map((call) => `${call.method} ${call.path}`)).toEqual([
      dep('dep-new-2'),
      dep('dep-new-1'),
      ...placeholderCalls,
      dep('dep-new-2'),
      ...placeholderCalls,
      dep('dep-new-1'),
    ]);
    expect(removal.filter((call) => call.form !== undefined).map((call) => call.form?.get('branch'))).toEqual(['main', 'preview']);
  });

  it.each([401, 403, 429, 500])('publishes no placeholder when Cloudflare answers the delete with %i', async (status) => {
    const { fetchFn, calls } = cloudflareFake({ deleteStatus: status, failure: 'not allowed' });
    await expect(
      createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn }).remove(receiptOf({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-1' })),
    ).rejects.toThrow('Still public: dep-1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([dep('dep-1')]);
  });

  it('publishes no placeholder when the delete of the newest deployment fails in the network', async () => {
    const fake = cloudflareFake({ projectStatus: 200 });
    const published = await createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: fake.fetchFn }).publish(publishRequest(index));
    const offline = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw new TypeError('fetch failed');
      return fake.fetchFn(input, init);
    }) as typeof fetch;
    const before = fake.calls.length;
    await expect(
      createCloudflarePagesProvider({ env: CLOUD_ENV, fetchFn: offline }).remove(receiptOf(published.state as Record<string, unknown>)),
    ).rejects.toThrow('fetch failed');
    expect(fake.calls.slice(before)).toEqual([]);
  });

  it('counts a delete that answers 404 as deleted, so a retry ends and removes the receipt', async () => {
    mkdirSync(join(root, '.omc', 'artifacts'), { recursive: true });
    const file = join(root, '.omc', 'artifacts', 'session-abc.json');
    writeFileSync(
      file,
      JSON.stringify(receiptOf({ project: 'omc-demo', branch: 'main', deploymentId: 'dep-1', retired: [{ id: 'dep-0', branch: 'main' }] })),
    );
    const fake = cloudflareFake({ goneIds: ['dep-1'] });
    vi.stubGlobal('fetch', fake.fetchFn);
    const result = await deleteArtifact('session-abc', { root, providers: artifactProviders(CLOUD_ENV) });
    expect(result).toContain('Deleted session-abc from Cloudflare Pages');
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([dep('dep-1'), dep('dep-0')]);
    expect(existsSync(file)).toBe(false);
  });
});

describe('T7 omc publish through the program', () => {
  const repoRoot = join(__dirname, '..', '..', '..', '..');
  const CLOUD_VARS = ['CLAUDE_CONFIG_DIR', 'CLOUDFLARE_ACCOUNT_ID', 'CF_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CLOUDFLARE_PAGES_PROJECT_NAME', 'OMC_PUBLISH_CREATE_PROJECT', 'OMC_SECURITY'];

  /** Runs `omc publish` as the CLI does, with no Cloudflare credentials, so nothing leaves the machine. */
  const runPublish = (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, OMC_PUBLISH: '1' };
    for (const name of CLOUD_VARS) delete env[name];
    return spawnSync(
      process.execPath,
      ['--import', join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs'), join(repoRoot, 'src', 'cli', 'index.ts'), 'publish', ...args],
      { cwd: options.cwd ?? root, env: { ...env, ...options.env }, encoding: 'utf-8', timeout: 120_000 },
    );
  };

  beforeEach(() => {
    const claudeDir = join(root, '.claude', 'projects', encodeProjectPath(root));
    mkdirSync(claudeDir, { recursive: true });
    writeJsonl(join(claudeDir, 'abc.jsonl'), [{ type: 'user', sessionId: 'abc', message: { role: 'user', content: 'hello there' } }]);
  });

  it('exits 2 and writes nothing without --yes, and records the session locally with --yes', () => {
    const consent = runPublish(['abc']);
    expect(consent.status).toBe(2);
    expect(existsSync(join(root, '.omc', 'artifacts'))).toBe(false);

    const confirmed = runPublish(['abc', '--yes']);
    expect(confirmed.status).toBe(0);
    expect(existsSync(join(root, '.omc', 'artifacts', 'session-abc.json'))).toBe(true);
  }, 180_000);

  it('publishes with --yes under OMC_SECURITY=strict from a subfolder, and leaves no staging folder', () => {
    expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0);
    const subfolder = join(root, 'deep', 'folder');
    mkdirSync(subfolder, { recursive: true });
    const confirmed = runPublish(['abc', '--yes'], { cwd: subfolder, env: { OMC_SECURITY: 'strict' } });
    expect(confirmed.status).toBe(0);
    expect(existsSync(join(root, '.omc', 'artifacts', 'session-abc.json'))).toBe(true);
    expect(readdirSync(join(root, '.omc')).filter((name) => name.startsWith('publish-'))).toEqual([]);
  }, 180_000);

  it('refuses an invalid session id even with --yes, and writes nothing', () => {
    expect(runPublish(['../abc', '--yes']).status).toBe(1);
    expect(existsSync(join(root, '.omc', 'artifacts'))).toBe(false);
  }, 180_000);
});

describe('T6 records that are not what the user typed', () => {
  it('leaves out sidechain, meta and compact-summary records from the messages', () => {
    const filePath = join(fixtures, 'flags-abc.jsonl');
    writeJsonl(filePath, [
      { type: 'user', sessionId: 'abc', message: { role: 'user', content: 'typed' } },
      { type: 'user', sessionId: 'abc', isSidechain: true, message: { role: 'user', content: 'subagent prompt' } },
      { type: 'assistant', sessionId: 'abc', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent reply' }] } },
      { type: 'user', sessionId: 'abc', isMeta: true, message: { role: 'user', content: 'expanded skill prompt' } },
      { type: 'user', sessionId: 'abc', isCompactSummary: true, message: { role: 'user', content: 'compaction summary' } },
      { type: 'assistant', sessionId: 'abc', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
    ]);
    const session = readSessionFile({ filePath, sourceType: 'project-transcript', fileSessionId: 'abc' });
    expect(session.messages).toEqual([
      { role: 'user', text: 'typed' },
      { role: 'assistant', text: 'answer' },
    ]);
  });
});

describe('the page is checked in site/, and the staging folder ignores itself', () => {
  it('checks site/ inside a folder whose .gitignore is *, before consent, and sends nothing without --yes', async () => {
    const real = await vi.importActual<typeof import('../../../tools/artifact/core.js')>('../../../tools/artifact/core.js');
    const seen: Array<{ folder: string; gitignore: string; index: boolean }> = [];
    vi.mocked(collectArtifactFiles).mockImplementationOnce((dir: string) => {
      seen.push({
        folder: dir.split(/[\\/]/).pop() ?? '',
        gitignore: readFileSync(join(dir, '..', '.gitignore'), 'utf8'),
        index: existsSync(join(dir, 'index.html')),
      });
      return real.collectArtifactFiles(dir);
    });
    const fetchFn = vi.fn(refusedFetch()) as unknown as typeof fetch;
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: false,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(2);
    expect(seen).toEqual([{ folder: 'site', gitignore: '*\n', index: true }]);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(readdirSync(join(root, '.omc')).filter((name) => name.startsWith('publish-'))).toEqual(['publish-preview-session-abc']);
  });

  it('refuses a page that the check finds a credential in, without --yes: exit 1 and no request', async () => {
    vi.mocked(collectArtifactFiles).mockImplementationOnce(() => {
      throw new Error('index.html contains a token that looks like a credential; remove it before publishing.');
    });
    const fetchFn = vi.fn(refusedFetch()) as unknown as typeof fetch;
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: false,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('contains a token');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('the staging folder', () => {
  const staged = (): string[] =>
    existsSync(join(root, '.omc')) ? readdirSync(join(root, '.omc')).filter((name) => name.startsWith('publish-')) : [];
  const run = (env: NodeJS.ProcessEnv, fetchFn: typeof fetch, confirm: boolean) =>
    publishSession({ projectRoot: root, sessionId: 'abc', targets: [transcriptTarget()], confirm, env, fetchFn });

  it('is removed after a publish', async () => {
    const result = await run(CLOUD_ENV, cloudflareFake({ projectStatus: 200 }).fetchFn, true);
    expect(result.exitCode).toBe(0);
    expect(staged()).toEqual([]);
  });

  it('is removed after a failed publish', async () => {
    const result = await run(CLOUD_ENV, cloudflareFake({ projectStatus: 500, failure: 'server down' }).fetchFn, true);
    expect(result.exitCode).toBe(1);
    expect(staged()).toEqual([]);
  });

  it('keeps the page for review when consent is not given, and removes it at the publish', async () => {
    const result = await run(CLOUD_ENV, refusedFetch(), false);
    expect(result.exitCode).toBe(2);
    expect(staged()).toEqual(['publish-preview-session-abc']);
    const page = join(root, '.omc', 'publish-preview-session-abc', 'site', 'index.html');
    expect(result.lines).toContain(`Preview: ${page}`);
    expect(readFileSync(page, 'utf8')).toContain('&lt;script&gt;');
    expect(readFileSync(page, 'utf8')).not.toContain('sk-ant-api03');

    expect((await run(CLOUD_ENV, cloudflareFake({ projectStatus: 200 }).fetchFn, true)).exitCode).toBe(0);
    expect(staged()).toEqual([]);
  });
});

describe('T8 code after a label quote stays, and a masked value runs to its closing quote', () => {
  it.each([
    'k = input("API key: ")\nif not k:\n    raise SystemExit\nprint("ok")',
    'k = input("API key: ").strip()\nif not k:\n    raise SystemExit\nprint("ok")',
  ])('keeps the code that follows a label quote in a line of code, and writes no class on the messages: %j', async (code) => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget([code])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    const page = (await pageTexts(calls)).join('\n');
    expect(page).toContain('if not k:');
    expect(page).toContain('raise SystemExit');
    expect(page).not.toContain('class=');
  });

  it('masks a JSON password with spaces up to its closing quote, and keeps the next field', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget(['{"password": "x y", "user": "bob"}'])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    const page = (await pageTexts(calls)).join('\n');
    expect(page).not.toContain('x y');
    expect(page).toContain('bob');
  });

  it('masks a value that does not close within the limit up to the end of the text', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget([`token: "${'word '.repeat(420)}SECRETTAIL`])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    expect((await pageTexts(calls)).join('\n')).not.toContain('SECRETTAIL');
  });

  it('masks a quoted value after a label that sits inside an earlier masked value', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget(["input(\"token: \"), secret = 'linia1\nsay \"x\"\nZmyslone'"])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    expect((await pageTexts(calls)).join('\n')).not.toContain('Zmyslone');
  });

  it('masks a flag value and a label value when an apostrophe of a word stands earlier on the line', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [
        textTarget([
          "Here's the command: mysql --password 'correct horse battery'",
          "Don't share it: token: 'fakeline one\nZmyslone88'",
          "the users' command: mysql --password 'correct horse battery'",
        ]),
      ],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    const page = (await pageTexts(calls)).join('\n');
    // The "Don't" message holds a quoted value that closes on the next line, which only the parity rule masks. The "users'" message
    // holds an apostrophe after a word and before a space, which counts as a quote, so the quote count of its line is odd and only the
    // flag rule (which opens a value whatever the count) masks the flag value.
    expect(page).not.toContain('horse battery');
    expect(page).not.toContain('Zmyslone88');
  });

  it('masks the whole of two overlapping quoted values up to the later closing quote', async () => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget([`token="abc secret='def" Zmyslone'`])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    expect((await pageTexts(calls)).join('\n')).not.toContain('Zmyslone');
  });

  const oddQuoteCases: Array<[string, string]> = [
    ["the users' credential: 'correct horse battery'", 'horse battery'],
    ["x = N'abc', token = 'fakeline one\nZmyslone88'", 'Zmyslone88'],
    ['dir = "C:\\\\", token = "line one\nZmyslone88"', 'Zmyslone88'],
  ];

  it.each(oddQuoteCases)('masks the value after a label when an odd number of quotes stands earlier on its line: %j', async (text, secret) => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget([text])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    expect((await pageTexts(calls)).join('\n')).not.toContain(secret);
  });

  const stringPrefixCases: Array<[string, string]> = [
    ["iv = b'abc'; credential = 'correct horse battery'", 'horse battery'],
    ["iv = b'abc', token = 'fakeline one\nZmyslone88'", 'Zmyslone88'],
  ];

  it.each(stringPrefixCases)('masks the value after a label when a string prefix stands before an earlier quote: %j', async (text, secret) => {
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [textTarget([text])],
      confirm: true,
      env: CLOUD_ENV,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    expect((await pageTexts(calls)).join('\n')).not.toContain(secret);
  });
});

describe('T4 consent', () => {
  it('without confirm it prints what would be published, exits 2 and sends nothing', async () => {
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: false,
      env: CLOUD_ENV,
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(2);
    const text = result.lines.join('\n');
    expect(text).toContain('3 message(s)');
    expect(text).toContain('1 masked');
    expect(text).toContain('expected https://omc-demo.pages.dev');
    expect(text).toContain('--yes');
    expect(text).toContain('review the messages before you consent');
    expect(text).not.toContain('Not masked');
    expect(existsSync(join(root, '.omc', 'artifacts'))).toBe(false);
  });

  it('names the project-name error at the consent step instead of an address', async () => {
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: false,
      env: { ...CLOUD_ENV, CLOUDFLARE_PAGES_PROJECT_NAME: 'Bad_Name' },
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(2);
    const text = result.lines.join('\n');
    expect(text).toContain('CLOUDFLARE_PAGES_PROJECT_NAME must be set');
    expect(text).not.toContain('https://');
  });
});

describe('switch', () => {
  it('stays off without OMC_PUBLISH=1 and sends nothing', async () => {
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: true,
      env: { ...CLOUD_ENV, OMC_PUBLISH: '' },
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('OMC_PUBLISH=1');
    expect(existsSync(join(root, '.omc', 'artifacts'))).toBe(false);
  });

  it('refuses a session that has no file', async () => {
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'missing',
      targets: [transcriptTarget()],
      confirm: true,
      env: { OMC_PUBLISH: '1' },
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('No session missing');
  });

});

describe('off-record session', () => {
  it('refuses a session marked off-record, even with --yes, before the page is built, and calls no provider', async () => {
    const env = { ...CLOUD_ENV, OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(fixtures, 'jev') };
    setOffRecord({ sessionId: 'abc', offRecord: true }, env);
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: true,
      env,
      fetchFn,
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('off-record');
    expect(calls).toEqual([]);
    expect(existsSync(join(root, '.omc'))).toBe(false);
  });

  it('refuses a marked session with --yes when the terminal has no OMC_OFF_RECORD=1, and sends no request', async () => {
    const markEnv = { ...CLOUD_ENV, OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(fixtures, 'jev') };
    setOffRecord({ sessionId: 'abc', offRecord: true }, markEnv);
    const env = { ...CLOUD_ENV, OMC_JEV_LOG_DIR: join(fixtures, 'jev') };
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: true,
      env,
      fetchFn,
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('off-record');
    expect(result.lines.join('\n')).toContain('omc: on-record');
    expect(calls).toEqual([]);
    expect(existsSync(join(root, '.omc'))).toBe(false);
  });

  it('publishes a session without the marker', async () => {
    const env = { ...CLOUD_ENV, OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(fixtures, 'jev') };
    const { fetchFn, calls } = cloudflareFake({ projectStatus: 200 });
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [transcriptTarget()],
      confirm: true,
      env,
      fetchFn,
    });
    expect(result.exitCode).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('T5 the messages come from the Claude transcript', () => {
  it('finds the transcript in the Claude folder of the project and lists no summary', () => {
    const claudeDir = join(root, '.claude', 'projects', encodeProjectPath(root));
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, 'abc.jsonl'), '');
    writeFileSync(join(claudeDir, 'notes.txt'), '');
    const targets = listProjectTranscripts(root);
    expect(targets.map((target) => [target.sourceType, target.fileSessionId])).toEqual([['project-transcript', 'abc']]);
  });

  it('publishes a session that listProjectTranscripts finds in a real transcript file, as the command does', async () => {
    const claudeDir = join(root, '.claude', 'projects', encodeProjectPath(root));
    mkdirSync(claudeDir, { recursive: true });
    writeJsonl(join(claudeDir, 'abc.jsonl'), [
      { type: 'user', sessionId: 'abc', message: { role: 'user', content: 'hello there' } },
      { type: 'assistant', sessionId: 'abc', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
    ]);
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: listProjectTranscripts(root),
      confirm: true,
      env: { OMC_PUBLISH: '1' },
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(0);
    const receipt = JSON.parse(readFileSync(join(root, '.omc', 'artifacts', 'session-abc.json'), 'utf8')) as Record<string, unknown>;
    expect(receipt.status).toBe('local');
  });

  it('says that a session started in a subfolder of the project is not found', async () => {
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [],
      confirm: true,
      env: { OMC_PUBLISH: '1' },
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('started in a subfolder');
  });

  it('refuses a session whose only file is the summary, which has no messages, and sends nothing', async () => {
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [summaryTarget()],
      confirm: true,
      env: { OMC_PUBLISH: '1' },
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('No session abc is recorded');
    expect(existsSync(join(root, '.omc', 'artifacts'))).toBe(false);
  });

  it('refuses a transcript with no message, exit 1 even without --yes, and sends nothing', async () => {
    const result = await publishSession({
      projectRoot: root,
      sessionId: 'abc',
      targets: [emptyTranscriptTarget()],
      confirm: false,
      env: CLOUD_ENV,
      fetchFn: refusedFetch(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join('\n')).toContain('has no messages to publish');
    expect(existsSync(join(root, '.omc', 'artifacts'))).toBe(false);
  });
});
