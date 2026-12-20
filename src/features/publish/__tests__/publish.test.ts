import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';
import { listProjectTranscripts, type SessionTarget } from '../../session-artifacts.js';
import { redactSession, renderSessionPage, type PublishSession } from '../render-html.js';
import { publishSession } from '../publish-session.js';

let root: string;
let fixtures: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'publish-project-'));
  fixtures = mkdtempSync(join(tmpdir(), 'publish-session-'));
  // Receipts resolve through the canonical state root; a non-git root falls back to home.
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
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
    expect(html).toContain('sk-ant-api****');
    expect(html).not.toContain('sk-ant-api03');
    expect(html).not.toContain('<script');
    expect(files['_headers']).toContain("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'");
    expect(files['_headers']).toContain('X-Robots-Tag: noindex');
    expect(files['_headers']).toContain('Referrer-Policy: no-referrer');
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
    const calls: Array<{ method: string; path: string; auth?: string; body?: unknown }> = [];
    let manifest: Record<string, string> = {};
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const path = url.pathname.replace('/client/v4', '');
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : init?.body;
      if (body instanceof FormData) manifest = JSON.parse(String(body.get('manifest'))) as Record<string, string>;
      calls.push({ method, path, auth, body: body instanceof FormData ? 'form' : body });
      const json = (status: number, payload: unknown) =>
        new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
      if (method === 'GET' && path === '/accounts/acc/pages/projects/omc-demo') {
        return json(404, { success: false, errors: [{ code: 8000007, message: 'not found' }] });
      }
      if (method === 'POST' && path === '/accounts/acc/pages/projects') return json(200, { success: true, result: {} });
      if (path === '/accounts/acc/pages/projects/omc-demo/upload-token') return json(200, { success: true, result: { jwt: 'jwt-1' } });
      if (path === '/pages/assets/check-missing') return json(200, { success: true, result: (body as { hashes: string[] }).hashes });
      if (path === '/pages/assets/upload' || path === '/pages/assets/upsert-hashes') return json(200, { success: true, result: {} });
      if (path === '/accounts/acc/pages/projects/omc-demo/deployments') {
        return json(200, { success: true, result: { id: 'dep-1', url: 'https://omc-demo.pages.dev' } });
      }
      return json(500, { success: false, errors: [{ message: `unexpected ${method} ${path}` }] });
    }) as typeof fetch;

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
    expect(Object.keys(manifest).sort()).toEqual(['/_headers', '/index.html']);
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
    expect(text).toContain('https://omc-demo.pages.dev');
    expect(text).toContain('--yes');
    expect(existsSync(join(root, '.omc', 'artifacts'))).toBe(false);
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

describe('T5 the messages come from the Claude transcript', () => {
  it('finds the transcript in the Claude folder of the project and lists no summary', () => {
    const claudeDir = join(root, '.claude', 'projects', encodeProjectPath(root));
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, 'abc.jsonl'), '');
    writeFileSync(join(claudeDir, 'notes.txt'), '');
    const targets = listProjectTranscripts(root);
    expect(targets.map((target) => [target.sourceType, target.fileSessionId])).toEqual([['project-transcript', 'abc']]);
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
