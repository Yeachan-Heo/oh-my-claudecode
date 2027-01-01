/**
 * Tests of the leader's preparation of a remote worker. A fake ssh script first on PATH plays the host: it answers worker_probe,
 * stores the bundle of worker_put, answers worker_prepare, and logs every request. The leader repository is a real git repository
 * with commits made here. The fake lives in the repository cache, which the host trusts, and TMPDIR points at a directory of the
 * test, so a test can see whether the preparation left a temporary file behind.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import type { SshHost } from '../../lib/ssh-hosts.js';
import type { RemoteLaunchSpec } from '../remote-protocol.js';
import {
  prepareRemoteWorker,
  probeRemoteWorkers,
  type RemoteWorkerPrepareSpec,
  type RemoteWorkerProbe,
  type RemoteWorkerTarget,
} from '../remote-prepare.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const SKIP_ON_WINDOWS = process.platform === 'win32';
const TEAM = 'demo-team';
const WORKER_ID = 'demo-team-worker-1-0123456789abcdef';
const HOST: SshHost = { scope: 'user', name: 'build', host: 'build.example.invalid' };
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
const ENV_KEYS = ['PATH', 'TMPDIR', 'FAKE_SSH_MODE', 'FAKE_SSH_BASE', 'FAKE_SSH_LOG', 'FAKE_SSH_STORE'] as const;

/**
 * The fake ssh. It reads one request line from stdin, logs it to FAKE_SSH_LOG, and answers by FAKE_SSH_MODE. A worker_put takes
 * `size` bytes first and stores them at FAKE_SSH_STORE when their sha256 is the requested one.
 */
const FAKE_SSH = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  "const crypto = require('crypto');",
  '',
  'const mode = process.env.FAKE_SSH_MODE;',
  'let pending = Buffer.alloc(0);',
  'let request = null;',
  'let handled = false;',
  'let received = 0;',
  'const parts = [];',
  '',
  'function reply(event) {',
  "  process.stdout.write(JSON.stringify(event) + '\\n');",
  '}',
  '',
  'function logCall() {',
  "  fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ op: request.op, request }) + '\\n');",
  '}',
  '',
  'function answer(body) {',
  "  if (request.op === 'worker_probe') {",
  "    if (mode === 'refuse-probe') return reply({ event: 'error', code: 'agent_unavailable', message: 'codex: not installed on this host' });",
  '    const base = process.env.FAKE_SSH_BASE;',
  "    const outdated = mode === 'outdated';",
    "    return reply({ event: 'worker_probe', protocol: outdated ? 1 : 2, omc_version: outdated ? '4.9.1' : 'test', host_id: 'host-test', base: base ? base : null, warnings: [{ level: 'warning', code: 'test_warning', message: 'the test warning', fix: 'none' }] });",
  '  }',
  "  if (request.op === 'worker_put') {",
  "    if (mode === 'refuse-put') return reply({ event: 'error', code: 'bundle_too_large', message: 'the bundle is larger than the host allows' });",
  "    const digest = crypto.createHash('sha256').update(body).digest('hex');",
  "    if (digest !== request.sha256) return reply({ event: 'error', code: 'hash_mismatch', message: 'the bytes do not match their sha256' });",
  '    fs.writeFileSync(process.env.FAKE_SSH_STORE, body);',
  "    return reply({ event: 'stored', sha256: digest });",
  '  }',
  "  if (request.op === 'worker_prepare') {",
  "    if (mode === 'refuse-prepare') return reply({ event: 'error', code: 'worker_conflict', message: 'the worker has another spec' });",
  "    return reply({ event: 'prepared', worker_id: request.worker_id });",
  '  }',
  "  return reply({ event: 'error', code: 'unsupported_op', message: 'the fake host does not know the operation' });",
  '}',
  '',
  'function take(chunk) {',
  '  if (handled) return;',
  '  parts.push(chunk);',
  '  received += chunk.length;',
  '  if (received < request.size) return;',
  '  handled = true;',
  '  answer(Buffer.concat(parts).subarray(0, request.size));',
  '}',
  '',
  "process.stdin.on('data', (chunk) => {",
  '  if (request !== null) {',
  "    if (request.op === 'worker_put') take(chunk);",
  '    return;',
  '  }',
  '  pending = Buffer.concat([pending, chunk]);',
  '  const end = pending.indexOf(10);',
  '  if (end === -1) return;',
  "  request = JSON.parse(pending.subarray(0, end).toString('utf8'));",
  '  const rest = pending.subarray(end + 1);',
  '  pending = Buffer.alloc(0);',
  '  logCall();',
  "  if (request.op === 'worker_put') {",
  '    take(rest);',
  '    return;',
  '  }',
  '  handled = true;',
  '  answer(Buffer.alloc(0));',
  '});',
  '',
].join('\n');

