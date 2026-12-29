/**
 * `omc memory export|lint|import|sync|sync-status` - the portable memory bundle (features/memory-bundle). Each command returns its exit code.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildMemoryBundle, bundleFromJson, bundleToJson, importClaudeAutoMemory, importCodexMemory, importMemoryBundle, importProviderMemories, importWatchRoots, previewCodexMemory, isConceptPath, lintBundle, memorySyncStatus, readBundleDir, redact, syncMemory, syncMemoryGit, unreadableEntryNote, watchRootsFromEnv, writeBundleDir, } from '../../features/memory-bundle/index.js';
import { resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import { GBRAIN_IMPORT_DEFAULT_LIMIT, importGbrainPages } from '../../features/memory-bundle/gbrain-import.js';
import { normalizeGbrainBin, normalizeGbrainPrefix } from '../../features/memory-publish/gbrain.js';
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
/** The project of a command: the root of the working tree that holds the directory, so a command run from a subdirectory finds the same state. */
function projectRootOf(project) {
    return resolveToWorktreeRoot(resolve(project ?? process.cwd()));
}
/** Reads a bundle given as a directory or as the one-file JSON form. Throws when there is nothing there. An unreadable entry of a folder is reported to `unreadable` when it is given, and left out. */
function readBundleTarget(target, unreadable) {
    const path = resolve(target);
    const stat = statSync(path);
    return stat.isFile() ? bundleFromJson(readFileSync(path, 'utf8')) : readBundleDir(path, unreadable);
}
/** The bundle id in the root index of a bundle folder, or null when the files hold no bundle id. */
function bundleIdOf(files) {
    const line = files.get('index.md')?.split('\n').find((text) => text.startsWith('bundle_id: '));
    if (line === undefined)
        return null;
    try {
        const id = JSON.parse(line.slice('bundle_id: '.length));
        return typeof id === 'string' && id !== '' ? id : null;
    }
    catch {
        return null;
    }
}
/** `omc memory export --out <dir>` or `--json-file <file>`: writes the memory set as a bundle with a new bundle id. */
export async function memoryExportCommand(options) {
    try {
        if (options.out === undefined && options.jsonFile === undefined)
            throw new Error('give --out <dir> or --json-file <file>');
        // An export keeps the bundle id of the folder or JSON file it writes over, so the journal of the imports of its earlier export applies.
        const out = options.out === undefined ? undefined : resolve(options.out);
        const target = out ?? (options.jsonFile === undefined ? undefined : resolve(options.jsonFile));
        const skipped = [];
        const unreadable = [];
        // An unreadable entry of the folder is skipped with a warning; the bundle id still comes from the root index when that is readable.
        const existing = target !== undefined && existsSync(target)
            ? readBundleTarget(target, (path, reason) => { unreadable.push({ path, reason }); })
            : new Map();
        const priorId = bundleIdOf(existing);
        if ((existing.size > 0 || unreadable.length > 0) && priorId === null) {
            for (const entry of unreadable)
                console.error(`skipped: ${unreadableEntryNote(entry)}`);
            throw new Error(`${target} holds files that are not a memory bundle; give an empty folder or a new file`);
        }
        const bundleId = priorId ?? randomUUID();
        // The bundle the export writes over is passed, so skills under a skill folder left out now stay in it, as the sync push keeps them.
        const files = await buildMemoryBundle({ projectRoot: projectRootOf(options.project), bundleId, skipped, previous: existing });
        skipped.push(...unreadable.map((entry) => unreadableEntryNote(entry, files)));
        for (const item of skipped)
            console.error(`skipped: ${item}`);
        if (options.jsonFile !== undefined) {
            writeFileSync(resolve(options.jsonFile), bundleToJson(files), { mode: 0o600 });
        }
        else {
            writeBundleDir(out, files);
        }
        const concepts = [...files.keys()].filter(isConceptPath).length;
        console.log(`exported ${concepts} concepts (bundle ${bundleId})`);
        return 0;
    }
    catch (error) {
        console.error(`memory export failed: ${errorMessage(error)}`);
        return 1;
    }
}
/** `omc memory lint <dir|file>`: exit 0 clean, 1 warnings, 2 critical issues (or any issue with --strict). */
export async function memoryLintCommand(target, options = {}) {
    try {
        const result = lintBundle(readBundleTarget(target), { strict: options.strict === true });
        if (options.json === true) {
            console.log(JSON.stringify(result, null, 2));
        }
        else {
            for (const issue of result.issues)
                console.log(`${issue.severity} ${issue.code} ${issue.path}: ${issue.message}`);
            console.log(result.code === 0 ? 'lint clean' : `lint exit ${result.code}: ${result.issues.length} issue(s)`);
        }
        return result.code;
    }
    catch (error) {
        console.error(`memory lint failed: ${errorMessage(error)}`);
        return 2;
    }
}
function parseSectionList(value) {
    if (value === undefined)
        return undefined;
    const numbers = value.split(',').map((item) => Number(item.trim()));
    if (numbers.some((number) => !Number.isSafeInteger(number) || number < 1))
        throw new Error('--sections takes numbers of 1 or more, e.g. 1,3');
    return numbers;
}
/**
 * `omc memory import --from claude-auto|watch`: imports host memory files as wiki pages. Sources are read only; a repeat import stores
 * nothing new.
 */
