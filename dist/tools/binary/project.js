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
const CURRENT_FILE = 'current.json';
/** The OMC state directory of the binary tools: <omc root>/state/binary. */
export function binaryStateDir() {
    return join(getOmcRoot(validateWorkingDirectory()), 'state', 'binary');
}
function sha256Hex(data) {
    return createHash('sha256').update(data).digest('hex');
}
function contentSha256(path) {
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
export async function binaryProjectId(binary) {
    const stem = basename(binary).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'binary';
    const pathHash = sha256Hex(binary).slice(0, 12);
    const contentHash = (await contentSha256(binary)).slice(0, 12);
    return `${stem}-${pathHash}-${contentHash}`;
}
/** The project of a binary, with the state directory it is kept in. */
export async function projectOf(binary) {
    const id = await binaryProjectId(binary);
    return { id, binary, projectLocation: binaryStateDir(), projectName: id };
}
/** Removes the Ghidra project files of a project: the directory named after its id and the files that start with that name. */
export function removeProjectFiles(project) {
    if (!existsSync(project.projectLocation))
        return;
    for (const name of readdirSync(project.projectLocation)) {
        if (name === project.id || name.startsWith(`${project.id}.`)) {
            rmSync(join(project.projectLocation, name), { recursive: true, force: true });
        }
    }
}
/** Records the binary the binary tools work on now. */
export async function setCurrentProject(project) {
    ensureDirSync(project.projectLocation);
    await atomicWriteJson(join(project.projectLocation, CURRENT_FILE), project);
}
/** The binary the binary tools work on, or null when binary_open has not run in this project. */
export async function currentProject() {
    return safeReadJson(join(binaryStateDir(), CURRENT_FILE));
}
