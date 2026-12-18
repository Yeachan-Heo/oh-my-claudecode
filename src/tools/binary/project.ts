/**
 * The Ghidra project of a binary and the current binary. A binary opened by binary_open has a project id made from its file
 * name and a hash of its path; the Ghidra project files and current.json are kept in the OMC state directory.
 */

import { createHash } from 'crypto';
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

/** A project id for a binary: its file name without characters that Ghidra names reject, and a hash of its absolute path. */
export function binaryProjectId(binary: string): string {
  const stem = basename(binary).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'binary';
  const hash = createHash('sha256').update(binary).digest('hex').slice(0, 12);
  return `${stem}-${hash}`;
}

/** The project of a binary, with the state directory it is kept in. */
export function projectOf(binary: string): BinaryProject {
  const id = binaryProjectId(binary);
  return { id, binary, projectLocation: binaryStateDir(), projectName: id };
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