export async function memoryImportFromCommand(from, options = {}) {
    try {
        const projectRoot = projectRootOf(options.project);
        const dryRun = options.dryRun === true;
        if (from === 'claude-auto') {
            const counts = importClaudeAutoMemory({ projectRoot, source: options.source, all: options.all === true, dryRun });
            const ignored = `${counts.ignoredIndex ? ', MEMORY.md ignored' : ''}${counts.refusedSources.length > 0 ? `, ${counts.refusedSources.length} source(s) refused` : ''}`;
            for (const dir of counts.refusedSources)
                console.error(`refused (outside the projects directory): ${dir}`);
            if (dryRun) {
                console.log(`${counts.seen} files seen, ${counts.wouldWrite} would be stored, ${counts.skipped} skipped (empty)${ignored}`);
            }
            else {
                console.log(`${counts.seen} files seen, ${counts.written} new, ${counts.unchanged} already imported, ${counts.skipped} skipped (empty)${ignored}`);
            }
            return 0;
        }
        if (from === 'watch') {
            const roots = watchRootsFromEnv(options.env ?? process.env);
            if (roots.length === 0)
                throw new Error('OMC_MEMORY_WATCH_ROOTS names no absolute directory');
            const counts = importWatchRoots({ projectRoot, roots, dryRun });
            if (dryRun) {
                console.log(`${counts.seen} files seen, ${counts.wouldWrite} would be stored, ${counts.skippedRules} skipped (hidden, links, oversized)`);
            }
            else {
                console.log(`${counts.seen} files seen, ${counts.written} new, ${counts.unchanged} already imported, ${counts.skippedRules} skipped (hidden, links, oversized)`);
            }
            return 0;
        }
        if (from === 'mem0' || from === 'supermemory') {
            const env = options.env ?? process.env;
            const report = await importProviderMemories({
                projectRoot,
                provider: from,
                sourceAccount: options.sourceAccount ?? '',
                scope: from === 'mem0' ? (options.user ?? '') : (options.namespace ?? ''),
                documents: options.documents === true,
                apiKey: (from === 'mem0' ? env.MEM0_API_KEY : env.SUPERMEMORY_API_KEY) ?? '',
                maxRecords: options.maxRecords,
                timeoutMs: options.timeoutMs,
                baseUrl: options.baseUrl,
                dryRun,
            });
            if (dryRun) {
                console.log(`fetched ${report.fetched}, skipped ${report.skipped}, would write ${report.wouldWrite}, unchanged ${report.unchanged}`);
            }
            else {
                console.log(`fetched ${report.fetched}, skipped ${report.skipped}, written ${report.written}, unchanged ${report.unchanged}`);
            }
            return 0;
        }
        if (from === 'codex') {
            if (options.dir === undefined)
                throw new Error('--dir is required for codex');
            if (options.preview === true) {
                const preview = previewCodexMemory(options.dir);
                for (const section of preview.sections) {
                    console.log(`${section.number}\t${section.source}\t${section.title}\t${section.text.length} chars\t~${section.tokens} tokens`);
                }
                console.log(`${preview.sections.length} sections, ~${preview.tokens} tokens; nothing written`);
                return 0;
            }
            const report = await importCodexMemory({
                projectRoot,
                dir: options.dir,
                sections: parseSectionList(options.sections),
                condense: options.condense === true,
                maxCalls: options.maxCalls,
                retry: options.retry === true,
                cancel: options.cancel === true,
                dryRun,
                env: options.env ?? process.env,
            });
            if (report.mode === 'cancelled') {
                console.log(`job ${report.jobId} cancelled`);
                return 0;
            }
            if (dryRun) {
                console.log(report.mode === 'verbatim'
                    ? `would write ${report.wouldWrite ?? 0}, unchanged ${report.unchanged}`
                    : `would call ${report.wouldCall ?? 0} packs, unchanged ${report.unchanged}; nothing written`);
                return 0;
            }
            if (report.mode === 'verbatim') {
                console.log(`${report.written} written, ${report.unchanged} unchanged`);
                return 0;
            }
            console.log(`condensed: ${report.written} written, ${report.unchanged} packs done before, ${report.calls} calls`);
            if (report.stopped !== undefined) {
                console.log(`stopped: ${report.stopped}`);
                return 1;
            }
            return 0;
        }
        if (from === 'gbrain') {
            const env = options.env ?? process.env;
            const bin = normalizeGbrainBin(env.OMC_GBRAIN_BIN ?? 'gbrain');
            const ownPrefix = normalizeGbrainPrefix(env.OMC_GBRAIN_SLUG_PREFIX ?? 'omc');
            if (bin === null || ownPrefix === null)
                throw new Error('OMC_GBRAIN_BIN or OMC_GBRAIN_SLUG_PREFIX is not valid');
            // Refused rather than guessed: an --apply with --dry-run must not write the pages the dry run was asked to only report.
            if (options.apply === true && options.dryRun === true)
                throw new Error('--apply and --dry-run cannot be given together');
            if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
                throw new Error('--limit must be a whole number of at least 1');
            }
            const report = await importGbrainPages({
                projectRoot,
                bin,
                ownPrefix,
                apply: options.apply === true,
                limit: options.all === true ? undefined : (options.limit ?? GBRAIN_IMPORT_DEFAULT_LIMIT),
                type: options.type,
                slugPrefix: options.slugPrefix,
            });
            console.log(`listed ${report.listed}: ${report.fresh} new, ${report.known} already imported, ${report.own} own export skipped`);
            if (!options.apply) {
                console.log('preview only: nothing written; add --apply to take in up to the limit');
                return 0;
            }
            console.log(`wrote ${report.wikiPagesWritten} wiki pages, ${report.skippedEmpty} empty skipped, ${report.failed} could not be read, ${report.titleTaken} skipped: title held by another page`);
            return 0;
        }
        throw new Error(`unknown source: ${from}`);
    }
    catch (error) {
        console.error(`memory import failed: ${errorMessage(error)}`);
        return 1;
    }
}
/** `omc memory import <dir|file>`: lints first, then writes the elements that differ; --dry-run only plans, --prune removes stale ones. */
export async function memoryImportCommand(target, options = {}) {
    try {
        const report = await importMemoryBundle({
            projectRoot: projectRootOf(options.project),
            files: readBundleTarget(target),
            dryRun: options.dryRun === true,
            prune: options.prune === true,
        });
        if (report.refused !== undefined) {
            console.error(`memory import refused: ${report.refused}`);
            return report.code;
        }
        for (const issue of report.lint.issues)
            console.log(`warning ${issue.code} ${issue.path}: ${issue.message}`);
        for (const warning of report.warnings)
            console.error(`warning: ${warning}`);
        if (options.dryRun === true) {
            console.log(`would write ${report.wouldWrite}, unchanged ${report.unchanged}`);
        }
        else {
            console.log(`written ${report.written}, unchanged ${report.unchanged}`);
        }
        if (report.removed !== null)
            console.log(`removed ${report.removed}`);
        if (report.pruneRefused !== undefined)
            console.error(`prune refused: ${report.pruneRefused}`);
        return report.code;
    }
    catch (error) {
        console.error(`memory import failed: ${errorMessage(error)}`);
        return 1;
    }
}
const SYNC_USAGE = 'memory sync: give exactly one of --dir <folder> or --git <remote>';
/**
 * `omc memory sync --dir <folder> [--push|--pull]` or `omc memory sync --git <remote> [--yes]`. Without a flag both directions run for --dir.
 * Exit 1 for a usage error, 2 when a bundle was rejected, 3 when approval is needed for --git.
 */
