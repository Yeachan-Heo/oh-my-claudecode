/**
 * The leader's preparation of remote workers before they start. Each host is probed for the worker's repository and for the newest
 * commits of the leader's HEAD that it already has. When the host lacks the commits after that base, they are sent as one bundle, and
 * the host then creates the worker's copy from HEAD. Nothing here starts an agent or writes the team state.
 */
import { execFile } from 'child_process';
import { mkdtemp, rm, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import type { SshHost } from '../lib/ssh-hosts.js';
import { exchange } from '../lib/remote-exchange.js';
import type { CliAgentType } from './model-contract.js';
import { sha256OfFile } from './remote-files.js';
import { REMOTE_BUNDLE_MAX_BYTES, type RemoteLaunchSpec } from './remote-protocol.js';
import { transfer } from './remote-transfer.js';
import type { PreflightFinding } from './start-preflight.js';

/** The most commits of HEAD the leader lists for a probe, newest first. */
const PROBE_COMMITS = 500;
const CALL_MS = 60_000;
const PREPARE_MS = 5 * 60_000;
const BUNDLE_MS = 10 * 60_000;
/** The hooks path of every git call here. No file is found there, so no hook of the repository runs. */
const NO_HOOKS_PATH = '/dev/null';
/** The worker protocol of the probe answer this leader reads. A host that answers another protocol runs another OMC. */
const PROBE_PROTOCOL = 2;

/** A remote worker of the team start: where it runs on the host, and the agent it runs. */
export interface RemoteWorkerTarget {
  /** The worker's name in the team. Warnings name it. */
  worker: string;
  host: SshHost;
  /** The repository of the worker on the host, as its remote record holds it. */
  workspace: string;
  agent: CliAgentType;
  model: string | null;
  effort: string | null;
  role: string | null;
}

/** What the host said about a worker before its copy exists there. */
export interface RemoteWorkerProbe {
  /** The identity of the host. The same host answers with the same id. */
  host_id: string;
  /** The first commit of the leader's list that the host's repository has, or null when it has none. */
  base: string | null;
  /** Warnings of the host and of the repository check, each prefixed with `<worker> @<host>: `. */
  warnings: string[];
}

/** The part of a remote.json that the host needs to create the worker's copy. Resume and attempt fields are never sent. */
export type RemoteWorkerPrepareSpec = Pick<
  RemoteLaunchSpec,
  'repo' | 'team' | 'worker' | 'worker_id' | 'agent' | 'model' | 'effort' | 'role' | 'initial_prompt'
>;

/** The reply of the host: one event line. */
interface HostReply {
  event: string;
  [field: string]: unknown;
}

function git(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', `core.hooksPath=${NO_HOOKS_PATH}`, ...args],
      { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => {
        if (error === null) resolve(stdout);
        else reject(new Error(stderr.trim() || error.message));
      },
    );
  });
}

/** The refusal of the host, with the code it gave. */
function refusal(reply: HostReply): RemoteError {
  return new RemoteError(
    typeof reply.code === 'string' ? reply.code : 'host_refused',
    typeof reply.message === 'string' ? reply.message : 'the host refused the request',
  );
}

/** The refusal of a host whose probe answer has another worker protocol. Nothing is sent to that host. */
function outdated(host: SshHost, omcVersion: unknown): RemoteError {
  const version = typeof omcVersion === 'string' ? omcVersion : 'unknown';
  return new RemoteError(
    'host_outdated',
    `${host.name} runs OMC ${version}, which does not speak worker protocol ${PROBE_PROTOCOL}. Update OMC on ${host.name} with "npm i -g oh-my-claude-sisyphus@latest", then start the team again.`,
  );
}

/** One short call to the host, which answers with one event. An `error` event, or no event at all, is a RemoteError. */
async function ask(host: SshHost, request: Record<string, unknown>, timeoutMs: number): Promise<HostReply> {
  const received: { reply?: HostReply } = {};
  const result = await exchange(host, request, timeoutMs, (event) => {
    received.reply = event;
    return true;
  });
  const { reply } = received;
  if (reply === undefined) {
    const detail = result.stderr.trim();
    throw new RemoteError('host_unreachable', detail === '' ? 'the host did not answer' : `the host did not answer: ${detail}`);
  }
  if (reply.event === 'error') throw refusal(reply);
  return reply;
}

