import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDockerOciProvider } from '../docker-oci.js';
import { readRegistry } from '../registry.js';
import { SandboxError } from '../spi.js';
import { FAKE_IMAGE, installFakeDocker, type FakeDocker } from './fake-docker.js';

const IMAGE = FAKE_IMAGE;
const SNAPSHOT_SHORT = IMAGE.slice(0, 12);

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof SandboxError ? error.code : 'not-a-sandbox-error';
  }
  return undefined;
}

describe('docker_oci sandbox provider', () => {
  let root: string;
  let registryPath: string;
  let docker: FakeDocker;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-sandbox-docker-'));
    registryPath = join(root, 'state', 'sandbox', 'registry.json');
    docker = installFakeDocker(root);
  });

  afterEach(() => {
    docker.restore();
    rmSync(root, { recursive: true, force: true });
  });

  it('pauses and resumes a container, and rejects resume of a running one (I3)', () => {
    const provider = createDockerOciProvider(registryPath);
    const sandbox = provider.attach('ctr');

    const paused = provider.pause(sandbox);
    expect(paused.state).toBe('paused');
    expect(docker.calls()).toContain('pause ctr');

    expect(provider.resume(paused).state).toBe('running');
    expect(docker.calls()).toContain('unpause ctr');

    const before = docker.calls().length;
    expect(codeOf(() => provider.resume({ ...sandbox, state: 'running' }))).toBe('resume_not_paused');
    expect(docker.calls().length).toBe(before);
  });

  it('refuses a process snapshot of a running container (I1), and a tier above what docker reaches', () => {
    const provider = createDockerOciProvider(registryPath);
    const sandbox = provider.attach('ctr');

    expect(codeOf(() => provider.snapshot(sandbox, { target_tier: 'process_tree_quiesced' })))
      .toBe('snapshot_requires_pause');

    provider.pause(sandbox);
    expect(codeOf(() => provider.snapshot(sandbox, { target_tier: 'process_tree_quiesced' })))
      .toBe('fidelity_unavailable');
    expect(docker.calls().some((call) => call.startsWith('commit'))).toBe(false);
  });

  it('commits the container with its credential variables blanked, and reports the names only', () => {
    const provider = createDockerOciProvider(registryPath);
    const sandbox = provider.attach('ctr');

    const descriptor = provider.snapshot(sandbox, { target_tier: 'filesystem_and_env' });

    expect(docker.calls()).toContain('commit --change ENV API_TOKEN= ctr');
    expect(descriptor).toMatchObject({
      snapshot_id: SNAPSHOT_SHORT,
      fidelity_tier: 'filesystem_and_env',
      rootfs_digest: IMAGE,
      scrubbed_keys: ['API_TOKEN'],
      byte_size: 2048,
    });
    expect(JSON.stringify(descriptor)).not.toContain('do-not-copy');
  });

  it('forks into a container with no network, and the branch holds the snapshot', () => {
    const provider = createDockerOciProvider(registryPath);
    const sandbox = provider.attach('ctr');
    const snapshot = provider.snapshot(sandbox, { target_tier: 'filesystem_and_env' });

    const branch = provider.fork(snapshot.snapshot_id);

    expect(branch.location).toMatch(/^omc-sbx-[0-9a-f]{12}$/);
    const run = docker.calls().find((call) => call.startsWith('run -d'));
    expect(run).toContain('--network none');
    expect(run).toContain(`--name ${branch.location}`);
    expect(run?.endsWith(IMAGE)).toBe(true);
    expect(branch.egress_policy_id).toBe('network_none');
    expect(branch.achieved_fidelity).toBe('filesystem_and_env');
    expect(readRegistry(registryPath).snapshots[IMAGE].holders)
      .toEqual(['parent', `branch:${branch.branch_isolation_id}`]);
  });

  it('destroy releases only its own holder; the image goes with the last holder', () => {
    const provider = createDockerOciProvider(registryPath);
    const sandbox = provider.attach('ctr');
    const snapshot = provider.snapshot(sandbox, { target_tier: 'filesystem_and_env' });
    const first = provider.fork(snapshot.snapshot_id);
    const second = provider.fork(snapshot.snapshot_id);

    provider.destroy(first.branch_isolation_id);
    expect(docker.calls()).toContain(`rm -f ${first.location}`);
    expect(docker.calls().some((call) => call.startsWith('rmi'))).toBe(false);
    expect(readRegistry(registryPath).snapshots[IMAGE].holders)
      .toEqual(['parent', `branch:${second.branch_isolation_id}`]);

    const before = docker.calls().length;
    provider.destroy(first.branch_isolation_id);
    expect(docker.calls().length).toBe(before);

    provider.destroy(second.branch_isolation_id);
    expect(docker.calls().some((call) => call.startsWith('rmi'))).toBe(false);

    provider.release(snapshot.snapshot_id);
    expect(docker.calls()).toContain(`rmi ${IMAGE}`);
    expect(readRegistry(registryPath).snapshots[IMAGE]).toBeUndefined();
  });

  it('rejects a fork of an unknown snapshot with snapshot_not_found', () => {
    const provider = createDockerOciProvider(registryPath);
    expect(codeOf(() => provider.fork('ffffffffffff'))).toBe('snapshot_not_found');
  });

  it('reports docker_failed when no docker CLI is on PATH', () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    process.env.PATH = empty;
    const provider = createDockerOciProvider(registryPath);
    expect(codeOf(() => provider.attach('ctr'))).toBe('docker_failed');
  });
});
