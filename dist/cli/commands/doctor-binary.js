/**
 * `omc doctor binary`: checks what the binary tools need: a Ghidra install (GHIDRA_INSTALL_DIR), a JDK (javac) and pyghidra.
 * It runs only these checks; no binary is analyzed. The exit code is 1 when a check fails.
 */
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
const PROBE_TIMEOUT_MS = 30_000;
export const runProbe = (command, args) => new Promise((resolve) => {
    execFile(command, args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (error) => resolve(error === null));
});
/** The three checks, in order: Ghidra, the JDK, pyghidra. */
export async function diagnoseBinary(env, run = runProbe) {
    const dir = env.GHIDRA_INSTALL_DIR?.trim();
    let ghidra;
    if (!dir) {
        ghidra = { id: 'ghidra', ok: false, message: 'GHIDRA_INSTALL_DIR is not set: set it to a Ghidra install directory' };
    }
    else if (!existsSync(join(dir, 'support', 'analyzeHeadless'))) {
        ghidra = { id: 'ghidra', ok: false, message: `${dir} is not a Ghidra install (support/analyzeHeadless is missing)` };
    }
    else {
        ghidra = { id: 'ghidra', ok: true, message: `Ghidra install found: ${dir}` };
    }
    const jdkOk = await run('javac', ['-version']);
    const jdk = jdkOk
        ? { id: 'jdk', ok: true, message: 'javac runs' }
        : { id: 'jdk', ok: false, message: 'javac did not run: install a JDK (Ghidra needs JDK 17 or later)' };
    const pyghidraOk = await run('python3', ['-c', 'import pyghidra']);
    const pyghidra = pyghidraOk
        ? { id: 'pyghidra', ok: true, message: 'pyghidra imports' }
        : { id: 'pyghidra', ok: false, message: 'pyghidra cannot be imported: install it for python3 (pip install pyghidra)' };
    return [ghidra, jdk, pyghidra];
}
/** `omc doctor binary`: prints the checks and returns the exit code: 0 when all pass, 1 when one fails. */
export async function doctorBinaryCommand(options, env = process.env, run = runProbe) {
    const checks = await diagnoseBinary(env, run);
    if (options.json) {
        console.log(JSON.stringify({ checks }, null, 2));
    }
    else {
        for (const check of checks)
            console.log(`${check.ok ? 'ok  ' : 'fail'} ${check.id}: ${check.message}`);
    }
    return checks.every((check) => check.ok) ? 0 : 1;
}
