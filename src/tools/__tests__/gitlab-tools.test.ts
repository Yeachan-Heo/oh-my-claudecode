/**
 * gitlab_view and gitlab_write (OMC_ENABLE_TOOLS=gitlab): merge requests, issues, files, pipelines, jobs, search and
 * the merge request writes through the glab CLI, and the worktrees of merge requests through git. glab and git are
 * replaced by scripts in PATH that log every call they get; GitLab answers from a route table the test writes.
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOptInTools } from '../opt-in-tools.js';
import { gitlabView } from '../gitlab-tools.js';
import { configDefaultHost, configHosts, runProcess } from '../gitlab/glab.js';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

interface GitlabTool {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
  handler: (args: unknown) => Promise<ToolResult>;
}

interface Route {
  re: string;
  method?: string;
  out?: string;
  err?: string;
}

interface GlabCall {
  args: string[];
  stdin: string;
}

const IS_WINDOWS = process.platform === 'win32';
const T0 = Date.parse('2026-12-18T12:00:00Z');
const PROJECT = 'g%2Fs%2Fp';
const SAVED_CWD = process.cwd();
const SOURCE_BRANCH = 'feat-login';

const TOUCHED_ENV = [
  'PATH',
  'CLAUDE_PLUGIN_DATA',
  'GITLAB_TOKEN',
  'GITLAB_ACCESS_TOKEN',
  'OAUTH_TOKEN',
  'GITLAB_HOST',
  'GITLAB_URI',
  'GITLAB_URL',
  'GL_HOST',
  'GLAB_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'OMC_GITHUB_CACHE_SOFT_TTL_SEC',
  'OMC_GITHUB_CACHE_HARD_TTL_SEC',
  'FAKE_GLAB_LOG',
  'FAKE_GLAB_ROUTES',
  'FAKE_GIT_LOG',
  'FAKE_GIT_REAL',
  'FAKE_GIT_REMOTE',
  'FAKE_GIT_MR_HEAD',
  'FAKE_GIT_WT_HEAD',
  'FAKE_GIT_ANCESTOR',
  'FAKE_GIT_CORE_SSH',
  'FAKE_GIT_LOCAL_BRANCH',
  'GIT_SSH_COMMAND',
] as const;
const savedEnv = new Map<string, string | undefined>(TOUCHED_ENV.map((name) => [name, process.env[name]]));

// The glab stand-in: logs its arguments and stdin, then answers the first route whose pattern matches the endpoint.
const FAKE_GLAB = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch {}
fs.appendFileSync(process.env.FAKE_GLAB_LOG, JSON.stringify({ args, stdin }) + '\\n');
const key = args[0] === 'api' ? args[1] : args.join(' ');
const at = args.indexOf('--method');
const method = at >= 0 ? args[at + 1] : 'GET';
const routes = JSON.parse(fs.readFileSync(process.env.FAKE_GLAB_ROUTES, 'utf8'));
const route = routes.find((r) => (r.method || 'GET') === method && new RegExp(r.re).test(key));
if (!route) { process.stderr.write('404 no route for ' + method + ' ' + key + '\\n'); process.exit(1); }
if (route.err) { process.stderr.write(route.err + '\\n'); process.exit(1); }
process.stdout.write(route.out ?? '');
`;

// The git stand-in: the worktree, fetch, push and remote calls are answered here, every other call goes to real git.
const FAKE_GIT = `#!${process.execPath}
const fs = require('fs');
const { spawnSync } = require('child_process');
let args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GIT_LOG, JSON.stringify(args) + '\\n');
fs.appendFileSync(process.env.FAKE_GIT_LOG + '.env', String(process.env.GIT_TERMINAL_PROMPT ?? '') + '\\n');
fs.appendFileSync(process.env.FAKE_GIT_LOG + '.ssh', String(process.env.GIT_SSH_COMMAND ?? '') + '\\n');
const dir = args[0] === '-C' ? args[1] : process.cwd();
if (args[0] === '-C') args = args.slice(2);
if (args[0] === 'remote' && args[1] === 'get-url') { process.stdout.write((process.env.FAKE_GIT_REMOTE || '') + '\\n'); process.exit(0); }
if (args[0] === 'worktree' && args[1] === 'add') { fs.mkdirSync(args[args.length - 2], { recursive: true }); process.exit(0); }
if (args[0] === 'fetch' || args[0] === 'push' || args[0] === 'merge') process.exit(0);
if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') { process.stdout.write(dir + '\\n'); process.exit(0); }
if (args[0] === 'rev-parse' && args[1] === '--verify') process.exit(process.env.FAKE_GIT_LOCAL_BRANCH === 'yes' ? 0 : 1);
if (args[0] === 'rev-parse' && args[1].startsWith('refs/omc/mr/')) { process.stdout.write((process.env.FAKE_GIT_MR_HEAD || 'a'.repeat(40)) + '\\n'); process.exit(0); }
if (args[0] === 'rev-parse' && args[1] === 'HEAD') { process.stdout.write((process.env.FAKE_GIT_WT_HEAD || 'a'.repeat(40)) + '\\n'); process.exit(0); }
if (args[0] === 'merge-base') process.exit(process.env.FAKE_GIT_ANCESTOR === 'yes' ? 0 : 1);
if (args[0] === 'config') {
  if (process.env.FAKE_GIT_CORE_SSH) { process.stdout.write(process.env.FAKE_GIT_CORE_SSH + '\\n'); process.exit(0); }
  process.exit(1);
}
const real = spawnSync(process.env.FAKE_GIT_REAL, process.argv.slice(2), { stdio: ['ignore', 'pipe', 'pipe'] });
process.stdout.write(real.stdout);
process.stderr.write(real.stderr);
process.exit(real.status ?? 1);
`;

const MR = {
  iid: 5,
  title: 'Fix login',
  state: 'opened',
  source_branch: SOURCE_BRANCH,
  target_branch: 'main',
  web_url: 'https://gitlab.com/g/s/p/-/merge_requests/5',
  author: { username: 'ann' },
  description: 'Adds the login form.',
  source_project_id: 2,
  target_project_id: 2,
  diff_refs: { base_sha: 'a1', start_sha: 'a1', head_sha: 'b2' },
};

let root: string;
let work: string;
let glabLog: string;
let gitLog: string;
let routesFile: string;
let tool: GitlabTool;
let realGit: string;

const glabCalls = (): GlabCall[] =>
  existsSync(glabLog)
    ? readFileSync(glabLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as GlabCall)
    : [];
const glabArgs = (): string[][] => glabCalls().map((call) => call.args);
const gitCalls = (): string[][] =>
  existsSync(gitLog)
    ? readFileSync(gitLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
    : [];
const textOf = (result: ToolResult): string => result.content[0].text;
const firstLine = (result: ToolResult): string => textOf(result).split('\n')[0];
const setRoutes = (routes: Route[]): void => writeFileSync(routesFile, JSON.stringify(routes));
const json = (value: unknown): string => JSON.stringify(value);
const baseRoutes = (): Route[] => [
  { re: `^projects/${PROJECT}/merge_requests/5$`, out: json(MR) },
  { re: '^projects/2$', out: json({ id: 2, path_with_namespace: 'g/s/p' }) },
];

async function loadTool(): Promise<GitlabTool> {
  const found = buildOptInTools({ OMC_ENABLE_TOOLS: 'gitlab' }).find((t) => t.name === 'gitlab_view');
  if (!found) throw new Error('gitlab_view is not registered with OMC_ENABLE_TOOLS=gitlab');
  return found as unknown as GitlabTool;
}

async function loadWriteTool(): Promise<GitlabTool> {
  const found = buildOptInTools({ OMC_ENABLE_TOOLS: 'gitlab' }).find((t) => t.name === 'gitlab_write');
  if (!found) throw new Error('gitlab_write is not registered with OMC_ENABLE_TOOLS=gitlab');
  return found as unknown as GitlabTool;
}

function clearEnv(): void {
  for (const name of [
    'GITLAB_TOKEN',
    'GITLAB_ACCESS_TOKEN',
    'OAUTH_TOKEN',
    'GITLAB_HOST',
    'GITLAB_URI',
    'GITLAB_URL',
    'GL_HOST',
    'GLAB_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'OMC_GITHUB_CACHE_SOFT_TTL_SEC',
    'OMC_GITHUB_CACHE_HARD_TTL_SEC',
    'FAKE_GIT_REMOTE',
    'FAKE_GIT_MR_HEAD',
    'FAKE_GIT_WT_HEAD',
    'FAKE_GIT_ANCESTOR',
    'FAKE_GIT_CORE_SSH',
    'FAKE_GIT_LOCAL_BRANCH',
    'GIT_SSH_COMMAND',
  ]) {
    delete process.env[name];
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-gitlab-tools-'));
  work = join(root, 'work');
  mkdirSync(work);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'glab'), FAKE_GLAB, { mode: 0o755 });
  writeFileSync(join(bin, 'git'), FAKE_GIT, { mode: 0o755 });
  glabLog = join(root, 'glab-calls.log');
  gitLog = join(root, 'git-calls.log');
  routesFile = join(root, 'routes.json');
  realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  // The work directory is a git repository: validateWorkingDirectory fails closed on a directory without its own .git.
  execFileSync(realGit, ['init', '-q', work]);
  process.chdir(work);
  process.env.PATH = `${bin}${delimiter}${savedEnv.get('PATH') ?? ''}`;
  process.env.FAKE_GLAB_LOG = glabLog;
  process.env.FAKE_GLAB_ROUTES = routesFile;
  process.env.FAKE_GIT_LOG = gitLog;
  process.env.FAKE_GIT_REAL = realGit;
  process.env.CLAUDE_PLUGIN_DATA = join(root, 'plugin-data');
  clearEnv();
  process.env.GITLAB_TOKEN = 'token-one';
  setRoutes(baseRoutes());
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

describe.skipIf(IS_WINDOWS)('gitlab_view', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    tool = await loadTool();
  });

  it('calls glab api once for a merge request and answers the second read from memory with its age', async () => {
    const first = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    const second = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(glabArgs()).toEqual([['api', `projects/${PROJECT}/merge_requests/5`, '--hostname', 'gitlab.com']]);
    expect(firstLine(first)).toBe('Fetched live');
    expect(firstLine(second)).toBe('Cached: 0s ago');
    expect(textOf(first)).toContain('Fix login');
    expect(textOf(first)).toContain('--- UNTRUSTED CLI RESPONSE (gitlab_view');
  });

  it('refetches a merge request with refresh true, and an older one after the soft TTL in the background', async () => {
    await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5, refresh: true });
    expect(glabArgs()).toHaveLength(2);
    setRoutes([{ re: `^projects/${PROJECT}/merge_requests/5$`, out: json({ ...MR, title: 'Fix login, refreshed' }) }]);
    vi.setSystemTime(T0 + 301_000);
    const stale = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(firstLine(stale)).toBe('Cached: 5m ago (refreshing in background)');
    expect(textOf(stale)).toContain('Fix login');
    // The background refresh replaces the stored view, so the next read is fresh and carries the new title.
    await vi.waitFor(async () => {
      const again = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
      expect(firstLine(again)).toBe('Cached: 0s ago');
      expect(textOf(again)).toContain('Fix login, refreshed');
    });
  });

  it('fetches live again when GITLAB_TOKEN changes between two reads', async () => {
    await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    process.env.GITLAB_TOKEN = 'token-two';
    const second = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(glabArgs()).toHaveLength(2);
    expect(firstLine(second)).toBe('Fetched live');
  });

  it('caches nothing when there are no credentials', async () => {
    delete process.env.GITLAB_TOKEN;
    process.env.GLAB_CONFIG_DIR = join(root, 'empty-glab');
    await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    const second = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(glabArgs()).toHaveLength(2);
    expect(firstLine(second)).toBe('Cache disabled; fetched live');
  });

  it('refuses a project path with shell characters before glab runs', async () => {
    const result = await tool.handler({ op: 'mr', project: 'g/p; rm -rf x', iid: 5 });
    expect(result.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
  });

  it('reads a pipeline of a project given by its numeric id, the project a trigger job names', async () => {
    setRoutes([
      { re: '^projects/42/pipelines/88$', out: json({ id: 88, status: 'success', ref: SOURCE_BRANCH }) },
      { re: '^projects/42/pipelines/88/jobs', out: json([{ id: 9, name: 'unit', stage: 'test', status: 'success', allow_failure: false }]) },
      { re: '^projects/42/pipelines/88/bridges', out: json([]) },
    ]);
    const result = await tool.handler({ op: 'pipeline_view', project: '42', pipeline_id: 88 });
    expect(result.isError).toBeFalsy();
    expect(glabArgs()[0]).toEqual(['api', 'projects/42/pipelines/88', '--hostname', 'gitlab.com']);
    expect(textOf(result)).toContain('  test/unit success (job_id 9)');
  });

  it('reads a merge request of a project given by its numeric id live, every time, and keeps no stored view of it', async () => {
    setRoutes([{ re: '^projects/42/merge_requests/5$', out: json(MR) }]);
    const first = await tool.handler({ op: 'mr', project: '42', iid: 5 });
    const second = await tool.handler({ op: 'mr', project: '42', iid: 5 });
    expect(first.isError).toBeFalsy();
    expect(textOf(second)).toContain('Fix login');
    expect(glabArgs()).toEqual([
      ['api', 'projects/42/merge_requests/5', '--hostname', 'gitlab.com'],
      ['api', 'projects/42/merge_requests/5', '--hostname', 'gitlab.com'],
    ]);
  });

  it.each(['0', '-1', '4a'])('refuses the project %s, which is neither a group path nor a positive id, before glab runs', async (project) => {
    const result = await tool.handler({ op: 'pipeline_view', project, pipeline_id: 88 });
    expect(result.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
  });

  it('refuses a host that is not trusted while a token is set, and allows the host of GITLAB_HOST', async () => {
    const refused = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5, host: 'evil.example' });
    expect(refused.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
    process.env.GITLAB_HOST = 'gitlab.internal.example';
    const allowed = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5, host: 'gitlab.internal.example' });
    expect(allowed.isError).toBeFalsy();
    expect(glabArgs()).toEqual([
      ['api', `projects/${PROJECT}/merge_requests/5`, '--hostname', 'gitlab.internal.example'],
    ]);
  });

  it('reads an issue, the diff of a merge request and a file at a ref', async () => {
    setRoutes([
      ...baseRoutes(),
      { re: `^projects/${PROJECT}/issues/3$`, out: json({ iid: 3, title: 'Crash', state: 'opened' }) },
      {
        re: `^projects/${PROJECT}/merge_requests/5/changes$`,
        out: json({ changes: [{ old_path: 'a.ts', new_path: 'a.ts', diff: '@@ -1 +1 @@\n+added\n' }] }),
      },
      {
        re: `^projects/${PROJECT}/repository/files/src%2Fa.ts`,
        out: json({ file_name: 'a.ts', encoding: 'base64', content: Buffer.from('export const a = 1;\n').toString('base64') }),
      },
    ]);
    const issue = await tool.handler({ op: 'issue', project: 'g/s/p', iid: 3 });
    const diff = await tool.handler({ op: 'mr_diff', project: 'g/s/p', iid: 5 });
    const file = await tool.handler({ op: 'file', project: 'g/s/p', path: 'src/a.ts', ref: 'main' });
    expect(textOf(issue)).toContain('Crash');
    expect(textOf(diff)).toContain('+added');
    expect(textOf(file)).toContain('export const a = 1;');
    expect(glabArgs()).toContainEqual([
      'api',
      `projects/${PROJECT}/repository/files/src%2Fa.ts?ref=main`,
      '--hostname',
      'gitlab.com',
    ]);
  });

  it('takes the project from the origin remote when project is not given', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    const result = await tool.handler({ op: 'mr', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(glabArgs()).toEqual([['api', `projects/${PROJECT}/merge_requests/5`, '--hostname', 'gitlab.com']]);
  });

  it('answers the pipeline of a merge request, and watch reports done false while it still runs, after 100 s by default', async () => {
    setRoutes([
      ...baseRoutes(),
      { re: `^projects/${PROJECT}/merge_requests/5/pipelines`, out: json([{ id: 77 }]) },
      { re: `^projects/${PROJECT}/pipelines/77$`, out: json({ id: 77, status: 'running', ref: SOURCE_BRANCH }) },
      { re: `^projects/${PROJECT}/pipelines/77/jobs`, out: json([{ id: 9, name: 'unit', stage: 'test', status: 'running', allow_failure: true }]) },
      { re: `^projects/${PROJECT}/pipelines/77/bridges`, out: json([]) },
    ]);
    let now = T0;
    const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
    const result = await gitlabView({ op: 'pipeline_watch', project: 'g/s/p', iid: 5 }, clock);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('done:false');
    expect(textOf(result)).toContain('unit');
    expect(now - T0).toBe(100_000);
  }, 30_000);

  it('gives the job_id of a job, and the pipeline_id and project of the pipeline a trigger job started, with no job_id for the trigger job', async () => {
    setRoutes([
      ...baseRoutes(),
      { re: `^projects/${PROJECT}/merge_requests/5/pipelines`, out: json([{ id: 77 }]) },
      { re: `^projects/${PROJECT}/pipelines/77$`, out: json({ id: 77, status: 'failed', ref: SOURCE_BRANCH }) },
      {
        re: `^projects/${PROJECT}/pipelines/77/jobs`,
        out: json([
          { id: 9, name: 'unit', stage: 'test', status: 'failed', allow_failure: false },
          { name: 'lint', stage: 'test', status: 'failed', allow_failure: false },
        ]),
      },
      {
        re: `^projects/${PROJECT}/pipelines/77/bridges`,
        out: json([
          { id: 10, name: 'child', stage: 'deploy', status: 'failed', downstream_pipeline: { id: 88, project_id: 42, status: 'failed' } },
          { id: 11, name: 'noproject', stage: 'deploy', status: 'manual', downstream_pipeline: { id: 89 } },
          { name: 'none', stage: 'deploy', status: 'manual', downstream_pipeline: null },
        ]),
      },
    ]);
    const result = await tool.handler({ op: 'pipeline_view', project: 'g/s/p', iid: 5 });
    const lines = textOf(result).split('\n');
    expect(result.isError).toBeFalsy();
    expect(lines).toContain('  test/unit failed (job_id 9)');
    expect(lines).toContain('  test/lint failed');
    expect(lines).toContain('  deploy/child failed (downstream pipeline_id 88, project 42, host gitlab.com, failed)');
    expect(lines).toContain('  deploy/noproject manual (downstream pipeline_id 89, host gitlab.com)');
    expect(lines).toContain('  deploy/none manual (no downstream pipeline)');
    expect(textOf(result)).not.toContain('job_id 10');
    expect(textOf(result)).not.toContain('job_id 11');
  });

  it('gives the host of the request in a trigger job line, though the environment names another host', async () => {
    process.env.GITLAB_HOST = 'gitlab.corp.example';
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.internal.example:g/s/p.git';
    setRoutes([
      ...baseRoutes(),
      { re: `^projects/${PROJECT}/merge_requests/5/pipelines`, out: json([{ id: 77 }]) },
      { re: `^projects/${PROJECT}/pipelines/77$`, out: json({ id: 77, status: 'failed', ref: SOURCE_BRANCH }) },
      { re: `^projects/${PROJECT}/pipelines/77/jobs`, out: json([]) },
      {
        re: `^projects/${PROJECT}/pipelines/77/bridges`,
        out: json([{ id: 10, name: 'child', stage: 'deploy', status: 'failed', downstream_pipeline: { id: 88, project_id: 42, status: 'failed' } }]),
      },
    ]);
    const result = await tool.handler({ op: 'pipeline_view', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(textOf(result).split('\n')).toContain('  deploy/child failed (downstream pipeline_id 88, project 42, host gitlab.internal.example, failed)');
  });

  it('answers an error for a watch timeout above 1800 s, before glab runs', async () => {
    const result = await tool.handler({ op: 'pipeline_watch', project: 'g/s/p', iid: 5, timeout_s: 2000 });
    expect(result.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
  });

  it('keeps the last 24 KB of a 200 KB job log and stores the whole trace in a 0600 file', async () => {
    const trace = Array.from({ length: 12000 }, (_, i) => `trace line ${i}`).join('\n');
    setRoutes([...baseRoutes(), { re: `^projects/${PROJECT}/jobs/9/trace$`, out: trace }]);
    const result = await tool.handler({ op: 'job_log', project: 'g/s/p', job_id: 9 });
    const text = textOf(result);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(24 * 1024);
    expect(text).toContain('trace line 11999');
    expect(text).not.toContain('trace line 0\n');
    const dir = join(work, '.omc', 'artifacts', 'gitlab');
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(statSync(join(dir, files[0])).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, files[0]), 'utf8')).toBe(trace);
  });

  it('redacts a GitLab access token in a job trace, in the answer and in the saved file', async () => {
    // Built at run time, so the source holds no token-shaped literal that secret scanning rejects.
    const token = ['glpat', 'a1B2c3D4e5F6g7H8i9J0'].join('-');
    setRoutes([
      ...baseRoutes(),
      { re: `^projects/${PROJECT}/jobs/9/trace$`, out: `clone https://oauth2:${token}@gitlab.com/g/s/p.git\n` },
    ]);
    const result = await tool.handler({ op: 'job_log', project: 'g/s/p', job_id: 9 });
    expect(textOf(result)).not.toContain(token);
    const dir = join(work, '.omc', 'artifacts', 'gitlab');
    const [file] = readdirSync(dir);
    expect(readFileSync(join(dir, file), 'utf8')).not.toContain(token);
  });

  it('keeps a job trace out of the .omc of a git repository when OMC_STATE_DIR is set', async () => {
    execFileSync(realGit, ['init', '-q', work]);
    process.env.OMC_STATE_DIR = join(root, 'state');
    try {
      setRoutes([...baseRoutes(), { re: `^projects/${PROJECT}/jobs/9/trace$`, out: 'line\n' }]);
      await tool.handler({ op: 'job_log', project: 'g/s/p', job_id: 9 });
      expect(existsSync(join(work, '.omc'))).toBe(false);
    } finally {
      delete process.env.OMC_STATE_DIR;
    }
  });

  it('hides system notes of a merge request discussion unless include_system is true', async () => {
    setRoutes([
      ...baseRoutes(),
      {
        re: `^projects/${PROJECT}/merge_requests/5/discussions`,
        out: json([
          { id: 'd1', notes: [{ id: 1, system: true, body: 'changed the milestone' }] },
          { id: 'd2', notes: [{ id: 2, system: false, body: 'please rename', author: { username: 'bob' } }] },
        ]),
      },
    ]);
    const hidden = await tool.handler({ op: 'mr_discussions', project: 'g/s/p', iid: 5 });
    expect(textOf(hidden)).toContain('please rename');
    expect(textOf(hidden)).not.toContain('changed the milestone');
    const shown = await tool.handler({ op: 'mr_discussions', project: 'g/s/p', iid: 5, include_system: true });
    expect(textOf(shown)).toContain('changed the milestone');
  });
});

describe.skipIf(IS_WINDOWS)('gitlab_write', () => {
  beforeEach(async () => {
    tool = await loadWriteTool();
  });

  it('names the merge request and its URL when mr_create cannot set the description, and says to finish it with mr_update', async () => {
    setRoutes([
      { re: '^mr create', out: 'https://gitlab.com/g/s/p/-/merge_requests/9\n' },
      { re: `^projects/${PROJECT}/merge_requests/9$`, method: 'PUT', err: '500 boom' },
    ]);
    const result = await tool.handler({ op: 'mr_create', project: 'g/s/p', title: 'Add login', body: 'text' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('https://gitlab.com/g/s/p/-/merge_requests/9');
    expect(textOf(result)).toContain('merge request 9 was created');
    expect(textOf(result)).toContain('mr_update');
  });

  it('refuses a project id for a write, which takes only the group/project path, before glab runs', async () => {
    const result = await tool.handler({ op: 'mr_create', project: '42', title: 'Add login' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain('project id');
    expect(glabArgs()).toEqual([]);
  });

  it('reads a stored view of the merge request again after a write fails part way', async () => {
    const view = await loadTool();
    setRoutes(baseRoutes());
    await view.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    setRoutes([...baseRoutes(), { re: `^projects/${PROJECT}/merge_requests/5$`, method: 'PUT', err: '500 boom' }]);
    const failed = await tool.handler({ op: 'mr_update', project: 'g/s/p', iid: 5, body: 'new text' });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain('the description is not set');
    const again = await view.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(firstLine(again)).toBe('Fetched live');
  });

  it('refuses an mr_update that has nothing to change, before glab runs', async () => {
    const result = await tool.handler({ op: 'mr_update', project: 'g/s/p', iid: 5, source_branch: 'other' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('nothing to update');
    expect(glabArgs()).toEqual([]);
  });

  it('sets the description of the merge request whose URL glab printed last, not one of another project', async () => {
    setRoutes([
      { re: '^mr create', out: 'Revert https://gitlab.com/g/s/p/-/merge_requests/3\nhttps://gitlab.com/g/s/p/-/merge_requests/9\n' },
      { re: `^projects/${PROJECT}/merge_requests/9$`, method: 'PUT', out: json(MR) },
    ]);
    const created = await tool.handler({ op: 'mr_create', project: 'g/s/p', title: 'Add login', body: 'text' });
    expect(created.isError).toBeFalsy();
    expect(glabArgs().flat().some((arg) => arg.includes('merge_requests/3'))).toBe(false);
    expect(glabArgs()).toContainEqual(expect.arrayContaining([`projects/${PROJECT}/merge_requests/9`, '--method', 'PUT']));
  });

  it('refuses the description when glab printed only a merge request URL of another project', async () => {
    setRoutes([{ re: '^mr create', out: 'https://gitlab.com/other/repo/-/merge_requests/4\n' }]);
    const result = await tool.handler({ op: 'mr_create', project: 'g/s/p', title: 'Add login', body: 'text' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('merge request !4');
    expect(textOf(result)).toContain('do not create it again');
    expect(glabArgs().some((args) => args.includes('--method'))).toBe(false);
  });

  it('creates a merge request with --push=false and --yes, and the body only on stdin', async () => {
    setRoutes([
      { re: `^projects/${PROJECT}/merge_requests/9$`, method: 'PUT', out: json(MR) },
      { re: '^mr create', out: 'https://gitlab.com/g/s/p/-/merge_requests/9\n' }]);
    const result = await tool.handler({
      op: 'mr_create',
      project: 'g/s/p',
      title: 'Add login',
      source_branch: SOURCE_BRANCH,
      target_branch: 'main',
      body: 'secret-body-text',
    });
    expect(result.isError).toBeFalsy();
    const call = glabCalls()[0];
    expect(call.args).toContain('--push=false');
    expect(call.args).toContain('--yes');
    expect(call.args.join(' ')).not.toContain('secret-body-text');
    const [, put] = glabCalls();
    expect(put.args).toEqual(expect.arrayContaining(['--method', 'PUT']));
    expect(JSON.parse(put.stdin)).toEqual({ description: 'secret-body-text' });
  });

  it('replies to a discussion by the prefix of its id, with the JSON body on stdin', async () => {
    setRoutes([
      ...baseRoutes(),
      {
        re: `^projects/${PROJECT}/merge_requests/5/discussions\\?`,
        out: json([{ id: 'abcdef0123456789' }, { id: 'ffff000011112222' }]),
      },
      {
        re: `^projects/${PROJECT}/merge_requests/5/discussions/abcdef0123456789/notes$`,
        method: 'POST',
        out: json({ id: 31 }),
      },
    ]);
    const result = await tool.handler({ op: 'mr_note', project: 'g/s/p', iid: 5, discussion_id: 'abcdef01', body: 'done' });
    expect(result.isError).toBeFalsy();
    const post = glabCalls().find((call) => call.args.includes('POST'));
    expect(post?.args).toContain('--input');
    expect(JSON.parse(post?.stdin ?? '{}')).toEqual({ body: 'done' });
  });

  it('refuses a diff note without a line, before glab runs', async () => {
    const result = await tool.handler({ op: 'mr_note', project: 'g/s/p', iid: 5, path: 'a.ts', body: 'nit' });
    expect(result.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
  });

  it('refuses line or old_line without a path, and a path on a reply, before glab runs', async () => {
    const lineOnly = await tool.handler({ op: 'mr_note', project: 'g/s/p', iid: 5, line: 10, body: 'nit' });
    expect(lineOnly.isError).toBe(true);
    expect(textOf(lineOnly)).toContain('give the path too');
    const oldLineOnly = await tool.handler({ op: 'mr_note', project: 'g/s/p', iid: 5, old_line: 3, body: 'nit' });
    expect(oldLineOnly.isError).toBe(true);
    expect(textOf(oldLineOnly)).toContain('give the path too');
    const reply = await tool.handler({
      op: 'mr_note',
      project: 'g/s/p',
      iid: 5,
      path: 'a.ts',
      line: 10,
      discussion_id: 'abcdef01',
      body: 'done',
    });
    expect(reply.isError).toBe(true);
    expect(textOf(reply)).toContain('a reply has no position in the diff');
    expect(glabArgs()).toEqual([]);
  });

  it('checks out a merge request into one worktree, however often it is asked for', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    const first = await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    const second = await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    const path = join(work, '.omc', 'state', 'gitlab-worktrees', 'gitlab.com', 'g', 's', 'p', '5');
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(textOf(second)).toContain(path);
    expect(existsSync(path)).toBe(true);
    expect(gitCalls().filter((args) => args.includes('worktree'))).toHaveLength(1);
  });

  it('refuses to push a worktree whose push remote is not the source project of the merge request', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    setRoutes(baseRoutes());
    process.env.FAKE_GIT_REMOTE = 'https://gitlab.com/other/fork.git';
    const result = await tool.handler({ op: 'mr_push', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBe(true);
    expect(gitCalls().some((args) => args.includes('push'))).toBe(false);
  });

  it('pushes the worktree to the source branch when the push remote is the source project', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    setRoutes(baseRoutes());
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    const result = await tool.handler({ op: 'mr_push', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBeFalsy();
    const push = gitCalls().find((args) => args.includes('push'));
    expect(push).toBeDefined();
    expect(push).toContain(`HEAD:${SOURCE_BRANCH}`);
    expect(push).not.toContain('--force');
  });

  it('fetches a merge request again after gitlab_write changed it', async () => {
    const view = await loadTool();
    await view.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    setRoutes([
      { re: '^mr update', out: 'merge request 5 updated' },
      { re: `^projects/${PROJECT}/merge_requests/5$`, out: json({ ...MR, title: 'Fix login, now ready' }) },
    ]);
    await tool.handler({ op: 'mr_update', project: 'g/s/p', iid: 5, title: 'Fix login, now ready' });
    const after = await view.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(firstLine(after)).toBe('Fetched live');
    expect(textOf(after)).toContain('Fix login, now ready');
  });

  it('updates a merge request through glab with the flags it was given and the description only on stdin', async () => {
    setRoutes([
      { re: '^mr update', out: '' },
      { re: `^projects/${PROJECT}/merge_requests/5$`, method: 'PUT', out: json(MR) },
    ]);
    const result = await tool.handler({
      op: 'mr_update',
      project: 'g/s/p',
      iid: 5,
      title: 'New title',
      target_branch: 'dev',
      draft: false,
      body: 'secret-update-text',
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('merge request 5 updated');
    const [call] = glabCalls();
    expect(call.args.slice(0, 6)).toEqual(['mr', 'update', '5', '--yes', '--repo', 'gitlab.com/g/s/p']);
    expect(call.args).toEqual(expect.arrayContaining(['--title', 'New title', '--target-branch', 'dev', '--ready']));
    expect(call.args).not.toContain('--draft');
    expect(call.args.join(' ')).not.toContain('secret-update-text');
    const put = glabCalls()[1];
    expect(put.args).toEqual(expect.arrayContaining(['--method', 'PUT']));
    expect(JSON.parse(put.stdin)).toEqual({ description: 'secret-update-text' });
  });

  it('marks a merge request as a draft on mr_update with draft true, and refuses mr_update without iid', async () => {
    setRoutes([{ re: '^mr update', out: '' }]);
    await tool.handler({ op: 'mr_update', project: 'g/s/p', iid: 5, draft: true });
    expect(glabArgs()[0]).toContain('--draft');
    expect(glabArgs()[0]).not.toContain('--ready');
    const missing = await tool.handler({ op: 'mr_update', project: 'g/s/p', title: 'x' });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain('iid is required for mr_update');
    expect(glabArgs()).toHaveLength(1);
  });

  const discussionRoutes = (ids: string[]): Route[] => [
    ...baseRoutes(),
    { re: `^projects/${PROJECT}/merge_requests/5/discussions\\?`, out: json(ids.map((id) => ({ id }))) },
    { re: `^projects/${PROJECT}/merge_requests/5/discussions/abcdef0123456789$`, method: 'PUT', out: json({ id: 'abcdef0123456789' }) },
  ];
  const putCalls = (): GlabCall[] => glabCalls().filter((call) => call.args.includes('PUT'));

  it('resolves a discussion found by the prefix of its id, with resolved true in the JSON body', async () => {
    setRoutes(discussionRoutes(['abcdef0123456789', 'ffff000011112222']));
    const result = await tool.handler({ op: 'mr_discussion_resolve', project: 'g/s/p', iid: 5, discussion_id: 'abcdef01' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('discussion abcdef01 resolved');
    const [put] = putCalls();
    expect(put.args[1]).toBe(`projects/${PROJECT}/merge_requests/5/discussions/abcdef0123456789`);
    expect(JSON.parse(put.stdin)).toEqual({ resolved: true });
  });

  it('reopens a discussion when resolved is false', async () => {
    setRoutes(discussionRoutes(['abcdef0123456789']));
    const result = await tool.handler({ op: 'mr_discussion_resolve', project: 'g/s/p', iid: 5, discussion_id: 'abcdef01', resolved: false });
    expect(textOf(result)).toContain('discussion abcdef01 reopened');
    expect(JSON.parse(putCalls()[0].stdin)).toEqual({ resolved: false });
  });

  it('refuses a discussion prefix that matches two discussions, and changes nothing', async () => {
    setRoutes(discussionRoutes(['abcdef0123456789', 'abcdef01ffffffff']));
    const resolve = await tool.handler({ op: 'mr_discussion_resolve', project: 'g/s/p', iid: 5, discussion_id: 'abcdef01' });
    expect(resolve.isError).toBe(true);
    expect(textOf(resolve)).toContain('more than one discussion starts with abcdef01');
    const reply = await tool.handler({ op: 'mr_note', project: 'g/s/p', iid: 5, discussion_id: 'abcdef01', body: 'done' });
    expect(reply.isError).toBe(true);
    expect(textOf(reply)).toContain('more than one discussion starts with abcdef01');
    expect(glabCalls().filter((call) => call.args.includes('PUT') || call.args.includes('POST'))).toEqual([]);
  });

  it('refuses a discussion prefix that is too short before glab runs, and one that matches nothing', async () => {
    setRoutes(discussionRoutes(['abcdef0123456789']));
    const short = await tool.handler({ op: 'mr_discussion_resolve', project: 'g/s/p', iid: 5, discussion_id: 'abcdef0' });
    expect(short.isError).toBe(true);
    expect(textOf(short)).toContain('at least 8 characters');
    expect(glabArgs()).toEqual([]);
    const none = await tool.handler({ op: 'mr_discussion_resolve', project: 'g/s/p', iid: 5, discussion_id: '99999999' });
    expect(none.isError).toBe(true);
    expect(textOf(none)).toContain('no discussion of merge request 5 starts with 99999999');
    expect(putCalls()).toEqual([]);
  });

  it('finds a discussion on the second page of a merge request with more than 100 discussions', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => ({ id: `00000000${String(i).padStart(8, '0')}` }));
    setRoutes([
      ...baseRoutes(),
      { re: `^projects/${PROJECT}/merge_requests/5/discussions\\?per_page=100(&page=1)?$`, out: json(firstPage) },
      { re: `^projects/${PROJECT}/merge_requests/5/discussions\\?per_page=100&page=2$`, out: json([{ id: 'abcdef0123456789' }]) },
      { re: `^projects/${PROJECT}/merge_requests/5/discussions/abcdef0123456789$`, method: 'PUT', out: json({ id: 'abcdef0123456789' }) },
    ]);
    const result = await tool.handler({ op: 'mr_discussion_resolve', project: 'g/s/p', iid: 5, discussion_id: 'abcdef01' });
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toContain('discussion abcdef01 resolved');
  });

  it('retries a job with a POST to its retry endpoint and names the new state', async () => {
    setRoutes([{ re: `^projects/${PROJECT}/jobs/9/retry$`, method: 'POST', out: json({ name: 'build', status: 'pending' }) }]);
    const result = await tool.handler({ op: 'job_retry', project: 'g/s/p', job_id: 9 });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('job 9 build is pending');
    const [call] = glabCalls();
    expect(call.args).toEqual(expect.arrayContaining(['--method', 'POST']));
    expect(call.args[1]).toBe(`projects/${PROJECT}/jobs/9/retry`);
  });

  it('refuses job_retry without job_id before glab runs', async () => {
    const result = await tool.handler({ op: 'job_retry', project: 'g/s/p' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('job_id is required for job_retry');
    expect(glabArgs()).toEqual([]);
  });

  it('lints a CI configuration with the text as JSON on stdin, and reports its errors and warnings', async () => {
    setRoutes([
      {
        re: `^projects/${PROJECT}/ci/lint$`,
        method: 'POST',
        out: json({ valid: false, errors: ['jobs:build config contains unknown keys'], warnings: ['old syntax'] }),
      },
    ]);
    const result = await tool.handler({ op: 'ci_lint', project: 'g/s/p', body: 'build:\n  scrip: x' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('valid: false');
    expect(textOf(result)).toContain('jobs:build config contains unknown keys');
    expect(textOf(result)).toContain('warning: old syntax');
    const [call] = glabCalls();
    expect(call.args.join(' ')).not.toContain('scrip');
    expect(JSON.parse(call.stdin)).toEqual({ content: 'build:\n  scrip: x' });
  });

  it('reports a valid CI configuration, and refuses ci_lint without a body before glab runs', async () => {
    setRoutes([{ re: `^projects/${PROJECT}/ci/lint$`, method: 'POST', out: json({ valid: true }) }]);
    const valid = await tool.handler({ op: 'ci_lint', project: 'g/s/p', body: 'build:\n  script: x' });
    expect(textOf(valid)).toContain('valid: true');
    const before = glabArgs().length;
    const missing = await tool.handler({ op: 'ci_lint', project: 'g/s/p' });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain('body is required for ci_lint');
    expect(glabArgs()).toHaveLength(before);
  });

  it('refuses to check out a merge request when origin is not its project, before any fetch', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:other/repo.git';
    const result = await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBe(true);
    expect(gitCalls().some((args) => args.includes('fetch'))).toBe(false);
  });

  it('runs git without a credential prompt, so a fetch cannot wait on the terminal', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(readFileSync(`${gitLog}.env`, 'utf8').split('\n')).toContain('0');
  });

  it('returns an error instead of crashing when glab exits before it reads the body', async () => {
    const early = join(root, 'early-glab');
    writeFileSync(early, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await expect(runProcess(early, ['api', 'x'], 'b'.repeat(1024 * 1024))).rejects.toThrow();
  });

  it('is a destructive tool and has no read-only hint', () => {
    expect(tool.annotations?.destructiveHint).toBe(true);
    expect(tool.annotations?.readOnlyHint).toBeFalsy();
  });
});

describe.skipIf(IS_WINDOWS)('gitlab_write, notes and merge request worktrees', () => {
  beforeEach(async () => {
    tool = await loadWriteTool();
  });

  it('refuses an internal reply to a discussion before anything is sent', async () => {
    setRoutes([
      ...baseRoutes(),
      { re: `^projects/${PROJECT}/merge_requests/5/discussions\\?`, out: json([{ id: 'abcdef0123456789' }]) },
    ]);
    const result = await tool.handler({
      op: 'mr_note',
      project: 'g/s/p',
      iid: 5,
      discussion_id: 'abcdef01',
      body: 'internal-reply-text',
      internal: true,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('internal cannot be set on a reply to a discussion');
    expect(glabArgs()).toEqual([]);
  });

  it('fetches the head of the merge request and adds the worktree with full arguments, detached when a local branch has the source name', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    process.env.FAKE_GIT_LOCAL_BRANCH = 'yes';
    process.env.FAKE_GIT_MR_HEAD = 'c'.repeat(40);
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBeFalsy();
    const path = join(work, '.omc', 'state', 'gitlab-worktrees', 'gitlab.com', 'g', 's', 'p', '5');
    expect(gitCalls()).toContainEqual(expect.arrayContaining(['fetch', 'origin', '+merge-requests/5/head:refs/omc/mr/5']));
    expect(gitCalls()).toContainEqual(expect.arrayContaining(['--verify', `refs/heads/${SOURCE_BRANCH}`]));
    const add = gitCalls().find((args) => args.includes('worktree'));
    expect(add?.slice(2)).toEqual(['worktree', 'add', '--detach', path, 'c'.repeat(40)]);
    expect(add).not.toContain('-b');
    expect(textOf(result)).toContain('detached');
  });

  it('checks out the branch of a fork detached, and pushes it only to the fork', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    setRoutes([
      { re: `^projects/${PROJECT}/merge_requests/5$`, out: json({ ...MR, source_project_id: 3 }) },
      { re: '^projects/3$', out: json({ id: 3, path_with_namespace: 'u/fork' }) },
    ]);
    const checkout = await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(checkout.isError).toBeFalsy();
    const add = gitCalls().find((args) => args.includes('worktree'));
    expect(add).toContain('--detach');
    expect(add).not.toContain('-b');
    const toTarget = await tool.handler({ op: 'mr_push', project: 'g/s/p', iid: 5 });
    expect(toTarget.isError).toBe(true);
    expect(gitCalls().some((args) => args.includes('push'))).toBe(false);
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:u/fork.git';
    const toFork = await tool.handler({ op: 'mr_push', project: 'g/s/p', iid: 5 });
    expect(toFork.isError).toBeFalsy();
    expect(gitCalls().find((args) => args.includes('push'))).toContain(`HEAD:${SOURCE_BRANCH}`);
  });

  it('moves an existing worktree to the merge request head by fast forward only', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    setRoutes(baseRoutes());
    await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    process.env.FAKE_GIT_WT_HEAD = 'b'.repeat(40);
    process.env.FAKE_GIT_MR_HEAD = 'c'.repeat(40);
    process.env.FAKE_GIT_ANCESTOR = 'yes';
    const moved = await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(moved.isError).toBeFalsy();
    expect(textOf(moved)).toContain('moved to the merge request head');
    expect(gitCalls().find((args) => args.includes('merge'))).toContain('--no-overwrite-ignore');
    expect(gitCalls().find((args) => args.includes('merge'))).toContain('c'.repeat(40));
    expect(gitCalls().filter((args) => args.includes('merge') && args.includes('--ff-only'))).toHaveLength(1);
    process.env.FAKE_GIT_ANCESTOR = 'no';
    const diverged = await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(diverged.isError).toBeFalsy();
    expect(textOf(diverged)).toContain('diverged');
    expect(gitCalls().filter((args) => args.includes('merge') && args.includes('--ff-only'))).toHaveLength(1);
  });

  it('fetches the head of the merge request into its own ref and checks out that commit, never FETCH_HEAD', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    process.env.FAKE_GIT_MR_HEAD = 'c'.repeat(40);
    setRoutes(baseRoutes());
    const checkout = await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(checkout.isError).toBeFalsy();
    expect(gitCalls()).toContainEqual(expect.arrayContaining(['fetch', 'origin', '+merge-requests/5/head:refs/omc/mr/5']));
    const add = gitCalls().find((args) => args.includes('worktree'));
    expect(add).toContain('c'.repeat(40));
    expect(add?.some((arg) => arg.includes('FETCH_HEAD'))).toBe(false);
  });

  it('keeps the ssh command of the user and adds batch mode to it', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    process.env.GIT_SSH_COMMAND = 'ssh -i /keys/work';
    setRoutes(baseRoutes());
    await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(readFileSync(`${gitLog}.ssh`, 'utf8')).toContain('ssh -i /keys/work -o BatchMode=yes');
  });

  it('takes core.sshCommand, with batch mode, when GIT_SSH_COMMAND is not set', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    delete process.env.GIT_SSH_COMMAND;
    process.env.FAKE_GIT_CORE_SSH = 'ssh -i /keys/core';
    setRoutes(baseRoutes());
    await tool.handler({ op: 'mr_checkout', project: 'g/s/p', iid: 5 });
    expect(readFileSync(`${gitLog}.ssh`, 'utf8')).toContain('ssh -i /keys/core -o BatchMode=yes');
  });
});

describe('gitlab_view, hosts, pages and diff limits', () => {
  beforeEach(async () => {
    tool = await loadTool();
  });

  it('gives glab the host of the origin remote when the project is taken from it', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.internal.example:g/s/p.git';
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(glabArgs()[0]).toEqual(expect.arrayContaining(['--hostname', 'gitlab.internal.example']));
  });

  it('takes the environment host for a project named in the request, not the host of the origin remote', async () => {
    process.env.GITLAB_HOST = 'gitlab.corp.example';
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(glabArgs()[0]).toEqual(expect.arrayContaining(['--hostname', 'gitlab.corp.example']));
  });

  it('reads the second page of the discussions of a merge request', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      id: `first${String(i).padStart(11, '0')}`,
      notes: [{ id: i, body: `older ${i}`, author: { username: 'ann' } }],
    }));
    setRoutes([
      { re: `^projects/${PROJECT}/merge_requests/5/discussions\\?per_page=100&page=1$`, out: json(firstPage) },
      {
        re: `^projects/${PROJECT}/merge_requests/5/discussions\\?per_page=100&page=2$`,
        out: json([{ id: 'newest0000000000', notes: [{ id: 999, body: 'newest reviewer note', author: { username: 'bob' } }] }]),
      },
    ]);
    const result = await tool.handler({ op: 'mr_discussions', project: 'g/s/p', iid: 5 });
    expect(textOf(result)).toContain('newest reviewer note');
  });

  it('names the files of a merge request diff that GitLab leaves out, and says when its limits were reached', async () => {
    setRoutes([
      ...baseRoutes(),
      {
        re: `^projects/${PROJECT}/merge_requests/5/changes$`,
        out: json({
          overflow: true,
          changes: [
            { old_path: 'big.lock', new_path: 'big.lock', diff: '', too_large: true },
            { old_path: 'a.ts', new_path: 'a.ts', diff: '@@ -1 +1 @@\n+x\n' },
          ],
        }),
      },
    ]);
    const result = await tool.handler({ op: 'mr_diff', project: 'g/s/p', iid: 5 });
    expect(textOf(result)).toContain('big.lock');
    expect(textOf(result)).toContain('not shown');
    expect(textOf(result)).toContain('diff incomplete');
  });
});

describe('gitlab_view, the host of a request', () => {
  beforeEach(async () => {
    tool = await loadTool();
  });

  // The value after --hostname in the first glab call.
  const hostnameOfFirstCall = (): string | undefined => {
    const args = glabArgs()[0] ?? [];
    const at = args.indexOf('--hostname');
    return at >= 0 ? args[at + 1] : undefined;
  };
  const writeGlabConfig = (config: string): void => {
    mkdirSync(join(root, 'glab'), { recursive: true });
    writeFileSync(join(root, 'glab', 'config.yml'), config);
    process.env.GLAB_CONFIG_DIR = join(root, 'glab');
  };
  const noGlabConfig = (): void => {
    process.env.GLAB_CONFIG_DIR = join(root, 'no-glab');
  };

  it('takes the host the request names over the environment and the origin, without a token check', async () => {
    delete process.env.GITLAB_TOKEN;
    process.env.GITLAB_HOST = 'gitlab.corp.example';
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.com:g/s/p.git';
    noGlabConfig();
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5, host: 'git.other.example' });
    expect(result.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('git.other.example');
  });

  it('takes the origin host when glab knows it, though its name has no gitlab in it', async () => {
    writeGlabConfig('hosts:\n    git.corp.example:\n        token: x\n');
    process.env.FAKE_GIT_REMOTE = 'git@git.corp.example:g/s/p.git';
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('git.corp.example');
  });

  it('takes the origin host for a project taken from the origin, though the environment names another host', async () => {
    process.env.GITLAB_HOST = 'gitlab.corp.example';
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.internal.example:g/s/p.git';
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('gitlab.internal.example');
  });

  it('takes the environment host for a project named in the request, though the origin is on another host', async () => {
    process.env.GITLAB_HOST = 'gitlab.corp.example';
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.internal.example:g/s/p.git';
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('gitlab.corp.example');
  });

  it('takes the environment host for a search over all projects, which takes no project from the origin', async () => {
    process.env.GITLAB_HOST = 'gitlab.corp.example';
    process.env.FAKE_GIT_REMOTE = 'git@gitlab.internal.example:g/s/p.git';
    setRoutes([{ re: '^projects\\?search=', out: json([]) }]);
    await tool.handler({ op: 'search_projects', query: 'p' });
    expect(hostnameOfFirstCall()).toBe('gitlab.corp.example');
  });

  it('takes the default host of the glab config when no host is named and the origin is not a known one', async () => {
    writeGlabConfig('host: git.corp.example\nhosts:\n    git.corp.example:\n        token: x\n');
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('git.corp.example');
  });

  it('refuses a request with no host when the glab config names another host and no default', async () => {
    writeGlabConfig('hosts:\n    git.corp.example:\n        token: x\n');
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('pass host');
    expect(glabArgs()).toEqual([]);
  });

  it('takes gitlab.com only when nothing names another server', async () => {
    noGlabConfig();
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('gitlab.com');
  });

  it('refuses an origin on a host that glab does not know, and does not send the request to gitlab.com', async () => {
    noGlabConfig();
    process.env.FAKE_GIT_REMOTE = 'git@git.firma.example:g/s/p.git';
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
  });

  it('never sends the token to an origin on another forge, though the request names its host', async () => {
    process.env.GITLAB_TOKEN = 'token-one';
    process.env.FAKE_GIT_REMOTE = 'git@github.com:g/s/p.git';
    noGlabConfig();
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5, host: 'github.com' });
    expect(result.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
  });

  it('never sends the token to an unknown server of the origin, though the request names its host', async () => {
    process.env.GITLAB_TOKEN = 'token-one';
    process.env.FAKE_GIT_REMOTE = 'git@git.firma.example:g/s/p.git';
    noGlabConfig();
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5, host: 'git.firma.example' });
    expect(result.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
  });

  it('keeps gitlab.com for a request with no host when the origin is on another forge', async () => {
    process.env.GITLAB_TOKEN = 'token-one';
    process.env.FAKE_GIT_REMOTE = 'git@github.com:g/s/p.git';
    noGlabConfig();
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('gitlab.com');
  });

  it('names GITLAB_HOST when a request with no host is refused, and names no other host', async () => {
    process.env.GITLAB_TOKEN = 'token-one';
    process.env.FAKE_GIT_REMOTE = 'git@git.firma.example:g/s/p.git';
    noGlabConfig();
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('GITLAB_HOST');
    expect(textOf(result)).not.toContain('git.firma.example');
    expect(glabArgs()).toEqual([]);
  });

  // The login of the origin URL is built from parts, so no test secret is written out in full.
  it.each([
    ['a user name and a password', ['oauth2', ['pass', 'word'].join('')].join(':')],
    ['a user name only', 'jan'],
  ])('takes the host of an origin with %s for the token, and names no login in an error', async (_label, login) => {
    process.env.FAKE_GIT_REMOTE = `https://${login}@gitlab.corp.example/g/s/p.git`;
    noGlabConfig();
    setRoutes(baseRoutes());
    const result = await tool.handler({ op: 'mr', iid: 5 });
    expect(result.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('gitlab.corp.example');
    const sent = glabArgs().length;
    const refused = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5, host: 'gitlab.com' });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).not.toContain(login);
    expect(glabArgs()).toHaveLength(sent);
  });

  // An ssh origin without a user is a GitLab origin too: the host is read past the optional user and port.
  it.each(['ssh://git@gitlab.corp.example:2222/g/s/p.git', 'ssh://gitlab.corp.example/g/s/p.git'])(
    'takes the host of the ssh origin %s, not its port or user',
    async (url) => {
      process.env.FAKE_GIT_REMOTE = url;
      noGlabConfig();
      setRoutes(baseRoutes());
      const result = await tool.handler({ op: 'mr', iid: 5 });
      expect(result.isError).toBeFalsy();
      expect(hostnameOfFirstCall()).toBe('gitlab.corp.example');
    },
  );

  it('sends no request to github.com when the path of its origin names gitlab.com', async () => {
    process.env.FAKE_GIT_REMOTE = 'git@github.com:acme/gitlab.com-mirror.git';
    noGlabConfig();
    setRoutes(baseRoutes());
    const refused = await tool.handler({ op: 'mr', iid: 5 });
    expect(refused.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
    const withProject = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5 });
    expect(withProject.isError).toBeFalsy();
    expect(hostnameOfFirstCall()).toBe('gitlab.com');
  });

  it('refuses gitlab.com for the token when the environment names another host', async () => {
    process.env.GITLAB_HOST = 'gitlab.corp.example';
    noGlabConfig();
    const result = await tool.handler({ op: 'mr', project: 'g/s/p', iid: 5, host: 'gitlab.com' });
    expect(result.isError).toBe(true);
    expect(glabArgs()).toEqual([]);
  });

  it('reads the default host of a config.yml, and none from a nested host key', () => {
    expect(configDefaultHost('host: git.corp.example\nhosts:\n    gitlab.com:\n        token: y\n')).toBe('git.corp.example');
    expect(configDefaultHost('hosts:\n    git.corp.example:\n        host: nested\n')).toBeUndefined();
    expect(configDefaultHost('host:\nhosts:\n    git.corp.example:\n        token: x\n')).toBeUndefined();
  });
});

describe('glab config hosts', () => {
  it('reads the hosts of a config.yml written with four-space indentation', () => {
    const config = 'git_protocol: https\nhosts:\n    gitlab.corp.example:\n        token: x\n    gitlab.com:\n        token: y\n';
    expect(configHosts(config)).toEqual(['gitlab.corp.example', 'gitlab.com']);
  });
});

describe('gitlab tools registration', () => {
  it('registers nothing without OMC_ENABLE_TOOLS=gitlab', () => {
    const names = buildOptInTools({}).map((t) => t.name);
    expect(names.filter((name) => name.startsWith('gitlab_'))).toEqual([]);
  });

  it('marks gitlab_view read-only and open-world', () => {
    const view = buildOptInTools({ OMC_ENABLE_TOOLS: 'gitlab' }).find((t) => t.name === 'gitlab_view');
    expect(view?.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
  });
});