function baseOf(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  throw new RemoteError('probe_failed', 'the host did not answer the probe');
}

/** Probes the host of each worker. Every worker gets its own probe, and the leader's commits are listed once. */
export async function probeRemoteWorkers(leaderCwd: string, workers: RemoteWorkerTarget[]): Promise<Map<string, RemoteWorkerProbe>> {
  const probes = new Map<string, RemoteWorkerProbe>();
  if (workers.length === 0) return probes;
  const commits = (await git(leaderCwd, ['rev-list', `--max-count=${PROBE_COMMITS}`, 'HEAD']))
    .split('\n')
    .filter((line) => line !== '');
  for (const target of workers) probes.set(target.worker, await probeWorker(target, commits));
  return probes;
}

async function probeWorker(target: RemoteWorkerTarget, commits: string[]): Promise<RemoteWorkerProbe> {
  const { host, worker } = target;
  const reply = await ask(
    host,
    {
      op: 'worker_probe',
      workspace: target.workspace,
      commits,
      check: { agent: target.agent, model: target.model, effort: target.effort, role: target.role },
    },
    CALL_MS,
  );
  const hostId = reply.host_id;
  const findings = reply.warnings;
  if (reply.event !== 'worker_probe') throw new RemoteError('probe_failed', 'the host did not answer the probe');
  if (reply.protocol !== PROBE_PROTOCOL) throw outdated(host, reply.omc_version);
  if (typeof hostId !== 'string' || !Array.isArray(findings)) {
    throw new RemoteError('probe_failed', 'the host did not answer the probe');
  }
  const base = baseOf(reply.base);
  const prefix = `${worker} @${host.name}: `;
  const warnings = (findings as PreflightFinding[]).map((finding) => `${prefix}${finding.message}`);
  if (base === null) warnings.push(`${prefix}repo_unrelated: fetch the project on ${host.name} first`);
  return { host_id: hostId, base, warnings };
}

/**
 * Creates the worker's copy on the host and resolves with the commit it starts from, which is HEAD of the leader. The commits after
 * the probe's base go to the host as a bundle first, unless the base is HEAD already. A host that has no base refuses, and nothing
 * is sent to it.
 */
export async function prepareRemoteWorker(
  leaderCwd: string,
  host: SshHost,
  spec: RemoteWorkerPrepareSpec,
  probe: RemoteWorkerProbe,
): Promise<string> {
  const base = probe.base;
  if (base === null) throw new RemoteError('repo_unrelated', `fetch the project on ${host.name} first`);
  const head = (await git(leaderCwd, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (head !== base) await sendBundle(leaderCwd, host, spec.worker_id, base);
  const reply = await ask(
    host,
    {
      op: 'worker_prepare',
      worker_id: spec.worker_id,
      spec: {
        repo: spec.repo,
        team: spec.team,
        worker: spec.worker,
        agent: spec.agent,
        model: spec.model,
        effort: spec.effort,
        role: spec.role,
        base_commit: head,
        initial_prompt: spec.initial_prompt,
      },
    },
    PREPARE_MS,
  );
  if (reply.event !== 'prepared') throw new RemoteError('prepare_failed', 'the host did not prepare the worker');
  return head;
}

/** Sends the commits after `base` up to HEAD as a bundle of the worker. The temporary directory of the bundle is removed in any case. */
async function sendBundle(leaderCwd: string, host: SshHost, workerId: string, base: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'omc-remote-prepare-'));
  try {
    const bundle = join(dir, 'prepare.bundle');
    await git(leaderCwd, ['bundle', 'create', bundle, `${base}..HEAD`]);
    const size = (await stat(bundle)).size;
    const reply = await transfer(
      host,
      { op: 'worker_put', worker_id: workerId, kind: 'bundle', size, sha256: sha256OfFile(bundle) },
      { source: bundle, maxBytes: REMOTE_BUNDLE_MAX_BYTES, timeoutMs: BUNDLE_MS },
    );
    if (reply.event === 'error') throw refusal(reply);
    if (reply.event !== 'stored') throw new RemoteError('bad_reply', 'the host did not store the bundle');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
