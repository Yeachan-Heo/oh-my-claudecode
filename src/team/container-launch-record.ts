/**
 * Host-private record of the launches built for container workers. config.json sits in the team state root,
 * which every worker container can write, so a persisted descriptor is run again only when the host recorded it here,
 * outside every mount. A record holds one digest per line: the launch recorded last, and optionally the launch it
 * replaces, which stays accepted until the next record.
 */
import { createHash } from 'crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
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

/**
 * Replaces the record of one worker with the launch, and with `alsoAccept` when given. The record is written under a
 * temporary name in the same directory and renamed over the record, so an interrupted write leaves the previous record whole.
 */
export function recordContainerLaunch(
  cwd: string,
  teamName: string,
  workerName: string,
  descriptor: WorkerLaunchDescriptor,
  alsoAccept?: WorkerLaunchDescriptor,
): void {
  const dir = containerLaunchRecordDir(cwd, teamName);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = join(dir, sha256Hex(workerName));
  const first = launchDigest(descriptor);
  const second = alsoAccept === undefined ? undefined : launchDigest(alsoAccept);
  const digests = second === undefined || second === first ? [first] : [first, second];
  const temp = `${record}.${process.pid}.tmp`;
  try {
    const fd = openSync(temp, 'w', 0o600);
    try {
      writeFileSync(fd, digests.join('\n'));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, record);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Throws unless a persisted descriptor may be run again. A team with container launches, a container backend
 * in this process, or a descriptor that names a container runtime requires a launch recorded for this worker:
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
  if (!existsSync(record) || !readFileSync(record, 'utf8').split('\n').includes(launchDigest(descriptor))) {
    throw new Error(`team_container_launch_unrecorded: ${teamName}/${workerName}`);
  }
}

/** Drops the launch records of a team that was shut down, so a later host team of the same name is not bound by them. */
export function forgetContainerLaunches(cwd: string, teamName: string): void {
  rmSync(containerLaunchRecordDir(cwd, teamName), { recursive: true, force: true });
}
