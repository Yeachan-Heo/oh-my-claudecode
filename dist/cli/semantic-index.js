/**
 * `omc index build|status|clear`: the semantic index of the project. build needs OMC_SEMANTIC_INDEX=1 (the feature is off
 * by default); status and clear work on whatever index exists. The run functions take the project root, so tests drive
 * them without the command line.
 */
import { Command } from 'commander';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { semanticIndexEnabled, readSemanticConfig } from '../features/semantic-index/config.js';
import { isBuildRunning, takeBuildLock } from '../features/semantic-index/build-lock.js';
import { buildIndex, clearIndex, indexStatus } from '../features/semantic-index/indexer.js';
import { clearAutoBuildError, readAutoBuildError, semanticIndexDbPath } from '../features/semantic-index/store.js';
function failure(message) {
    return { exitCode: 1, stdout: [], stderr: [message] };
}
export async function runIndexBuild(root, env = process.env) {
    if (!semanticIndexEnabled(env)) {
        if (env.OMC_SEMANTIC_INDEX === '1')
            return failure('The semantic group is disabled by OMC_DISABLE_TOOLS.');
        return failure('The semantic index is off. Set OMC_SEMANTIC_INDEX=1 to build it.');
    }
    const dbPath = semanticIndexDbPath(root);
    try {
        const release = takeBuildLock(dbPath);
        if (release === null)
            return failure('omc index build: another build is running.');
        try {
            const result = await buildIndex({ root, dbPath, config: readSemanticConfig(env) });
            clearAutoBuildError(dbPath);
            return {
                exitCode: 0,
                stdout: [
                    `Indexed ${result.files} files, ${result.chunks} chunks (embedded ${result.embedded} chunks, removed ${result.removed} files).`,
                ],
                stderr: [],
            };
        }
        finally {
            release();
        }
    }
    catch (error) {
        return failure(`omc index build: ${error instanceof Error ? error.message : String(error)}`);
    }
}
export function runIndexStatus(root, json) {
    const dbPath = semanticIndexDbPath(root);
    let status;
    try {
        status = indexStatus(dbPath);
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return failure(`omc index status: the index at ${dbPath} cannot be read (${reason}). Run omc index clear.`);
    }
    const autoBuildError = readAutoBuildError(dbPath);
    const building = isBuildRunning(dbPath);
    if (json) {
        return {
            exitCode: 0,
            stdout: [JSON.stringify({ dbPath, ...status, building, autoBuildError }, null, 2)],
            stderr: [],
        };
    }
    return {
        exitCode: 0,
        stdout: [
            `Semantic index: ${dbPath}`,
            `  indexed: ${status.indexed ? 'yes' : 'no'}`,
            `  files: ${status.files}, chunks: ${status.chunks}`,
            `  model: ${status.model ?? '-'}, vector size: ${status.dim ?? '-'}`,
            `  last run: ${status.lastRunAt ?? '-'}`,
            ...(building ? ['  build: running'] : []),
            ...(autoBuildError === null
                ? []
                : [`  last automatic build failed at ${autoBuildError.at}: ${autoBuildError.message}`]),
        ],
        stderr: [],
    };
}
export function runIndexClear(root) {
    const dbPath = semanticIndexDbPath(root);
    // The index is deleted only while no build holds the lock: a running build would keep writing to the deleted file.
    const release = takeBuildLock(dbPath);
    if (release === null)
        return failure('omc index clear: another build is running.');
    try {
        clearIndex(dbPath);
    }
    finally {
        release();
    }
    return { exitCode: 0, stdout: ['Semantic index cleared.'], stderr: [] };
}
function print(result) {
    for (const line of result.stdout)
        console.log(line);
    for (const line of result.stderr)
        console.error(line);
    process.exitCode = result.exitCode;
}
export function semanticIndexCommand() {
    const index = new Command('index').description('Semantic index of the project code (off unless OMC_SEMANTIC_INDEX=1)');
    index
        .command('build')
        .description('Embed the changed files of the project into the index (needs OMC_SEMANTIC_INDEX=1)')
        .action(async () => print(await runIndexBuild(validateWorkingDirectory())));
    index
        .command('status')
        .description('Show the files, chunks, model and last run of the index')
        .option('--json', 'Output as JSON')
        .action((options) => print(runIndexStatus(validateWorkingDirectory(), options.json === true)));
    index
        .command('clear')
        .description('Delete the index; needed after a change of model or vector size')
        .action(() => print(runIndexClear(validateWorkingDirectory())));
    return index;
}
