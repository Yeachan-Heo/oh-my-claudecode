/**
 * Host-private record of the launches built for container workers. config.json sits in the team state root,
 * which every worker container can write, so a persisted descriptor is run again only when it is the one the
 * host recorded here, outside every mount.
 */
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { containerRuntimeOfBinary, resolveExecutionBackend } from './container-launch.js';
import { teamStateRoot } from './state-paths.js';
import type { WorkerLaunchDescriptor } from './types.js';

function containerLaunchRecordDir(cwd: string, teamName: string): string {
  return getGlobalOmcStatePath('team-container-launches', sha256Hex(teamStateRoot(cwd, teamName)));
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function launchDigest(descriptor: WorkerLaunchDescriptor): string {
  return sha256Hex(JSON.stringify([descriptor.binary, ...descriptor.args]));
}

export function recordContainerLaunch(
  cwd: string,
  teamName: string,
  workerName: string,
  descriptor: WorkerLaunchDescriptor,
): void {
  const dir = containerLaunchRecordDir(cwd, teamName);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, sha256Hex(workerName)), launchDigest(descriptor), { mode: 0o600 });
}

/**
 * Throws unless a persisted descriptor may be run again. A team with container launches, a container backend
 * in this process, or a descriptor that names a container runtime requires the recorded launch of this worker:
 * the file could otherwise name any host program, or `run` options that hand the host to the container.
 */
export function assertHostRecordedLaunch(
  descriptor: WorkerLaunchDescriptor,
  teamName: string,
  workerName: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const dir = containerLaunchRecordDir(cwd, teamName);
  const required = containerRuntimeOfBinary(descriptor.binary) !== undefined
    || resolveExecutionBackend(env) !== 'host'
    || existsSync(dir);
  if (!required) return;
  const record = join(dir, sha256Hex(workerName));
  if (!existsSync(record) || readFileSync(record, 'utf8') !== launchDigest(descriptor)) {
    throw new Error(`team_container_launch_unrecorded: ${teamName}/${workerName}`);
  }
}

/** Drops the launch records of a team that was shut down, so a later host team of the same name is not bound by them. */
export function forgetContainerLaunches(cwd: string, teamName: string): void {
  rmSync(containerLaunchRecordDir(cwd, teamName), { recursive: true, force: true });
}