interface LoggedCall {
  op: string;
  request: Record<string, unknown>;
}

let root: string;
let repo: string;
let tmp: string;
let logPath: string;
let storePath: string;
const saved = new Map<string, string | undefined>();

/** The repository cache of the project. The fake ssh stays out of the system temp dirs, which the host does not trust. */
function repoCache(): string {
  const cache = join(REPO_ROOT, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  return cache;
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ...GIT_IDENTITY };
}

function git(args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: gitEnv(), encoding: 'utf8' });
}

/** Makes the leader repository with one empty commit per message, oldest first. Returns its commits, newest first. */
function makeRepo(messages: string[]): string[] {
  execFileSync('git', ['init', '-q', repo], { env: gitEnv() });
  for (const message of messages) git(['commit', '-q', '--allow-empty', '-m', message]);
  return git(['rev-list', 'HEAD']).split('\n').filter((line) => line !== '');
}

/** Points the fake host at a mode and at the base it reports. An empty base is no base. */
function fakeHost(mode: string, base: string | null): void {
  process.env.FAKE_SSH_MODE = mode;
  process.env.FAKE_SSH_BASE = base ?? '';
}

function calls(): LoggedCall[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as LoggedCall);
}

function ops(): string[] {
  return calls().map((call) => call.op);
}

function target(): RemoteWorkerTarget {
  return { worker: 'worker-1', host: HOST, workspace: '/srv/app', agent: 'codex', model: null, effort: null, role: null };
}

function prepareSpec(): RemoteWorkerPrepareSpec {
  return {
    repo: '/srv/app',
    team: TEAM,
    worker: 'worker-1',
    worker_id: WORKER_ID,
    agent: 'codex',
    model: null,
    effort: null,
    role: null,
  };
}

async function probeOne(): Promise<RemoteWorkerProbe> {
  const probe = (await probeRemoteWorkers(repo, [target()])).get('worker-1');
  if (probe === undefined) throw new Error('the probe has no worker-1');
  return probe;
}

