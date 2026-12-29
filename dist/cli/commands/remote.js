/**
 * `omc remote`: the grants and the live runs of the remote task runner on this host (scripts/remote-serve.mjs). A grant
 * is an authorized ssh key whose forced command runs the runner under the grant name. `grant` prints that line, `list`
 * shows the live runs, and `revoke` stops the runs of one grant. Removing the line from authorized_keys stops new runs.
 */
import { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { GRANT_PATTERN, listLiveRuns, revokeGrant } from '../../../scripts/lib/remote-runs.mjs';
const PUBLIC_KEY_PATTERN = /^(ssh|ecdsa|sk)-\S+ [A-Za-z0-9+/=]+( \S.*)?$/;
/** The runner script of this install. The bundled CLI runs from bridge/, the source and dist from their own folders. */
function runnerScript() {
    const start = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
    for (const dir of [start, join(start, '..'), join(start, '..', '..'), join(start, '..', '..', '..')]) {
        const candidate = join(dir, 'scripts', 'remote-serve.mjs');
        if (existsSync(candidate))
            return candidate;
    }
    throw new Error('scripts/remote-serve.mjs was not found next to this OMC install');
}
function invalidGrantName(name) {
    if (GRANT_PATTERN.test(name))
        return false;
    console.error('the grant name must be 1 to 64 letters, digits, "_" or "-"');
    return true;
}
function grantLine(name, options) {
    if (invalidGrantName(name))
        return 1;
    const script = runnerScript();
    if (/['"]/.test(script)) {
        console.error('the install path has a quote character, which the forced command cannot hold');
        return 1;
    }
    const prefix = `command="node '${script}' --grant ${name}",restrict`;
    if (options.pubkey === undefined) {
        console.log(`${prefix} <public key>`);
        return 0;
    }
    const key = readFileSync(options.pubkey, 'utf8').trim();
    if (!PUBLIC_KEY_PATTERN.test(key)) {
        console.error('the file must hold one public key line');
        return 1;
    }
    console.log(`${prefix} ${key}`);
    return 0;
}
function listRuns() {
    const runs = listLiveRuns();
    if (runs.length === 0)
        console.log('no live runs');
    for (const run of runs) {
        console.log(`${run.grant}  ${run.id}  pid ${run.pid}  since ${run.started}  ${run.workspace}`);
    }
    return 0;
}
function revokeRuns(name) {
    if (invalidGrantName(name))
        return 1;
    const { stopped, unstopped } = revokeGrant(name);
    console.log(`stopped ${stopped} run${stopped === 1 ? '' : 's'} of grant ${name}; remove its line from authorized_keys to stop new runs`);
    for (const run of unstopped) {
        console.log(`not stopped: pid ${run.pid} (run ${run.id}): ${run.reason}`);
    }
    // A run that is still alive after revoke is not a success.
    return unstopped.length > 0 ? 1 : 0;
}
/** Runs a command and maps a thrown error to a message and exit code 1. Sets the exit code only when it is not 0. */
function guard(task) {
    let code;
    try {
        code = task();
    }
    catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        code = 1;
    }
    if (code !== 0)
        process.exitCode = code;
}
export function remoteCommand() {
    const cmd = new Command('remote');
    cmd.description('Manage the grants and live runs of the remote task runner on this host');
    cmd
        .command('grant <name>')
        .description('Print the authorized_keys line that gives an ssh key the runner under this grant name')
        .option('--pubkey <file>', 'public key file to put on the line')
        .action((name, options) => {
        guard(() => grantLine(name, options));
    });
    cmd
        .command('list')
        .description('List the live remote runs')
        .action(() => {
        guard(() => listRuns());
    });
    cmd
        .command('revoke <name>')
        .description('Stop the live runs of a grant')
        .action((name) => {
        guard(() => revokeRuns(name));
    });
    return cmd;
}
