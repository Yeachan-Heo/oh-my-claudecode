/**
 * docker_oci provider: a sandbox is a running container. pause and resume are docker pause and docker unpause.
 * A snapshot is docker commit: it keeps the filesystem and the image config but no processes, so the tier reached is
 * filesystem_and_env. The credential variables of the container are blanked in the committed image. A branch is a new
 * container from that image with no network. destroy removes the container. The docker CLI must be on PATH.
 */

import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import {
  PARENT_HOLDER,
  branchHolder,
  dropHolder,
  findSnapshot,
  listProvider,
  readRegistry,
  writeRegistry,
  type SandboxRegistry,
} from './registry.js';
import {
  SandboxError,
  assertResumable,
  assertSnapshotRequest,
  isSecretName,
  type FidelityTier,
  type SandboxBranchHandle,
  type SandboxHandle,
  type SandboxListing,
  type SandboxProvider,
  type SandboxSnapshotDescriptor,
  type SandboxState,
  type SnapshotRequest,
} from './spi.js';

export interface DockerOciProvider extends SandboxProvider {
  /** Registers a container that is already running as a sandbox. */
  attach(containerName: string): SandboxHandle;
}

const PEAK_TIER: FidelityTier = 'filesystem_and_env';
const BRANCH_PREFIX = 'omc-sbx-';
const NO_NETWORK = 'network_none';
const DOCKER_TIMEOUT_MS = 120_000;
const DOCKER_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function docker(args: readonly string[]): string {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: DOCKER_TIMEOUT_MS,
      maxBuffer: DOCKER_MAX_BUFFER_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch (error) {
    const failure = error as { code?: string; stderr?: unknown; message: string };
    const detail = failure.code === 'ENOENT'
      ? 'the docker CLI is not installed or not on PATH'
      : String(failure.stderr ?? '').trim() || failure.message;
    throw new SandboxError('docker_failed', `docker ${args[0]} failed: ${detail}`);
  }
}

/** Names of the credential-like variables set in a container's configuration. */
function secretEnvNames(containerName: string): string[] {
  const env = (JSON.parse(docker(['inspect', '-f', '{{json .Config.Env}}', containerName])) as string[] | null) ?? [];
  const names = env.map((entry) => entry.split('=')[0]).filter(isSecretName);
  return [...new Set(names)].sort();
}