describe.skipIf(SKIP_ON_WINDOWS)('remote worker preparation', () => {
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(repoCache(), 'omc-remote-prepare-')));
    const binDir = join(root, 'bin');
    mkdirSync(binDir);
    const fake = join(binDir, 'ssh');
    writeFileSync(fake, FAKE_SSH);
    chmodSync(fake, 0o755);
    tmp = join(root, 'tmp');
    mkdirSync(tmp);
    repo = join(root, 'leader');
    logPath = join(root, 'ssh.log');
    storePath = join(root, 'stored.bundle');
    for (const key of ENV_KEYS) saved.set(key, process.env[key]);
    process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
    process.env.TMPDIR = tmp;
    process.env.FAKE_SSH_LOG = logPath;
    process.env.FAKE_SSH_STORE = storePath;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    rmSync(root, { recursive: true, force: true });
  });

  it('lists the newest commits of HEAD and prefixes the host warnings with the worker', async () => {
    const [head, older] = makeRepo(['older', 'head']);
    fakeHost('ok', head);

    const probes = await probeRemoteWorkers(repo, [target()]);

    expect(probes.get('worker-1')).toEqual({ host_id: 'host-test', base: head, warnings: ['worker-1 @build: the test warning'] });
    expect(calls()[0]?.request).toMatchObject({ op: 'worker_probe', workspace: '/srv/app', commits: [head, older] });
  });

  it('warns that the repository is unrelated, and sends neither a bundle nor a prepare', async () => {
    makeRepo(['only']);
    fakeHost('ok', null);
    const probe = await probeOne();

    expect(probe.base).toBeNull();
    expect(probe.warnings).toEqual([
      'worker-1 @build: the test warning',
      'worker-1 @build: repo_unrelated: fetch the project on build first',
    ]);
    await expect(prepareRemoteWorker(repo, HOST, prepareSpec(), probe)).rejects.toMatchObject({ code: 'repo_unrelated' });
    expect(ops()).toEqual(['worker_probe']);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('sends no bundle when the host already has HEAD', async () => {
    const [head] = makeRepo(['only']);
    fakeHost('ok', head);
    const probe = await probeOne();

    await expect(prepareRemoteWorker(repo, HOST, prepareSpec(), probe)).resolves.toBe(head);
    expect(ops()).toEqual(['worker_probe', 'worker_prepare']);
  });

  it('sends the commits after the host base as one bundle, then prepares the worker from HEAD', async () => {
    const [head, older] = makeRepo(['older', 'head']);
    fakeHost('ok', older);
    const probe = await probeOne();

    await expect(prepareRemoteWorker(repo, HOST, prepareSpec(), probe)).resolves.toBe(head);

    expect(ops()).toEqual(['worker_probe', 'worker_put', 'worker_prepare']);
    expect(calls()[1]?.request).toMatchObject({ op: 'worker_put', worker_id: WORKER_ID, kind: 'bundle' });
    expect(calls()[2]?.request).toMatchObject({ spec: { base_commit: head } });
    const heads = execFileSync('git', ['bundle', 'list-heads', storePath], { cwd: repo, env: gitEnv(), encoding: 'utf8' });
    expect(heads).toContain(head);
  });

  it('removes the temporary bundle after a successful upload', async () => {
    const [, older] = makeRepo(['older', 'head']);
    fakeHost('ok', older);
    const probe = await probeOne();

    await prepareRemoteWorker(repo, HOST, prepareSpec(), probe);

    expect(readdirSync(tmp)).toEqual([]);
  });

  it('prepares the same worker again with the same spec', async () => {
    const [head, older] = makeRepo(['older', 'head']);
    fakeHost('ok', older);
    const probe = await probeOne();
    await prepareRemoteWorker(repo, HOST, prepareSpec(), probe);

    await expect(prepareRemoteWorker(repo, HOST, prepareSpec(), probe)).resolves.toBe(head);

    expect(ops().filter((op) => op === 'worker_prepare')).toHaveLength(2);
  });

  it('never sends the resume session or the expected attempt in the spec', async () => {
    const [head] = makeRepo(['only']);
    fakeHost('ok', head);
    const probe = await probeOne();
    const spec: RemoteLaunchSpec = {
      ...prepareSpec(),
      host: HOST.name,
      host_id: probe.host_id,
      base_commit: head,
      resume_session_id: 'session-1',
      expect_attempt_id: 'attempt-1',
    };

    await prepareRemoteWorker(repo, HOST, spec, probe);

    const sent = calls().find((call) => call.op === 'worker_prepare')?.request.spec;
    expect(sent).toMatchObject({ repo: '/srv/app', team: TEAM, worker: 'worker-1', base_commit: head });
    expect(sent).not.toHaveProperty('resume_session_id');
    expect(sent).not.toHaveProperty('expect_attempt_id');
  });

  it('returns a refusal of the probe with the code of the host', async () => {
    makeRepo(['only']);
    fakeHost('refuse-probe', null);

    await expect(probeRemoteWorkers(repo, [target()])).rejects.toMatchObject({
      code: 'agent_unavailable',
      message: 'codex: not installed on this host',
    });
  });

  it('refuses a host that answers another worker protocol, before any bundle or prepare is sent', async () => {
    const [head] = makeRepo(['only']);
    fakeHost('outdated', head);

    await expect(probeRemoteWorkers(repo, [target()])).rejects.toMatchObject({
      code: 'host_outdated',
      message:
        'build runs OMC 4.9.1, which does not speak worker protocol 2. Update OMC on build with "npm i -g oh-my-claude-sisyphus@latest", then start the team again.',
    });
    expect(ops()).toEqual(['worker_probe']);
  });

  it('returns a refusal of the prepare with the code of the host', async () => {
    const [head] = makeRepo(['only']);
    fakeHost('refuse-prepare', head);
    const probe = await probeOne();

    await expect(prepareRemoteWorker(repo, HOST, prepareSpec(), probe)).rejects.toMatchObject({
      code: 'worker_conflict',
      message: 'the worker has another spec',
    });
  });

  it('returns a refusal of the upload with the code of the host, and removes the temporary bundle', async () => {
    const [, older] = makeRepo(['older', 'head']);
    fakeHost('refuse-put', older);
    const probe = await probeOne();

    await expect(prepareRemoteWorker(repo, HOST, prepareSpec(), probe)).rejects.toMatchObject({ code: 'bundle_too_large' });

    expect(ops()).toEqual(['worker_probe', 'worker_put']);
    expect(readdirSync(tmp)).toEqual([]);
  });
});
