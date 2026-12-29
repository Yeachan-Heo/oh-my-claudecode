import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Autonomous project memory (the switch: the project's consent from omc-setup, or OMC_AUTO_MEMORY=1). The commands run scripts/auto-memory.mjs, the same code the session start uses.
// This file sits at a different depth in each layout (src/cli/commands, dist/cli/commands, and bridge/cli.cjs of the shipped bin),
// so the script is found by walking up from the directory of this file.
const SCRIPT_RELATIVE = join('scripts', 'auto-memory.mjs');
/**
 * The path of scripts/auto-memory.mjs in the nearest directory above `fromDir` (inclusive) that has it, or null.
 * `exists` is the file check; the default is the file system.
 */
export function resolveAutoMemoryScript(fromDir, exists = existsSync) {
    let dir = fromDir;
    for (;;) {
        const candidate = join(dir, SCRIPT_RELATIVE);
        if (exists(candidate))
            return candidate;
        const parent = dirname(dir);
        if (parent === dir)
            return null;
        dir = parent;
    }
}
/**
 * Runs one auto-memory command in the current directory and returns its exit code. The script decides whether the switch is on
 * for the project (its consent, or OMC_AUTO_MEMORY=1) and refuses a rebuild with exit code 2 while it is off.
 */
export function runAutoMemoryCommand(args) {
    const script = resolveAutoMemoryScript(dirname(fileURLToPath(import.meta.url)));
    if (script === null) {
        console.error('omc memory: scripts/auto-memory.mjs was not found in this installation.');
        return 1;
    }
    const result = spawnSync(process.execPath, [script, ...args], {
        cwd: process.cwd(),
        env: process.env,
        stdio: 'inherit',
        windowsHide: true,
    });
    return result.status ?? 1;
}