export async function memorySyncCommand(options) {
    if (options.git !== undefined) {
        if (options.dir !== undefined) {
            console.error(SYNC_USAGE);
            return 1;
        }
        return memorySyncGitCommand({ ...options, git: options.git });
    }
    if (options.dir === undefined) {
        console.error(SYNC_USAGE);
        return 1;
    }
    try {
        const both = options.push !== true && options.pull !== true;
        const report = await syncMemory({
            projectRoot: projectRootOf(options.project),
            dir: options.dir,
            push: both || options.push === true,
            pull: both || options.pull === true,
        });
        for (const pulled of report.pulled) {
            console.log(`pulled ${pulled.device}: ${pulled.written} written, ${pulled.unchanged} unchanged, ${pulled.conflicts} conflicts`);
        }
        for (const warning of report.warnings)
            console.error(`warning: ${warning}`);
        for (const rejected of report.rejected)
            console.error(`rejected ${rejected.device}: ${rejected.reason}`);
        if (report.pushed > 0)
            console.log(`pushed ${report.pushed} files`);
        console.log(`changed ${report.changed}`);
        return report.code;
    }
    catch (error) {
        console.error(`memory sync failed: ${errorMessage(error)}`);
        return 1;
    }
}
/**
 * `omc memory sync --git <remote>`: the memory sync through a git remote. Held devices, skills and directives are listed with the command
 * that approves them. The address is printed without its credentials.
 */