export function createDockerOciProvider(registryPath: string): DockerOciProvider {
  const load = (): SandboxRegistry => readRegistry(registryPath);
  const save = (registry: SandboxRegistry): void => writeRegistry(registryPath, registry);

  const handleOf = (sandboxId: string, state: SandboxState): SandboxHandle => ({
    sandbox_id: sandboxId,
    provider_id: 'docker_oci',
    state,
  });

  const sandboxOf = (registry: SandboxRegistry, sandboxId: string) => {
    const record = registry.sandboxes[sandboxId];
    if (!record) throw new SandboxError('unknown_sandbox', `unknown sandbox "${sandboxId}"; attach it first`);
    return record;
  };

  return {
    id: 'docker_oci',
    peakTier: PEAK_TIER,

    attach(containerName: string): SandboxHandle {
      const status = docker(['inspect', '-f', '{{.State.Status}}', containerName]);
      if (status !== 'running' && status !== 'paused') {
        throw new SandboxError('unknown_sandbox', `container "${containerName}" is ${status}, not running`);
      }
      const state: SandboxState = status === 'paused' ? 'paused' : 'running';
      const registry = load();
      registry.sandboxes[containerName] = { provider_id: 'docker_oci', state };
      save(registry);
      return handleOf(containerName, state);
    },

    pause(handle: SandboxHandle): SandboxHandle {
      const registry = load();
      const record = sandboxOf(registry, handle.sandbox_id);
      if (record.state === 'running') {
        docker(['pause', handle.sandbox_id]);
        record.state = 'paused';
        save(registry);
      }
      return handleOf(handle.sandbox_id, 'paused');
    },

    resume(handle: SandboxHandle): SandboxHandle {
      const registry = load();
      const record = sandboxOf(registry, handle.sandbox_id);
      assertResumable(handleOf(handle.sandbox_id, record.state));
      docker(['unpause', handle.sandbox_id]);
      record.state = 'running';
      save(registry);
      return handleOf(handle.sandbox_id, 'running');
    },

    snapshot(handle: SandboxHandle, request: SnapshotRequest): SandboxSnapshotDescriptor {
      const registry = load();
      const record = sandboxOf(registry, handle.sandbox_id);
      assertSnapshotRequest(handleOf(handle.sandbox_id, record.state), request.target_tier, PEAK_TIER);

      const scrubbed = secretEnvNames(handle.sandbox_id);
      const changes = scrubbed.flatMap((name) => ['--change', `ENV ${name}=`]);
      const imageId = docker(['commit', ...changes, handle.sandbox_id]).replace(/^sha256:/, '');
      if (!/^[0-9a-f]{64}$/.test(imageId)) {
        throw new SandboxError('docker_failed', 'docker commit did not return an image id');
      }
      const descriptor: SandboxSnapshotDescriptor = {
        snapshot_id: imageId.slice(0, 12),
        parent_sandbox_id: handle.sandbox_id,
        fidelity_tier: PEAK_TIER,
        rootfs_digest: imageId,
        scrubbed_keys: scrubbed,
        byte_size: Number(docker(['image', 'inspect', '-f', '{{.Size}}', imageId])),
      };
      registry.snapshots[imageId] = {
        provider_id: 'docker_oci',
        native_ref: imageId,
        descriptor,
        holders: [PARENT_HOLDER],
      };
      save(registry);
      return descriptor;
    },

    fork(snapshotId: string): SandboxBranchHandle {
      const registry = load();
      const found = findSnapshot(registry, snapshotId);
      if (!found) throw new SandboxError('snapshot_not_found', `unknown snapshot "${snapshotId}" (see: omc sandbox list)`);

      const branchIsolationId = randomBytes(6).toString('hex');
      const name = `${BRANCH_PREFIX}${branchIsolationId}`;
      docker(['run', '-d', '--network', 'none', '--name', name, found.ref]);

      const snapshot_id = found.record.descriptor.snapshot_id;
      registry.sandboxes[name] = { provider_id: 'docker_oci', state: 'running' };
      found.record.holders.push(branchHolder(branchIsolationId));
      registry.branches[branchIsolationId] = {
        provider_id: 'docker_oci',
        branch_isolation_id: branchIsolationId,
        snapshot_id,
        snapshot_ref: found.ref,
        location: name,
        egress_policy_id: NO_NETWORK,
        achieved_fidelity: PEAK_TIER,
      };
      save(registry);
      return {
        branch_isolation_id: branchIsolationId,
        snapshot_id,
        provider_id: 'docker_oci',
        location: name,
        egress_policy_id: NO_NETWORK,
        achieved_fidelity: PEAK_TIER,
        // A container takes its environment from the image, so no host variables are passed on.
        child_env: {},
      };
    },

    destroy(branchIsolationId: string): void {
      const registry = load();
      const branch = registry.branches[branchIsolationId];
      if (!branch) return;
      docker(['rm', '-f', branch.location]);
      delete registry.sandboxes[branch.location];
      delete registry.branches[branchIsolationId];
      const gone = dropHolder(registry, branch.snapshot_ref, branchHolder(branchIsolationId));
      save(registry);
      if (gone) docker(['rmi', gone.native_ref]);
    },

    release(snapshotId: string): void {
      const registry = load();
      const found = findSnapshot(registry, snapshotId);
      if (!found) return;
      const gone = dropHolder(registry, found.ref, PARENT_HOLDER);
      save(registry);
      if (gone) docker(['rmi', gone.native_ref]);
    },

    list(): SandboxListing {
      return listProvider(load(), 'docker_oci');
    },
  };
}
