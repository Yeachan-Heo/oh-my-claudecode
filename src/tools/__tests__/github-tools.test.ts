/**
 * github_view (OMC_ENABLE_TOOLS=github): the text of an issue, a pull request or a pull request diff through the gh CLI,
 * with a private memory of the views. The gh binary is replaced by a script in PATH that logs every call it gets.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

interface GithubTool {
  name: string;
  annotations?: { openWorldHint?: boolean };
  handler: (args: unknown) => Promise<ToolResult>;
}

const IS_WINDOWS = process.platform === 'win32';
const T0 = Date.parse('2026-12-18T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const SAVED_CWD = process.cwd();

const TOUCHED_ENV = [
  'PATH',
  'CLAUDE_PLUGIN_DATA',
  'GH_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'GH_HOST',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'OMC_GITHUB_CACHE_SOFT_TTL_SEC',
  'OMC_GITHUB_CACHE_HARD_TTL_SEC',
  'OMC_HOME',
  'AppData',
  'APPDATA',
  'FAKE_GH_LOG',
  'FAKE_GH_FAIL',
  'FAKE_GH_BODY_BYTES',
  'FAKE_GH_TOKEN',
  'FAKE_GH_GHE_TOKEN',
  'FAKE_GH_AUTH_FAIL',
  'FAKE_GH_ISSUE_BODY',
  'FAKE_GH_ISSUE_DELAY_MS',
  'FAKE_GH_REPO_HOST',
  'FAKE_GH_COMMENT_BODY',
  'FAKE_GH_HANG',
  'FAKE_GH_PID_FILE',
  'FAKE_GH_TOKEN_FILE',
  'FAKE_GH_REPORT_TOKEN',
  'CLICOLOR_FORCE',
  'GH_FORCE_TTY',
  'NO_COLOR',
  'CLICOLOR',
] as const;
const savedEnv = new Map<string, string | undefined>(TOUCHED_ENV.map((name) => [name, process.env[name]]));

// The gh stand-in: it logs its arguments as one JSON line, then answers the calls that the tool makes.
const FAKE_GH = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const paint = (text) => {
  const forced = (process.env.CLICOLOR_FORCE && process.env.CLICOLOR_FORCE !== '0') || process.env.GH_FORCE_TTY;
  return forced && !process.env.NO_COLOR
    ? String.fromCharCode(27) + '[36m' + text + String.fromCharCode(27) + '[0m'
    : text;
};
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
const fail = (text) => { process.stderr.write(text + '\\n'); process.exit(1); };
if (process.env.FAKE_GH_FAIL === '1' && args[0] !== 'repo') fail('gh: simulated failure');
const mode = args[0] + (args[1] ? ' ' + args[1] : '');
if (process.env.FAKE_GH_HANG === mode) {
  fs.writeFileSync(process.env.FAKE_GH_PID_FILE, String(process.pid));
  setInterval(() => {}, 1000);
} else if (args[0] === 'auth' && args[1] === 'token') {
  if (args.includes('--no-refresh')) fail('gh: unknown flag: --no-refresh');
  if (args.length !== 4 || args[2] !== '--hostname') fail('gh: unexpected auth token arguments');
  if (process.env.FAKE_GH_AUTH_FAIL === '1') fail('gh: no active token');
  const fileToken = process.env.FAKE_GH_TOKEN_FILE && fs.existsSync(process.env.FAKE_GH_TOKEN_FILE)
    ? fs.readFileSync(process.env.FAKE_GH_TOKEN_FILE, 'utf8').trim()
    : '';
  const token = fileToken || (args[3] === 'github.com'
    ? (process.env.FAKE_GH_TOKEN || 'keyring-token-one')
    : (process.env.FAKE_GH_GHE_TOKEN || 'ghe-keyring-one'));
  process.stdout.write(token + '\\n');
} else if (args[0] === 'repo' && args[1] === 'view') {
  if (!fs.existsSync('repo.txt')) fail('gh: no default repository for this directory');
  const nameWithOwner = fs.readFileSync('repo.txt', 'utf8').trim();
  const host = process.env.FAKE_GH_REPO_HOST || 'github.com';
  process.stdout.write(paint(JSON.stringify({ nameWithOwner, url: 'https://' + host + '/' + nameWithOwner }) + '\\n'));
} else if (args[0] === 'issue' && args[1] === 'view') {
  const size = Number(process.env.FAKE_GH_BODY_BYTES || 0);
  const body = process.env.FAKE_GH_ISSUE_BODY || (size > 0 ? 'x'.repeat(size) : 'issue body');
  const render = () => {
    if (args.includes('--comments')) return 'issue comment\\n';
    let content = body;
    if (process.env.FAKE_GH_REPORT_TOKEN === '1') {
      const repoArg = args[args.indexOf('--repo') + 1] || '';
      const parts = repoArg.split('/');
      const host = parts.length === 3 ? parts[0] : 'github.com';
      const isPublicHost = host === 'github.com' || host.endsWith('.github.com') || host === 'github.localhost' || host.endsWith('.github.localhost') || host.endsWith('.ghe.com');
      const envToken = isPublicHost
        ? (process.env.GH_TOKEN || process.env.GITHUB_TOKEN)
        : (process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN);
      const fileToken = process.env.FAKE_GH_TOKEN_FILE && fs.existsSync(process.env.FAKE_GH_TOKEN_FILE)
        ? fs.readFileSync(process.env.FAKE_GH_TOKEN_FILE, 'utf8').trim()
        : '';
      content = 'token=' + (envToken || fileToken || 'none');
    }
    return 'Issue ' + args[2] + '\\n' + content + '\\n';
  };
  const delay = Number(process.env.FAKE_GH_ISSUE_DELAY_MS || 0);
  if (delay > 0) setTimeout(() => process.stdout.write(render()), delay);
  else process.stdout.write(render());
} else if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(args.includes('--comments') ? 'pr comment\\n' : ('PR ' + args[2] + '\\npr body\\n'));
} else if (args[0] === 'pr' && args[1] === 'diff') {
  process.stdout.write('diff --git a/f b/f\\n+added\\n');
} else if (args[0] === 'api') {
  // Two pages, each a JSON array, written one after the other as gh --paginate does.
  const firstBody = process.env.FAKE_GH_COMMENT_BODY || 'a][b';
  process.stdout.write(paint('[{"path":"f.ts","line":3,"user":{"login":"x"},"body":' + JSON.stringify(firstBody) + '}]'));
  process.stdout.write(paint('[{"path":"g.ts","original_line":5,"user":{"login":"y"},"body":"c\\\\nd"}]'));
} else {
  fail('gh: unexpected call');
}
`;

let root: string;
let logPath: string;
let cacheDir: string;
let tool: GithubTool;

const calls = (): string[][] =>
  existsSync(logPath)
    ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
    : [];
const callsOf = (command: string): string[][] => calls().filter((args) => args[0] === command);
const textOf = (result: ToolResult): string => result.content[0].text;
const firstLine = (result: ToolResult): string => textOf(result).split('\n')[0];
const cachedFiles = (): string[] => (existsSync(cacheDir) ? readdirSync(cacheDir) : []);
const issue1 = { kind: 'issue', number: 1, repo: 'a/b' };

async function loadTool(): Promise<GithubTool> {
  vi.resetModules();
  const { buildOptInTools } = await import('../opt-in-tools.js');
  const found = buildOptInTools({ OMC_ENABLE_TOOLS: 'github' }).find((t) => t.name === 'github_view');
  if (!found) throw new Error('github_view is not registered with OMC_ENABLE_TOOLS=github');
  return found as unknown as GithubTool;
}

describe.skipIf(IS_WINDOWS)('github_view', () => {
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'omc-github-view-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
    logPath = join(root, 'gh-calls.log');
    cacheDir = join(root, 'plugin-data', 'github-cache');
    const ghConfig = join(root, 'gh-config');
    mkdirSync(ghConfig);
    writeFileSync(join(ghConfig, 'hosts.yml'), 'github.com:\n  user: tester\n');
    const work = join(root, 'work');
    mkdirSync(work);
    writeFileSync(join(work, 'repo.txt'), 'a/b\n');
    process.chdir(work);

    process.env.PATH = `${bin}${delimiter}${savedEnv.get('PATH') ?? ''}`;
    process.env.FAKE_GH_LOG = logPath;
    process.env.CLAUDE_PLUGIN_DATA = join(root, 'plugin-data');
    process.env.GH_CONFIG_DIR = ghConfig;
    process.env.GH_TOKEN = 'token-one';
    for (const name of [
      'XDG_CONFIG_HOME',
      'GH_HOST',
      'GITHUB_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
      'OMC_GITHUB_CACHE_SOFT_TTL_SEC',
      'OMC_GITHUB_CACHE_HARD_TTL_SEC',
      'OMC_HOME',
      'AppData',
      'APPDATA',
      'FAKE_GH_FAIL',
      'FAKE_GH_BODY_BYTES',
      'FAKE_GH_TOKEN',
      'FAKE_GH_GHE_TOKEN',
      'FAKE_GH_AUTH_FAIL',
      'FAKE_GH_ISSUE_BODY',
      'FAKE_GH_ISSUE_DELAY_MS',
      'FAKE_GH_REPO_HOST',
      'FAKE_GH_COMMENT_BODY',
      'FAKE_GH_HANG',
      'FAKE_GH_PID_FILE',
      'FAKE_GH_TOKEN_FILE',
      'FAKE_GH_REPORT_TOKEN',
      'CLICOLOR_FORCE',
      'GH_FORCE_TTY',
      'NO_COLOR',
      'CLICOLOR',
    ]) {
      delete process.env[name];
    }

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    tool = await loadTool();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.chdir(SAVED_CWD);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('calls gh once for two identical issue views and marks the second one as stored', async () => {
    const first = await tool.handler(issue1);
    const second = await tool.handler(issue1);
    expect(calls()).toEqual([['issue', 'view', '1', '--repo', 'a/b']]);
    expect(firstLine(first)).toBe('Fetched live');
    expect(firstLine(second)).toBe('Cached: 0s ago');
    expect(textOf(second)).toContain('Issue 1');
  });

  it('returns a stored view past the soft TTL at once and refreshes it once in the background', async () => {
    await tool.handler(issue1);
    vi.setSystemTime(T0 + 301_000);
    const [a, b] = await Promise.all([tool.handler(issue1), tool.handler(issue1)]);
    expect(firstLine(a)).toBe('Cached: 5m ago (refreshing in background)');
    expect(firstLine(b)).toBe('Cached: 5m ago (refreshing in background)');
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(callsOf('issue')).toHaveLength(2);
    expect(firstLine(await tool.handler(issue1))).toBe('Cached: 0s ago');
  });

  it('reads the soft TTL from OMC_GITHUB_CACHE_SOFT_TTL_SEC', async () => {
    process.env.OMC_GITHUB_CACHE_SOFT_TTL_SEC = '10';
    await tool.handler(issue1);
    vi.setSystemTime(T0 + 11_000);
    const stale = await tool.handler(issue1);
    expect(firstLine(stale)).toBe('Cached: 11s ago (refreshing in background)');
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));
  });

  it('fetches again past the hard TTL', async () => {
    await tool.handler(issue1);
    vi.setSystemTime(T0 + 8 * DAY_MS);
    const again = await tool.handler(issue1);
    expect(firstLine(again)).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
  });

  it('reads the hard TTL from OMC_GITHUB_CACHE_HARD_TTL_SEC', async () => {
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = '60';
    await tool.handler(issue1);
    vi.setSystemTime(T0 + 59_000);
    expect(firstLine(await tool.handler(issue1))).toBe('Cached: 59s ago');
    vi.setSystemTime(T0 + 61_000);
    const again = await tool.handler(issue1);
    expect(firstLine(again)).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
  });

  it.each(['-1', 'abc', ''])('uses the 300 s soft TTL when OMC_GITHUB_CACHE_SOFT_TTL_SEC is %j', async (value) => {
    process.env.OMC_GITHUB_CACHE_SOFT_TTL_SEC = value;
    await tool.handler(issue1);
    vi.setSystemTime(T0 + 200_000);
    const cached = await tool.handler(issue1);
    expect(firstLine(cached)).toBe('Cached: 3m ago');
    expect(callsOf('issue')).toHaveLength(1);
  });

  it.each(['-1', 'abc', ''])('uses the 7 day hard TTL when OMC_GITHUB_CACHE_HARD_TTL_SEC is %j', async (value) => {
    process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC = value;
    await tool.handler(issue1);
    vi.setSystemTime(T0 + DAY_MS);
    const stale = await tool.handler(issue1);
    expect(firstLine(stale)).toBe('Cached: 24h ago (refreshing in background)');
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));
  });

  it('keeps the views in the OMC state directory when CLAUDE_PLUGIN_DATA is unset', async () => {
    delete process.env.CLAUDE_PLUGIN_DATA;
    const omcHome = join(root, 'omc-home');
    process.env.OMC_HOME = omcHome;
    await tool.handler(issue1);
    expect(firstLine(await tool.handler(issue1))).toBe('Cached: 0s ago');
    expect(callsOf('issue')).toHaveLength(1);
    const stateDir = join(omcHome, 'state', 'github-cache');
    expect(readdirSync(stateDir).filter((file) => file.endsWith('.json'))).toHaveLength(1);
    expect(existsSync(cacheDir)).toBe(false);
  });

  it('removes the stored views past the hard TTL on the next call', async () => {
    await tool.handler(issue1);
    expect(cachedFiles()).toHaveLength(1);
    process.env.GH_TOKEN = 'token-two';
    vi.setSystemTime(T0 + 8 * DAY_MS);
    await tool.handler(issue1);
    expect(cachedFiles()).toHaveLength(1);
  });

  it('calls gh again when GH_TOKEN changes and does not hand out the view of the first account', async () => {
    await tool.handler(issue1);
    process.env.GH_TOKEN = 'token-two';
    const second = await tool.handler(issue1);
    expect(firstLine(second)).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
  });

  it('keeps the token out of the stored view', async () => {
    await tool.handler(issue1);
    expect(cachedFiles().length).toBeGreaterThan(0);
    for (const file of cachedFiles()) {
      expect(readFileSync(join(cacheDir, file), 'utf8')).not.toContain('token-one');
    }
  });

  it('calls gh again when hosts.yml changes', async () => {
    await tool.handler(issue1);
    writeFileSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'), 'github.com:\n  user: other\n');
    const second = await tool.handler(issue1);
    expect(firstLine(second)).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
  });

  it('calls gh again when the active keyring token changes while hosts.yml stays the same', async () => {
    delete process.env.GH_TOKEN;
    process.env.FAKE_GH_TOKEN = 'keyring-one';
    await tool.handler(issue1);
    expect(firstLine(await tool.handler(issue1))).toBe('Cached: 0s ago');
    expect(callsOf('issue')).toHaveLength(1);
    expect(callsOf('auth')).toEqual([
      ['auth', 'token', '--hostname', 'github.com'],
      ['auth', 'token', '--hostname', 'github.com'],
    ]);

    process.env.FAKE_GH_TOKEN = 'keyring-two';
    const second = await tool.handler(issue1);
    expect(firstLine(second)).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
    for (const file of cachedFiles()) {
      expect(readFileSync(join(cacheDir, file), 'utf8')).not.toContain('keyring');
    }
  });

  it('fingerprints the requested repository host token and ignores an unrelated GH_TOKEN', async () => {
    process.env.GH_TOKEN = 'public-token-one';
    process.env.FAKE_GH_GHE_TOKEN = 'ghe-keyring-one';
    const enterpriseIssue = { kind: 'issue', number: 1, repo: 'ghe.example.com/a/b' } as const;
    const first = await tool.handler(enterpriseIssue);
    expect(firstLine(first)).toBe('Fetched live');
    expect(callsOf('auth')[0]).toEqual(['auth', 'token', '--hostname', 'ghe.example.com']);
    expect(firstLine(await tool.handler(enterpriseIssue))).toBe('Cached: 0s ago');

    process.env.GH_TOKEN = 'public-token-two';
    expect(firstLine(await tool.handler(enterpriseIssue))).toBe('Cached: 0s ago');

    process.env.FAKE_GH_GHE_TOKEN = 'ghe-keyring-two';
    const rotated = await tool.handler(enterpriseIssue);
    expect(firstLine(rotated)).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
  });

  it.each([
    ['block comment', 'ghe.example.com: # work\n  user: enterprise\n'],
    ['inline flow map', 'ghe.example.com: {user: alice, oauth_token: token}\n'],
    ['double-quoted key', '"ghe.example.com":\n  user: enterprise\n'],
    ['single-quoted port key', "'ghe.example.com:8443':\n  user: enterprise\n"],
    ['root flow JSON', '{"ghe.example.com":{"user":"alice","oauth_token":"token"}}\n'],
    ['indented block root', '  ghe.example.com:\n    user: enterprise\n'],
    ['document start JSON', '--- {"ghe.example.com":{"user":"alice"}}\n'],
  ])('uses gh default host for unqualified repositories with a %s hosts.yml', async (_label, hostsYml) => {
    writeFileSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'), hostsYml);
    process.env.GH_TOKEN = 'public-token-one';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-one';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
    expect(callsOf('issue')[0]).toEqual(['issue', 'view', '1', '--repo', 'a/b']);
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');

    process.env.GH_TOKEN = 'public-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');

    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
  });

  it.each([
    ['api.github.com', 'github.com'],
    ['www.github.com', 'github.com'],
    ['foo.github.com', 'github.com'],
    ['api.github.localhost', 'github.localhost'],
    ['foo.github.localhost', 'github.localhost'],
    ['tenant.ghe.com', 'tenant.ghe.com'],
    ['api.tenant.ghe.com', 'tenant.ghe.com'],
    ['foo.tenant.ghe.com', 'tenant.ghe.com'],
  ])(
    'normalizes %s to %s before credential fingerprinting and gh calls',
    async (alias, canonical) => {
      process.env.GH_TOKEN = 'public-token-one';
      process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-one';
      const aliased = { kind: 'issue', number: 1, repo: `${alias}/a/b` } as const;
      expect(firstLine(await tool.handler(aliased))).toBe('Fetched live');
      expect(callsOf('issue')[0]).toEqual(['issue', 'view', '1', '--repo', `${canonical}/a/b`]);
      expect(firstLine(await tool.handler(aliased))).toBe('Cached: 0s ago');

      process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-two';
      expect(firstLine(await tool.handler(aliased))).toBe('Cached: 0s ago');

      process.env.GH_TOKEN = 'public-token-two';
      expect(firstLine(await tool.handler(aliased))).toBe('Fetched live');
      expect(callsOf('issue')).toHaveLength(2);
    },
  );

  it('decodes YAML escapes in hosts.yml host keys before choosing credentials', async () => {
    writeFileSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'), '"github\\u002ecom":\n  user: public\n');
    process.env.GH_TOKEN = 'public-token-one';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-one';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_TOKEN = 'public-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
  });

  it('keeps a live view and reports stderr when the cache directory cannot be created', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    mkdirSync(join(root, 'plugin-data'), { recursive: true });
    writeFileSync(join(root, 'plugin-data', 'github-cache'), 'not a directory');
    const first = await tool.handler(issue1);
    expect(firstLine(first)).toBe('Fetched live');
    expect(textOf(first)).toContain('Issue 1');
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/the view was not stored/));
    const second = await tool.handler(issue1);
    expect(firstLine(second)).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
  });

  it.each(['github.com/a/b', 'ghe.example.com/a/b'])('binds fetch subprocesses to the fingerprinted credential for %s', async (repo) => {
    delete process.env.GH_TOKEN;
    const tokenFile = join(root, 'keyring-token');
    writeFileSync(tokenFile, 'alpha');
    process.env.FAKE_GH_TOKEN_FILE = tokenFile;
    process.env.FAKE_GH_REPORT_TOKEN = '1';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '200';
    const pending = tool.handler({ kind: 'issue', number: 1, repo });
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(1), { timeout: 2_000 });
    writeFileSync(tokenFile, 'beta');
    const result = await pending;
    expect(textOf(result)).toContain('token=alpha');
    expect(textOf(result)).not.toContain('token=beta');
  });

  it.each([
    '{ghe.example.com: {user: alice, oauth_token: token}}\n',
    '--- {ghe.example.com: {user: alice, oauth_token: token}}\n',
    '&work github.com:\n  user: public\n',
    '!!str github.com:\n  user: public\n',
  ])('disables the cache when hosts.yml is unsupported YAML: %s', async (hostsYml) => {
    writeFileSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'), hostsYml);
    process.env.GH_TOKEN = 'public-token';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token';
    const first = await tool.handler(issue1);
    const second = await tool.handler(issue1);
    expect(firstLine(first)).toBe('Cache disabled; fetched live');
    expect(firstLine(second)).toBe('Cache disabled; fetched live');
    expect(cachedFiles()).toEqual([]);
  });

  it('lets GH_HOST override hosts.yml for default-host credential selection', async () => {
    writeFileSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'), 'github.com:\n  user: pub\n');
    process.env.GH_HOST = 'ghe.example.com';
    process.env.GH_TOKEN = 'public-token-one';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-one';
    const unqualified = { kind: 'issue', number: 1, repo: 'a/b' } as const;
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_TOKEN = 'public-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Cached: 0s ago');
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-token-two';
    expect(firstLine(await tool.handler(unqualified))).toBe('Fetched live');
  });

  it('uses fallback token variables when the first-choice token is unset', async () => {
    delete process.env.GH_TOKEN;
    process.env.GITHUB_TOKEN = 'public-fallback-one';
    const publicRepo = { kind: 'issue', number: 1, repo: 'github.com/a/b' } as const;
    expect(firstLine(await tool.handler(publicRepo))).toBe('Fetched live');
    expect(firstLine(await tool.handler(publicRepo))).toBe('Cached: 0s ago');
    process.env.GITHUB_TOKEN = 'public-fallback-two';
    expect(firstLine(await tool.handler(publicRepo))).toBe('Fetched live');

    process.env.GITHUB_ENTERPRISE_TOKEN = 'enterprise-fallback-one';
    const enterpriseRepo = { kind: 'issue', number: 2, repo: 'ghe.example.com/a/b' } as const;
    expect(firstLine(await tool.handler(enterpriseRepo))).toBe('Fetched live');
    expect(firstLine(await tool.handler(enterpriseRepo))).toBe('Cached: 0s ago');
    process.env.GITHUB_ENTERPRISE_TOKEN = 'enterprise-fallback-two';
    expect(firstLine(await tool.handler(enterpriseRepo))).toBe('Fetched live');
  });

  it('prefers GH_TOKEN and GH_ENTERPRISE_TOKEN over their GITHUB_* fallbacks', async () => {
    process.env.GH_TOKEN = 'public-primary-one';
    process.env.GITHUB_TOKEN = 'public-fallback-one';
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-primary-one';
    process.env.GITHUB_ENTERPRISE_TOKEN = 'enterprise-fallback-one';
    const publicRepo = { kind: 'issue', number: 1, repo: 'github.com/a/b' } as const;
    expect(firstLine(await tool.handler(publicRepo))).toBe('Fetched live');
    expect(firstLine(await tool.handler(publicRepo))).toBe('Cached: 0s ago');
    process.env.GITHUB_TOKEN = 'public-fallback-two';
    expect(firstLine(await tool.handler(publicRepo))).toBe('Cached: 0s ago');
    process.env.GH_TOKEN = 'public-primary-two';
    expect(firstLine(await tool.handler(publicRepo))).toBe('Fetched live');

    const enterpriseRepo = { kind: 'issue', number: 2, repo: 'ghe.example.com/a/b' } as const;
    expect(firstLine(await tool.handler(enterpriseRepo))).toBe('Fetched live');
    expect(firstLine(await tool.handler(enterpriseRepo))).toBe('Cached: 0s ago');
    process.env.GITHUB_ENTERPRISE_TOKEN = 'enterprise-fallback-two';
    expect(firstLine(await tool.handler(enterpriseRepo))).toBe('Cached: 0s ago');
    process.env.GH_ENTERPRISE_TOKEN = 'enterprise-primary-two';
    expect(firstLine(await tool.handler(enterpriseRepo))).toBe('Fetched live');
  });

  it('disables the cache when the active token cannot be read', async () => {
    delete process.env.GH_TOKEN;
    process.env.FAKE_GH_AUTH_FAIL = '1';
    const first = await tool.handler(issue1);
    const second = await tool.handler(issue1);
    expect(firstLine(first)).toBe('Cache disabled; fetched live');
    expect(firstLine(second)).toBe('Cache disabled; fetched live');
    expect(callsOf('issue')).toHaveLength(2);
    expect(cachedFiles()).toEqual([]);
  });

  it('reads the gh hosts file from $AppData/GitHub CLI on Windows', async () => {
    delete process.env.GH_TOKEN;
    delete process.env.GH_CONFIG_DIR;
    const appData = join(root, 'appdata');
    const winGhConfig = join(appData, 'GitHub CLI');
    mkdirSync(winGhConfig, { recursive: true });
    writeFileSync(join(winGhConfig, 'hosts.yml'), 'github.com:\n  user: windows-tester\n');
    process.env.AppData = appData;
    process.env.FAKE_GH_TOKEN = 'win-keyring-token';
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const first = await tool.handler(issue1);
      const second = await tool.handler(issue1);
      expect(firstLine(first)).toBe('Fetched live');
      expect(firstLine(second)).toBe('Cached: 0s ago');
      expect(callsOf('issue')).toHaveLength(1);
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  it('fetches live every time and stores nothing without a credential source', async () => {
    delete process.env.GH_TOKEN;
    rmSync(join(process.env.GH_CONFIG_DIR as string, 'hosts.yml'));
    const first = await tool.handler(issue1);
    const second = await tool.handler(issue1);
    expect(firstLine(first)).toBe('Cache disabled; fetched live');
    expect(firstLine(second)).toBe('Cache disabled; fetched live');
    expect(callsOf('issue')).toHaveLength(2);
    expect(cachedFiles()).toEqual([]);
  });

  it('resolves the repository once per working directory and keys the views by it', async () => {
    const workB = join(root, 'work-b');
    mkdirSync(workB);
    writeFileSync(join(workB, 'repo.txt'), 'c/d\n');
    await tool.handler({ kind: 'issue', number: 1 });
    await tool.handler({ kind: 'issue', number: 1 });
    process.chdir(workB);
    await tool.handler({ kind: 'issue', number: 1 });
    expect(callsOf('repo')).toHaveLength(2);
    expect(callsOf('issue')).toEqual([
      ['issue', 'view', '1', '--repo', 'github.com/a/b'],
      ['issue', 'view', '1', '--repo', 'github.com/c/d'],
    ]);
    expect(cachedFiles()).toHaveLength(2);
  });

  it('answers an error that asks for repo when gh cannot resolve the repository, and calls no view', async () => {
    const empty = join(root, 'no-repo');
    mkdirSync(empty);
    process.chdir(empty);
    const result = await tool.handler({ kind: 'issue', number: 1 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/pass repo as owner\/name/);
    expect(callsOf('issue')).toHaveLength(0);
  });

  it('reads the review comments of a pull request only with comments true, keeps the base view and keeps that view apart', async () => {
    const withComments = await tool.handler({ kind: 'pr', number: 2, repo: 'a/b', comments: true });
    expect(calls()).toEqual([
      ['pr', 'view', '2', '--repo', 'a/b'],
      ['pr', 'view', '2', '--repo', 'a/b', '--comments'],
      ['api', 'repos/a/b/pulls/2/comments', '--paginate'],
    ]);
    expect(textOf(withComments)).toContain('PR 2');
    expect(textOf(withComments)).toContain('pr body');
    expect(textOf(withComments)).toContain('pr comment');
    expect(textOf(withComments)).toContain('f.ts:3 x: a][b');
    expect(textOf(withComments)).toContain('g.ts:5 y: c d');
    await tool.handler({ kind: 'pr', number: 2, repo: 'a/b' });
    expect(calls()).toHaveLength(4);
    expect(calls()[3]).toEqual(['pr', 'view', '2', '--repo', 'a/b']);
  });

  it('keeps an issue base view together with its comments', async () => {
    const withComments = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b', comments: true });
    expect(textOf(withComments)).toContain('Issue 1');
    expect(textOf(withComments)).toContain('issue body');
    expect(textOf(withComments)).toContain('issue comment');
    expect(callsOf('issue')).toEqual([
      ['issue', 'view', '1', '--repo', 'a/b'],
      ['issue', 'view', '1', '--repo', 'a/b', '--comments'],
    ]);
  });

  it('skips the inline review comment fetch with inlineComments false and keeps that view apart', async () => {
    const withoutInline = await tool.handler({
      kind: 'pr',
      number: 2,
      repo: 'a/b',
      comments: true,
      inlineComments: false,
    });
    expect(calls()).toEqual([
      ['pr', 'view', '2', '--repo', 'a/b'],
      ['pr', 'view', '2', '--repo', 'a/b', '--comments'],
    ]);
    expect(textOf(withoutInline)).toContain('pr body');
    expect(textOf(withoutInline)).toContain('pr comment');
    expect(textOf(withoutInline)).not.toContain('Review comments:');

    const withInline = await tool.handler({ kind: 'pr', number: 2, repo: 'a/b', comments: true });
    expect(calls().slice(2)).toEqual([
      ['pr', 'view', '2', '--repo', 'a/b'],
      ['pr', 'view', '2', '--repo', 'a/b', '--comments'],
      ['api', 'repos/a/b/pulls/2/comments', '--paginate'],
    ]);
    expect(textOf(withInline)).toContain('f.ts:3 x: a][b');
  });

  it('does not let an older background refresh overwrite a newer explicit refresh', async () => {
    await tool.handler(issue1);
    vi.setSystemTime(T0 + 301_000);
    process.env.FAKE_GH_ISSUE_BODY = 'background old';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '150';
    const stale = await tool.handler(issue1);
    expect(firstLine(stale)).toBe('Cached: 5m ago (refreshing in background)');
    await vi.waitFor(() => expect(callsOf('issue')).toHaveLength(2));

    process.env.FAKE_GH_ISSUE_BODY = 'explicit new';
    process.env.FAKE_GH_ISSUE_DELAY_MS = '0';
    const refreshed = await tool.handler({ ...issue1, refresh: true });
    expect(textOf(refreshed)).toContain('explicit new');
    await new Promise((resolve) => setTimeout(resolve, 350));

    const after = await tool.handler(issue1);
    expect(textOf(after)).toContain('explicit new');
    expect(textOf(after)).not.toContain('background old');
  });

  it('asks for a pull request diff without colour', async () => {
    const result = await tool.handler({ kind: 'pr-diff', number: 3, repo: 'a/b' });
    expect(calls()).toEqual([['pr', 'diff', '3', '--repo', 'a/b', '--color', 'never']]);
    expect(textOf(result)).toContain('+added');
  });

  it('refuses a repo that is not owner/name, and a number that is not a positive integer, before gh runs', async () => {
    const badRepo = await tool.handler({ kind: 'issue', number: 1, repo: 'a/b; rm -rf x' });
    const badNumber = await tool.handler({ kind: 'issue', number: 1.5, repo: 'a/b' });
    expect(badRepo.isError).toBe(true);
    expect(badNumber.isError).toBe(true);
    expect(calls()).toEqual([]);
  });

  it('puts the freshness note on the first line, before the framed untrusted text', async () => {
    const result = await tool.handler(issue1);
    const text = textOf(result);
    expect(firstLine(result)).toBe('Fetched live');
    expect(text.indexOf('--- UNTRUSTED CLI RESPONSE (github_view')).toBeGreaterThan(0);
    expect(text.indexOf('--- END UNTRUSTED CLI RESPONSE ---')).toBeGreaterThan(text.indexOf('Issue 1'));
  });

  it('caps the whole result at 40 KB, the frame included', async () => {
    process.env.FAKE_GH_BODY_BYTES = '100000';
    const result = await tool.handler(issue1);
    expect(Buffer.byteLength(textOf(result))).toBeLessThanOrEqual(40 * 1024);
    expect(textOf(result)).toMatch(/bytes cut/);
  });

  it('stores views in a 0700 directory as 0600 files', async () => {
    await tool.handler(issue1);
    expect(cachedFiles()).toHaveLength(1);
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    for (const file of cachedFiles()) {
      expect(statSync(join(cacheDir, file)).mode & 0o777).toBe(0o600);
    }
  });

  it('answers an error and stores nothing when gh fails', async () => {
    process.env.FAKE_GH_FAIL = '1';
    const result = await tool.handler(issue1);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('simulated failure');
    expect(cachedFiles()).toEqual([]);
  });

  it('reports a failed background refresh on stderr only and keeps serving the stored view', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    await tool.handler(issue1);
    process.env.FAKE_GH_FAIL = '1';
    vi.setSystemTime(T0 + 301_000);
    const stale = await tool.handler(issue1);
    expect(stale.isError).toBeFalsy();
    expect(firstLine(stale)).toBe('Cached: 5m ago (refreshing in background)');
    await vi.waitFor(() => expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/background refresh/)));
    expect(callsOf('issue')).toHaveLength(2);
  });

  it('keeps the resolved host in gh calls and cache keys for enterprise and github.com repositories', async () => {
    process.env.FAKE_GH_REPO_HOST = 'ghe.example.com';
    const enterprise = join(root, 'enterprise');
    mkdirSync(enterprise);
    writeFileSync(join(enterprise, 'repo.txt'), 'e/r\n');
    process.chdir(enterprise);
    const enterprisePr = { kind: 'pr', number: 2, comments: true } as const;
    const first = await tool.handler(enterprisePr);
    expect(firstLine(first)).toBe('Fetched live');
    expect(calls()).toEqual([
      ['repo', 'view', '--json', 'nameWithOwner,url'],
      ['auth', 'token', '--hostname', 'ghe.example.com'],
      ['pr', 'view', '2', '--repo', 'ghe.example.com/e/r'],
      ['pr', 'view', '2', '--repo', 'ghe.example.com/e/r', '--comments'],
      ['api', 'repos/e/r/pulls/2/comments', '--paginate', '--hostname', 'ghe.example.com'],
    ]);

    process.env.FAKE_GH_REPO_HOST = 'github.com';
    const github = join(root, 'github');
    mkdirSync(github);
    writeFileSync(join(github, 'repo.txt'), 'e/r\n');
    process.chdir(github);
    const second = await tool.handler(enterprisePr);
    expect(firstLine(second)).toBe('Fetched live');
    expect(calls().slice(5)).toEqual([
      ['repo', 'view', '--json', 'nameWithOwner,url'],
      ['pr', 'view', '2', '--repo', 'github.com/e/r'],
      ['pr', 'view', '2', '--repo', 'github.com/e/r', '--comments'],
      ['api', 'repos/e/r/pulls/2/comments', '--paginate', '--hostname', 'github.com'],
    ]);
    expect(cachedFiles()).toHaveLength(2);
  });

  it('folds long inline-comment whitespace in linear time without joining non-newline spaces', async () => {
    const longBody = 'a' + ' '.repeat(60_000) + 'b';
    process.env.FAKE_GH_COMMENT_BODY = longBody;
    const start = performance.now();
    const result = await tool.handler({ kind: 'pr', number: 2, repo: 'a/b', comments: true });
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(1500);
    expect(textOf(result)).toContain('f.ts:3 x: a');
    expect(textOf(result)).not.toContain('f.ts:3 x: a b');
  });

  it('skips the stored view when refresh is true and stores the new one', async () => {
    await tool.handler(issue1);
    const again = await tool.handler({ ...issue1, refresh: true });
    expect(firstLine(again)).toBe('Fetched live');
    expect(callsOf('issue')).toHaveLength(2);
  });

  it('preserves a port in the resolved repository host', async () => {
    process.env.FAKE_GH_REPO_HOST = 'ghe.example.com:8443';
    const work = join(root, 'port-work');
    mkdirSync(work);
    writeFileSync(join(work, 'repo.txt'), 'e/r\n');
    process.chdir(work);
    const first = await tool.handler({ kind: 'issue', number: 1 });
    expect(firstLine(first)).toBe('Fetched live');
    expect(calls()).toEqual([
      ['repo', 'view', '--json', 'nameWithOwner,url'],
      ['auth', 'token', '--hostname', 'ghe.example.com:8443'],
      ['issue', 'view', '1', '--repo', 'ghe.example.com:8443/e/r'],
    ]);
    const explicit = await tool.handler({ kind: 'issue', number: 2, repo: 'ghe.example.com:8443/a/b' });
    expect(firstLine(explicit)).toBe('Fetched live');
    expect(callsOf('issue')[1]).toEqual(['issue', 'view', '2', '--repo', 'ghe.example.com:8443/a/b']);
  });

  it('times out a hanging gh auth token, disables cache and terminates gh', async () => {
    delete process.env.GH_TOKEN;
    process.env.FAKE_GH_HANG = 'auth token';
    const pidFile = join(root, 'auth.pid');
    process.env.FAKE_GH_PID_FILE = pidFile;
    const result = await tool.handler(issue1);
    expect(firstLine(result)).toBe('Cache disabled; fetched live');
    expect(cachedFiles()).toEqual([]);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(Number.isInteger(pid)).toBe(true);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  }, 15_000);

  it('times out a hanging gh view without publishing cache and terminates gh', async () => {
    process.env.FAKE_GH_HANG = 'issue view';
    const pidFile = join(root, 'view.pid');
    process.env.FAKE_GH_PID_FILE = pidFile;
    const result = await tool.handler(issue1);
    expect(result.isError).toBe(true);
    expect(cachedFiles()).toEqual([]);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(Number.isInteger(pid)).toBe(true);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  }, 40_000);

  it('re-fetches and replaces malformed or structurally invalid cached records', async () => {
    await tool.handler(issue1);
    const [file] = cachedFiles();
    expect(file).toBeDefined();
    const path = join(cacheDir, file);
    writeFileSync(path, '{not json');
    const malformed = await tool.handler(issue1);
    expect(firstLine(malformed)).toBe('Fetched live');
    expect(textOf(malformed)).toContain('Issue 1');
    expect(JSON.parse(readFileSync(path, 'utf8')).text).toContain('Issue 1');

    writeFileSync(path, JSON.stringify({ fetchedAt: 1, text: 42 }));
    const invalidShape = await tool.handler(issue1);
    expect(firstLine(invalidShape)).toBe('Fetched live');
    expect(textOf(invalidShape)).toContain('Issue 1');
    expect(callsOf('issue')).toHaveLength(3);
  });

  it('clears forced coloring for machine-readable gh JSON', async () => {
    process.env.CLICOLOR_FORCE = '1';
    process.env.GH_FORCE_TTY = '80';
    const inline = await tool.handler({ kind: 'pr', number: 2, repo: 'a/b', comments: true });
    expect(firstLine(inline)).toBe('Fetched live');
    expect(textOf(inline)).toContain('f.ts:3 x: a][b');

    const work = join(root, 'color-work');
    mkdirSync(work);
    writeFileSync(join(work, 'repo.txt'), 'e/r\n');
    process.chdir(work);
    const resolved = await tool.handler({ kind: 'issue', number: 1 });
    expect(firstLine(resolved)).toBe('Fetched live');
    expect(textOf(resolved)).toContain('Issue 1');
  });

  it('is an open-world tool', () => {
    expect(tool.annotations).toEqual({ openWorldHint: true });
  });
});