async function memorySyncGitCommand(options) {
    if (options.push === true || options.pull === true) {
        console.error('memory sync: --push and --pull work only with --dir');
        return 1;
    }
    const address = redact(options.git);
    try {
        const report = await syncMemoryGit({
            projectRoot: projectRootOf(options.project),
            remote: options.git,
            yes: options.yes === true,
            allowProjectRemote: options.allowProjectRemote === true,
            allowNonPrivate: options.allowNonPrivate === true,
        });
        const print = report.code === 0 ? console.log : console.error;
        print(`remote ${address}`);
        for (const message of report.messages)
            print(message);
        for (const line of report.held)
            print(`held: ${line}`);
        if (report.held.length > 0 || report.files.length > 0)
            print(`to approve, run the same command with --yes`);
        for (const line of report.approved)
            console.log(`approved: ${line}`);
        for (const entry of report.rejected)
            console.error(`rejected ${entry.device}: ${entry.reason}`);
        if (report.pushed)
            console.log('pushed');
        return report.code;
    }
    catch (error) {
        console.error(redact(`memory sync failed: ${errorMessage(error)}`));
        return 1;
    }
}
/** `omc memory sync-status [--json]`: the state of the git sync, read locally. It makes no network exchange and works before the first sync. */
export function memorySyncStatusCommand(options) {
    try {
        const status = memorySyncStatus(projectRootOf(options.project));
        if (options.json === true) {
            console.log(JSON.stringify(status, null, 2));
            return 0;
        }
        console.log(`sync repository: ${status.initialised ? status.repo : 'none yet'}`);
        console.log(`last exchange: ${status.lastExchange ?? 'none'}`);
        console.log(`devices: ${status.devices.join(', ') || 'none'}`);
        console.log(`approved devices: ${status.approvedDevices.join(', ') || 'none'}`);
        for (const line of status.held)
            console.log(`held: ${line}`);
        console.log(`conflicts: ${status.conflicts}`);
        console.log(`unsent changes: ${status.unsentChanges ? 'yes' : 'no'}`);
        return 0;
    }
    catch (error) {
        console.error(`memory sync-status failed: ${errorMessage(error)}`);
        return 1;
    }
}
/** Registers `omc memory export|lint|import` under the memory command. */
export function registerMemoryBundleCommands(memoryCmd) {
    memoryCmd
        .command('export')
        .description('Write the memory set as a portable bundle (a directory, or one JSON file with --json-file)')
        .option('--out <dir>', 'Bundle directory to write')
        .option('--json-file <file>', 'Write the bundle as one JSON file instead')
        .option('--project <dir>', 'Project directory (default: the current one)')
        .action(async (options) => {
        process.exitCode = await memoryExportCommand(options);
    });
    memoryCmd
        .command('sync')
        .description('Exchange memory bundles with the other devices: through a shared folder (--dir) or a git remote (--git)')
        .option('--dir <folder>', 'The shared folder you sync yourself')
        .option('--git <remote>', 'A git remote of the project, or an address: the memory sync through its refs/omc/memory')
        .option('--push', 'Only write this device bundle (with --dir)')
        .option('--pull', 'Only import the other devices bundles (with --dir)')
        .option('--yes', 'Approve the held devices, skills and directives, and the first push (with --git)')
        .option('--allow-project-remote', 'Allow an address that is a remote of this project (with --git)')
        .option('--allow-non-private', 'Allow an address that is public or not confirmed private on GitHub (with --git)')
        .option('--project <dir>', 'Project directory (default: the current one)')
        .action(async (options) => {
        process.exitCode = await memorySyncCommand(options);
    });
    memoryCmd
        .command('sync-status')
        .description('Show the git sync state: last exchange, devices, conflicts, held items, unsent changes. Makes no network exchange')
        .option('--json', 'Print the state as JSON')
        .option('--project <dir>', 'Project directory (default: the current one)')
        .action((options) => {
        process.exitCode = memorySyncStatusCommand(options);
    });
    memoryCmd
        .command('lint <target>')
        .description('Check a bundle offline: 0 clean, 1 warnings, 2 critical issues')
        .option('--strict', 'Count warnings as critical')
        .option('--json', 'Print the result as JSON')
        .action(async (target, options) => {
        process.exitCode = await memoryLintCommand(target, options);
    });
    memoryCmd
        .command('import [target]')
        .description('Import a bundle (a directory or a JSON file), or with --from the host memory (claude-auto, watch)')
        .option('--from <source>', 'claude-auto, watch, mem0, supermemory or gbrain: import host, provider or gbrain memories as wiki pages')
        .option('--source <dir>', 'claude-auto: the auto memory directory to import (under the projects directory or autoMemoryDirectory)')
        .option('--all', 'claude-auto: import the auto memory of every project; gbrain: take in every new page')
        .option('--apply', 'gbrain: take in the pages (without it only the preview runs)')
        .option('--limit <n>', 'gbrain: pages taken in this run (default 50)')
        .option('--type <type>', 'gbrain: only pages of this type')
        .option('--slug-prefix <prefix>', 'gbrain: only pages whose slug starts with this')
        .option('--source-account <label>', 'mem0, supermemory: the label of the account (records of two accounts stay apart)')
        .option('--user <id>', 'mem0: the user id whose memories are imported')
        .option('--namespace <name>', 'supermemory: the namespace whose memories are imported')
        .option('--documents', 'supermemory: import documents instead of memories')
        .option('--max-records <n>', 'mem0, supermemory: stop after this many records')
        .option('--timeout-ms <n>', 'mem0, supermemory: the deadline of one request in milliseconds')
        .option('--dir <dir>', 'codex: the Codex memory folder (MEMORY.md, memory_summary.md, rollout_summaries/)')
        .option('--preview', 'codex: list the sections and token estimates; write nothing')
        .option('--sections <list>', 'codex: section numbers to import, e.g. 1,3')
        .option('--condense', 'codex: condense the sections with a model call per pack of 8')
        .option('--max-calls <n>', 'codex: call limit of a condensing job (default 32)')
        .option('--retry', 'codex: resume a condensing job without calling the packs already done')
        .option('--cancel', 'codex: cancel a condensing job')
        .option('--dry-run', 'Only report what would be written')
        .option('--prune', 'Remove elements an earlier import of this bundle wrote and the bundle no longer has')
        .option('--project <dir>', 'Project directory (default: the current one)')
        .action(async (target, raw) => {
        const options = {
            ...raw,
            maxRecords: raw.maxRecords === undefined ? undefined : Number(raw.maxRecords),
            timeoutMs: raw.timeoutMs === undefined ? undefined : Number(raw.timeoutMs),
            maxCalls: raw.maxCalls === undefined ? undefined : /^\d+$/.test(String(raw.maxCalls)) ? Number(raw.maxCalls) : Number.NaN,
            limit: raw.limit === undefined ? undefined : Number(raw.limit),
        };
        if (options.from !== undefined) {
            process.exitCode = await memoryImportFromCommand(options.from, options);
            return;
        }
        if (target === undefined) {
            console.error('memory import: give a bundle path or --from <source>');
            process.exitCode = 1;
            return;
        }
        process.exitCode = await memoryImportCommand(target, options);
    });
}
