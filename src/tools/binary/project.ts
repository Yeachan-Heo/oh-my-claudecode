/**
 * The Ghidra project of a binary and the current binary. A binary opened by binary_open has a project id made from its file
 * name, a hash of its path and a hash of its content; the Ghidra project files and current.json are kept in the OMC state
 * directory. Ghidra reuses the analysis of a project it already holds, so a changed binary must get a new project id.
 */

import { createHash } from 'crypto';
import { createReadStream, existsSync, readdirSync, rmSync } from 'fs';
import { basename, join } from 'path';
import { atomicWriteJson, ensureDirSync, safeReadJson } from '../../lib/atomic-write.js';
import { getOmcRoot, validateWorkingDirectory } from '../../lib/worktree-paths.js';

export interface BinaryProject {
  /** The project id: the Ghidra project name, and the name of the project files. */
  id: string;
  /** The absolute path of the binary file. */
  binary: string;
  /** The directory that holds the Ghidra project files (the OMC state directory of the binary tools). */
  projectLocation: string;
  /** The Ghidra project name, equal to the id. */
  projectName: string;
}

const CURRENT_FILE = 'current.json';

/** The OMC state directory of the binary tools: <omc root>/state/binary. */
export function binaryStateDir(): string {
  return join(getOmcRoot(validateWorkingDirectory()), 'state', 'binary');
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function contentSha256(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolveHash(hash.digest('hex')));
  });
}

/**
 * A project id for a binary: its file name without characters that Ghidra names reject, a hash of its absolute path, and a
 * hash of its content. Rebuilding the binary at the same path gives a new id.
 */
export async function binaryProjectId(binary: string): Promise<string> {
  const stem = basename(binary).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'binary';
  const pathHash = sha256Hex(binary).slice(0, 12);
  const contentHash = (await contentSha256(binary)).slice(0, 12);
  return `${stem}-${pathHash}-${contentHash}`;
}

/** The project of a binary, with the state directory it is kept in. */
export async function projectOf(binary: string): Promise<BinaryProject> {
  const id = await binaryProjectId(binary);
  return { id, binary, projectLocation: binaryStateDir(), projectName: id };
}

/** Removes the Ghidra project files of a project: the directory named after its id and the files that start with that name. */
export function removeProjectFiles(project: BinaryProject): void {
  if (!existsSync(project.projectLocation)) return;
  for (const name of readdirSync(project.projectLocation)) {
    if (name === project.id || name.startsWith(`${project.id}.`)) {
      rmSync(join(project.projectLocation, name), { recursive: true, force: true });
    }
  }
}

/** Records the binary the binary tools work on now. */
export async function setCurrentProject(project: BinaryProject): Promise<void> {
  ensureDirSync(project.projectLocation);
  await atomicWriteJson(join(project.projectLocation, CURRENT_FILE), project);
}

/** The binary the binary tools work on, or null when binary_open has not run in this project. */
export async function currentProject(): Promise<BinaryProject | null> {
  return safeReadJson<BinaryProject>(join(binaryStateDir(), CURRENT_FILE));
}
