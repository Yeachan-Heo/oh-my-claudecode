/**
 * github_publish and github_identity_status (02b), the reads of github_view under the configured githubIdentity, and
 * the app-installation reads (02c). gh is a stand-in in PATH that logs each call; the GitHub API is a local HTTP server.
 */
import { execFileSync } from 'child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { generateKeyPairSync } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

interface Tool {
  name: string;
  handler: (args: unknown, context?: { workingDirectory?: string }) => Promise<ToolResult>;
}

interface Call {
  args: string[];
  configDir: string | null;
  token: string | null;
  repo: string | null;
  host: string | null;
}

const IS_WINDOWS = process.platform === 'win32';
const SAVED_CWD = process.cwd();
const TOUCHED_ENV = [
  'PATH',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_PLUGIN_DATA',
  'GH_CONFIG_DIR',
  'GH_HOST',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'OMC_GITHUB_BOT_TOKEN',
  'OMC_GITHUB_APP_PRIVATE_KEY',
  'OMC_SECRETS_HELPER',
  'FAKE_GH_LOG',
  'FAKE_GH_HEAD',
] as const;
const savedEnv = new Map<string, string | undefined>(TOUCHED_ENV.map((name) => [name, process.env[name]]));

const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

// The gh stand-in: it logs its arguments, the profile directory, the token and the repository it is given, then answers.
const FAKE_GH = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({
  args,
  configDir: process.env.GH_CONFIG_DIR ?? null,
  token: process.env.GH_TOKEN ?? null,
  repo: process.env.GH_REPO ?? null,
  host: process.env.GH_HOST ?? null,
}) + '\\n');
const out = (text) => process.stdout.write(text);
const [first, second] = args;
if (first === 'issue' && second === 'comment') out('https://github.com/acme/widgets/issues/' + args[2] + '#issuecomment-1\\n');
else if (first === 'issue' && second === 'create') out('https://github.com/acme/widgets/issues/9\\n');
else if (first === 'pr' && second === 'view' && args.includes('headRefOid')) out((process.env.FAKE_GH_HEAD || 'abc123') + '\\n');
else if (first === 'pr' && second === 'view' && args.includes('--json')) out('{"title":"T","state":"OPEN"}\\n');
else if (first === 'issue' && second === 'view') out('Issue ' + args[2] + '\\nbody\\n');
else if (first === 'repo' && second === 'view') out('{"nameWithOwner":"acme/widgets","url":"https://github.com/acme/widgets"}\\n');
else if (first === 'pr' || first === 'issue') out('ok\\n');
else { process.stderr.write('gh: unexpected call\\n'); process.exit(1); }
`;

let root: string;
let claudeDir: string;
let work: string;
let logPath: string;
let tools: Map<string, Tool>;
let api: Server;
let apiUrl: string;
let apiRequests: Array<{ url: string; body: unknown }>;
let apiScenario: 'one-repo' | 'two-repos';

const calls = (): Call[] =>
  existsSync(logPath)
    ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Call)
    : [];
const textOf = (result: ToolResult): string => result.content[0].text;
const profileDir = (profileId = 'bot'): string => join(claudeDir, '.omc', 'gh', profileId);
const writeConfig = (value: unknown): void => {
  writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify(value));
};
const botConfig = { githubIdentity: { profileId: 'bot', kind: 'pat' } };

async function loadTools(): Promise<Map<string, Tool>> {
  vi.resetModules();
  const { buildOptInTools } = await import('../opt-in-tools.js');
  return new Map(buildOptInTools({ OMC_ENABLE_TOOLS: 'github,github-write' }).map((t) => [t.name, t as unknown as Tool]));
}

function tool(name: string): Tool {
  const found = tools.get(name);
  if (!found) throw new Error(`${name} is not registered with OMC_ENABLE_TOOLS=github`);
  return found;
}

beforeAll(async () => {
  api = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      apiRequests.push({ url: req.url ?? '', body: raw ? JSON.parse(raw) : undefined });
      const repositories =
        apiScenario === 'two-repos'
          ? [{ full_name: 'acme/widgets' }, { full_name: 'acme/other' }]
          : [{ full_name: 'acme/widgets' }];
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ token: 'ghs_test_token', expires_at: '2099-01-01T00:00:00Z', permissions: { contents: 'read', issues: 'read' }, repositories }));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
  const address = api.address();
  if (typeof address !== 'object' || address === null) throw new Error('no port');
  apiUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(() => {
  api.close();
});

describe.skipIf(IS_WINDOWS)('github_publish and github_identity_status', () => {
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'omc-github-publish-'));
    claudeDir = join(root, 'claude');
    mkdirSync(claudeDir, { recursive: true });
    work = join(root, 'work');
    mkdirSync(work);
    execFileSync('git', ['init', '-q'], { cwd: work });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: work });
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
    logPath = join(root, 'gh-calls.log');
    apiRequests = [];
    apiScenario = 'one-repo';
    process.chdir(work);

    process.env.PATH = `${bin}${delimiter}${savedEnv.get('PATH') ?? ''}`;
    process.env.FAKE_GH_LOG = logPath;
    process.env.FAKE_GH_HEAD = 'abc123';
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.CLAUDE_PLUGIN_DATA = join(root, 'plugin-data');
    process.env.OMC_GITHUB_BOT_TOKEN = 'bot-token';
    process.env.OMC_GITHUB_APP_PRIVATE_KEY = keys.privateKey;
    for (const name of ['GH_CONFIG_DIR', 'GH_HOST', 'GH_TOKEN', 'GITHUB_TOKEN', 'OMC_SECRETS_HELPER']) {
      delete process.env[name];
    }
    writeConfig(botConfig);
    tools = await loadTools();
  });

  afterEach(() => {
    process.chdir(SAVED_CWD);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('create_comment runs issue comment with the profile directory and token, in the repository of the project remote', async () => {
    const result = await tool('github_publish').handler({ action: 'create_comment', issueNumber: 7, body: 'ok' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('https://github.com/acme/widgets/issues/7#issuecomment-1');
    expect(calls()).toEqual([
      { args: ['issue', 'comment', '7', '--body', 'ok'], configDir: profileDir(), token: 'bot-token', repo: 'acme/widgets', host: 'github.com' },
    ]);
  });

  it('pins GH_HOST of a pat profile to github.com, whatever the caller GH_HOST names, so a write never goes to the Enterprise host', async () => {
    process.env.GH_HOST = 'tenant.ghe.com';
    const result = await tool('github_publish').handler({ action: 'create_comment', issueNumber: 7, body: 'ok' });
    expect(result.isError).toBeFalsy();
    expect(calls().at(-1)).toMatchObject({ args: ['issue', 'comment', '7', '--body', 'ok'], host: 'github.com', token: 'bot-token' });
  });

  it('refuses a repository field, because the schema has none', async () => {
    const result = await tool('github_publish').handler({ action: 'create_issue', title: 'Bug', repo: 'x/y' });
    expect(result.isError).toBe(true);
    expect(calls()).toEqual([]);
  });

  it('maps each other action to its gh call', async () => {
    const publish = tool('github_publish');
    await publish.handler({ action: 'create_issue', title: 'Bug', body: 'b' });
    await publish.handler({ action: 'edit', kind: 'issue', number: 5, title: 'New' });
    await publish.handler({ action: 'close', kind: 'pr', number: 4 });
    await publish.handler({ action: 'ready', prNumber: 4 });
    await publish.handler({ action: 'request_review', prNumber: 4, reviewers: ['carol', 'dan'] });
    await publish.handler({ action: 'inspect_pr', prNumber: 4 });
    expect(calls().map((call) => call.args)).toEqual([
      ['issue', 'create', '--title', 'Bug', '--body', 'b'],
      ['issue', 'edit', '5', '--title', 'New'],
      ['pr', 'close', '4'],
      ['pr', 'ready', '4'],
      ['pr', 'edit', '4', '--add-reviewer', 'carol,dan'],
      ['pr', 'view', '4', '--json', 'title,state,headRefOid,reviewDecision,mergeable,url,assignees'],
    ]);
  });

  it('refuses an edit that changes nothing, before gh runs', async () => {
    const result = await tool('github_publish').handler({ action: 'edit', kind: 'pr', number: 5 });
    expect(result.isError).toBe(true);
    expect(calls()).toEqual([]);
  });

  it('add_assignee writes only when the pull request head is the expected commit', async () => {
    const publish = tool('github_publish');
    const moved = await publish.handler({ action: 'add_assignee', prNumber: 3, expectedHeadCommit: 'zzz999', assignees: ['alice'] });
    expect(moved.isError).toBe(true);
    expect(textOf(moved)).toContain('head-moved');
    expect(calls().some((call) => call.args[0] === 'pr' && call.args[1] === 'edit')).toBe(false);

    const same = await publish.handler({ action: 'add_assignee', prNumber: 3, expectedHeadCommit: 'abc123', assignees: ['alice'] });
    expect(same.isError).toBeFalsy();
    expect(calls().at(-1)?.args).toEqual(['pr', 'edit', '3', '--add-assignee', 'alice']);
  });

  it('merge refuses a head that moved since the agent read the pull request, before gh merges', async () => {
    process.env.FAKE_GH_HEAD = 'zzz';
    const merged = await tool('github_publish').handler({ action: 'merge', prNumber: 3, expectedHeadCommit: 'abc123', method: 'squash' });
    expect(merged.isError).toBe(true);
    expect(textOf(merged)).toContain('head-moved');
    expect(calls().some((call) => call.args[0] === 'pr' && call.args[1] === 'merge')).toBe(false);
  });

  it('merge writes only when the head still matches, and gh is told to match it too', async () => {
    const merged = await tool('github_publish').handler({
      action: 'merge',
      prNumber: 3,
      expectedHeadCommit: 'abc123',
      method: 'squash',
    });
    expect(merged.isError).toBeFalsy();
    expect(calls().at(-1)?.args).toEqual(['pr', 'merge', '3', '--squash', '--match-head-commit', 'abc123']);
  });

  it('refuses to publish as a GitHub App installation, which reads only', async () => {
    writeConfig({
      githubIdentity: { profileId: 'app', kind: 'app-installation', appId: 123, installationId: 77, permissions: { contents: 'read' }, apiBaseUrl: 'https://ghe.corp/api/v3' },
    });
    const result = await tool('github_publish').handler({ action: 'create_comment', issueNumber: 7, body: 'ok' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('app-read-only');
    expect(calls()).toEqual([]);
  });

  it('refuses to publish when no githubIdentity is configured, so the user account never writes by accident', async () => {
    writeConfig({});
    const result = await tool('github_publish').handler({ action: 'create_comment', issueNumber: 7, body: 'ok' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('githubIdentity');
    expect(calls()).toEqual([]);
  });

  it('github_identity_status names the profile and the repository, and never prints the token', async () => {
    const result = await tool('github_identity_status').handler({});
    const text = textOf(result);
    expect(result.isError).toBeFalsy();
    expect(text).toContain('bot');
    expect(text).toContain('pat');
    expect(text).toContain('acme/widgets');
    expect(text).not.toContain('bot-token');
    expect(calls()).toEqual([]);
  });

  it('does not write with the github group alone: github_publish needs its own github-write group', async () => {
    const { buildOptInTools } = await import('../opt-in-tools.js');
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).map((t) => t.name)).not.toContain('github_publish');
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'github,github-write' }).map((t) => t.name)).toContain('github_publish');
  });

  it('keeps the inherited GH_TOKEN, GITHUB_TOKEN and GH_CONFIG_DIR of the caller out of a write, which runs as the bot', async () => {
    process.env.GH_TOKEN = 'user-token';
    process.env.GITHUB_TOKEN = 'user-token-2';
    process.env.GH_CONFIG_DIR = join(root, 'user-gh');
    const result = await tool('github_publish').handler({ action: 'create_comment', issueNumber: 7, body: 'ok' });
    expect(result.isError).toBeFalsy();
    expect(calls().at(-1)).toMatchObject({ configDir: profileDir(), token: 'bot-token' });
  });

  it('github_view without a repository argument names the origin repository, never asks gh for the caller login, and reads with the profile', async () => {
    const result = await tool('github_view').handler({ kind: 'issue', number: 1 });
    expect(result.isError).toBeFalsy();
    expect(calls()).toEqual([
      expect.objectContaining({ args: ['issue', 'view', '1', '--repo', 'github.com/acme/widgets'], configDir: profileDir(), token: 'bot-token' }),
    ]);
  });

  it('github_view without a repository argument refuses an origin on another host, before gh runs', async () => {
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://ghe.example/acme/widgets.git'], { cwd: work });
    const result = await tool('github_view').handler({ kind: 'issue', number: 1 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('ghe.example/acme/widgets is on ghe.example');
    expect(calls()).toEqual([]);
  });

  it('github_publish and github_identity_status act on the session directory, not on the directory the server started in', async () => {
    const session = join(root, 'session');
    mkdirSync(session);
    execFileSync('git', ['init', '-q'], { cwd: session });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/other.git'], { cwd: session });
    const context = { workingDirectory: session };
    const published = await tool('github_publish').handler({ action: 'create_comment', issueNumber: 7, body: 'ok' }, context);
    expect(published.isError).toBeFalsy();
    expect(calls().at(-1)).toMatchObject({ repo: 'acme/other' });
    const status = textOf(await tool('github_identity_status').handler({}, context));
    expect(status).toContain('acme/other');
    expect(status).not.toContain('acme/widgets');
  });

  it('is absent from the tool list without the github group', async () => {
    const { buildOptInTools } = await import('../opt-in-tools.js');
    const names = buildOptInTools({}).map((t) => t.name);
    expect(names).not.toContain('github_publish');
    expect(names).not.toContain('github_identity_status');
  });

  it('github_view reads as the configured profile: its directory and token reach gh', async () => {
    const result = await tool('github_view').handler({ kind: 'issue', number: 1, repo: 'acme/widgets' });
    expect(result.isError).toBeFalsy();
    expect(calls().at(-1)).toMatchObject({ args: ['issue', 'view', '1', '--repo', 'acme/widgets'], configDir: profileDir(), token: 'bot-token' });
  });

  it('github_view of an app-installation profile refuses an http apiBaseUrl, loopback included, and sends no token request or gh call', async () => {
    writeConfig({
      githubIdentity: { profileId: 'app', kind: 'app-installation', appId: 123, installationId: 77, permissions: { contents: 'read' }, apiBaseUrl: apiUrl },
    });
    const result = await tool('github_view').handler({ kind: 'issue', number: 1, repo: 'acme/widgets' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('apiBaseUrl must be https');
    expect(apiRequests).toEqual([]);
    expect(calls().filter((call) => call.args[0] === 'issue')).toEqual([]);
  });

  // The stand-in token reply of the GitHub App API: one repository, the asked-for permission.
  const mintReply = (repository: string): Response =>
    new Response(
      JSON.stringify({ token: 'ghs_app_token', permissions: { contents: 'read' }, repositories: [{ full_name: repository }] }),
      { status: 201, headers: { 'content-type': 'application/json' } },
    );

  it('github_view of an app-installation profile mints one token per fetch and gh reads with that token', async () => {
    writeConfig({ githubIdentity: { profileId: 'app', kind: 'app-installation', appId: 123, installationId: 77, permissions: { contents: 'read' } } });
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      requests.push(String(url));
      return mintReply('acme/widgets');
    });
    try {
      const result = await tool('github_view').handler({ kind: 'issue', number: 1, repo: 'acme/widgets' });
      expect(result.isError).toBeFalsy();
      expect(requests).toEqual(['https://api.github.com/app/installations/77/access_tokens']);
      expect(calls().at(-1)).toMatchObject({
        args: ['issue', 'view', '1', '--repo', 'acme/widgets'],
        configDir: profileDir('app'),
        token: 'ghs_app_token',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('github_view of an enterprise app profile mints from its own API host and refuses a repository on github.com', async () => {
    writeConfig({
      githubIdentity: { profileId: 'app', kind: 'app-installation', appId: 123, installationId: 77, permissions: { contents: 'read' }, apiBaseUrl: 'https://ghe.corp/api/v3' },
    });
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      requests.push(String(url));
      return mintReply('acme/widgets');
    });
    try {
      const refused = await tool('github_view').handler({ kind: 'issue', number: 1, repo: 'github.com/acme/widgets' });
      expect(refused.isError).toBe(true);
      expect(requests).toEqual([]);
      const result = await tool('github_view').handler({ kind: 'issue', number: 1, repo: 'ghe.corp/acme/widgets' });
      expect(result.isError).toBeFalsy();
      expect(requests).toEqual(['https://ghe.corp/api/v3/app/installations/77/access_tokens']);
      expect(calls().at(-1)).toMatchObject({ args: ['issue', 'view', '1', '--repo', 'ghe.corp/acme/widgets'], configDir: profileDir('app') });
    } finally {
      vi.unstubAllGlobals();
    }
  });

});
