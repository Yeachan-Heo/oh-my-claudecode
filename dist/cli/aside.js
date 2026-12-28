/**
 * `omc aside`: runs the external Aside CLI. OMC never installs it; it only finds an existing binary.
 *
 * Port of packages/coding-agent/src/slash-commands/helpers/aside.ts from gajae-code (MIT).
 * Commander hands over `[args...]` as an array, so the argv is used as given instead of being
 * split from one command string.
 */
import { spawn, spawnSync } from 'child_process';
import { accessSync, constants as fsConstants, statSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from 'path';
import { isExternalLLMDisabled } from '../lib/security-config.js';
export const ASIDE_INSTALL_URL = 'https://releases.aside.com/install.sh';
export const ASIDE_INSTALL_COMMAND = `curl -fsSL ${ASIDE_INSTALL_URL} | bash`;
const ASIDE_BINARY_NAME = process.platform === 'win32' ? 'aside.exe' : 'aside';
const ASIDE_EXEC_LIMIT_MS = 570_000;
const ASIDE_KILL_GRACE_MS = 5_000;
const ASIDE_VERSION_LIMIT_MS = 15_000;
const ASIDE_SUBCOMMANDS = new Set(['exec', 'account', 'mcp', 'repl', 'help']);
const ASIDE_USAGE = [
    'Aside CLI (external, explicit opt-in; OMC does not install it)',
    '  omc aside                      Show CLI path, version and usage',
    '  omc aside <prompt>             Run `aside exec <prompt>`; the words are joined into one prompt.',
    '                                 Words after account, mcp, repl or help make a prompt; for an argv that starts',
    '                                 with one of those words, use `omc aside exec <args>`.',
    '  omc aside exec [args]          Pass argv through to `aside exec`',
    '  omc aside account [args]       Pass argv through to `aside account`',
    '  omc aside mcp                  Print the `claude mcp add` line for the resolved CLI',
    '  omc aside repl                 Run `aside repl`; needs a terminal on stdin',
    '  omc aside help                 Show this help',
    `Install: ${ASIDE_INSTALL_COMMAND}`,
].join('\n');
/** Candidate absolute paths for the Aside CLI, in priority order. */
export function asideCliCandidates(home = homedir()) {
    return [
        join(home, '.local', 'bin', ASIDE_BINARY_NAME),
        join(home, '.aside', 'cli', 'Aside CLI.app', 'Contents', 'MacOS', 'aside'),
    ];
}
function isExecutableFile(filePath) {
    try {
        if (!statSync(filePath).isFile())
            return false;
        accessSync(filePath, fsConstants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}
/** First executable Aside CLI: the candidate paths, then PATH. Null when none exists. */
export function findAsideCli(home = homedir(), pathEnv = process.env.PATH ?? '') {
    for (const candidate of asideCliCandidates(home)) {
        if (isExecutableFile(candidate))
            return candidate;
    }
    for (const dir of pathEnv.split(delimiter)) {
        if (!dir)
            continue;
        const candidate = join(dir, ASIDE_BINARY_NAME);
        if (isExecutableFile(candidate))
            return candidate;
    }
    return null;
}
function posixQuote(value) {
    if (/^[A-Za-z0-9_./:-]+$/.test(value))
        return value;
    return `'${value.replace(/'/g, `'\\''`)}'`;
}
function quoteForShell(value) {
    return process.platform === 'win32' ? `"${value}"` : posixQuote(value);
}
function missingCliMessage(home) {
    return [
        '[aside] Aside CLI was not found. Looked in:',
        ...asideCliCandidates(home).map((entry) => `  - ${entry}`),
        '  - PATH (aside)',
        `Install with: ${ASIDE_INSTALL_COMMAND}`,
    ].join('\n');
}
function readVersion(binary) {
    const result = spawnSync(binary, ['--version'], {
        encoding: 'utf-8',
        timeout: ASIDE_VERSION_LIMIT_MS,
        windowsHide: true,
    });
    if (result.error || result.status !== 0)
        return null;
    const firstLine = (result.stdout ?? '').split('\n')[0]?.trim();
    return firstLine || null;
}
/**
 * Runs the binary with inherited stdio and resolves with its exit code. A binary that is still running after the time limit gets
 * SIGTERM, then SIGKILL after ASIDE_KILL_GRACE_MS, so a binary that ignores SIGTERM cannot hold the call past the limit. A
 * timed-out run resolves 124.
 */
function runBinary(binary, argv, timeoutMs) {
    return new Promise((resolve) => {
        const child = spawn(binary, argv, { stdio: 'inherit', windowsHide: true });
        let settled = false;
        let timer;
        let killTimer;
        const finish = (code) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(killTimer);
            resolve(code);
        };
        const timedOut = () => {
            if (settled)
                return;
            process.stderr.write('[aside] Aside CLI did not finish within the time limit and was stopped. Split the task into smaller prompts.\n');
            finish(124);
        };
        if (timeoutMs !== undefined) {
            timer = setTimeout(() => {
                child.kill('SIGTERM');
                killTimer = setTimeout(() => {
                    child.kill('SIGKILL');
                    timedOut();
                }, ASIDE_KILL_GRACE_MS);
            }, timeoutMs);
        }
        child.on('error', (error) => {
            process.stderr.write(`[aside] failed to start ${binary}: ${error.message}\n`);
            finish(1);
        });
        child.on('exit', (code) => {
            if (killTimer !== undefined) {
                timedOut();
                return;
            }
            finish(code ?? 1);
        });
    });
}
function usageError(message) {
    process.stderr.write(`[aside] ${message}\n${ASIDE_USAGE}\n`);
    return 2;
}
function blockedBySecurityPolicy(subcommand) {
    process.stderr.write(`[aside] "${subcommand}" is blocked by security policy (disableExternalLLM).\n`);
    return 1;
}
/** `omc aside` entry point. Returns the exit code. */
export async function asideCommand(args, options = {}) {
    const home = homedir();
    const [first, ...rest] = args;
    if (first === undefined) {
        const binary = findAsideCli(home);
        if (!binary) {
            process.stderr.write(`${missingCliMessage(home)}\n`);
            return 1;
        }
        const lines = [`Aside CLI: ${binary}`];
        const version = readVersion(binary);
        if (version)
            lines.push(`Version: ${version}`);
        lines.push(ASIDE_USAGE);
        process.stdout.write(`${lines.join('\n')}\n`);
        return 0;
    }
    // A subcommand word starts a subcommand only when the words after it are flags, or there are none. `exec` always takes its
    // argv through. Anything else is a prompt, so `omc aside help me refactor` is a prompt, not the usage text, and
    // `omc aside account for the edge cases` goes through the same security gate as every other prompt.
    const isSubcommand = first === 'exec' || (ASIDE_SUBCOMMANDS.has(first) && rest.every((arg) => arg.startsWith('-')));
    if (isSubcommand && first === 'help') {
        process.stdout.write(`${ASIDE_USAGE}\n`);
        return 0;
    }
    const subcommand = isSubcommand ? first : 'exec';
    const argv = isSubcommand ? rest : [args.join(' ')];
    if (subcommand === 'exec' && argv.join(' ').trim() === '') {
        return usageError('Usage: omc aside exec [args] <prompt>');
    }
    if ((subcommand === 'mcp' || subcommand === 'repl') && rest.length > 0) {
        return usageError(`Usage: omc aside ${subcommand}`);
    }
    if ((subcommand === 'exec' || subcommand === 'mcp' || subcommand === 'repl') && isExternalLLMDisabled()) {
        return blockedBySecurityPolicy(subcommand);
    }
    if (subcommand === 'repl' && !process.stdin.isTTY) {
        process.stderr.write('[aside] repl needs a terminal on stdin. Run "omc aside repl" in a terminal.\n');
        return 2;
    }
    const binary = findAsideCli(home);
    if (!binary) {
        process.stderr.write(`${missingCliMessage(home)}\n`);
        return 1;
    }
    if (subcommand === 'mcp') {
        process.stdout.write(`claude mcp add --scope project aside -- ${quoteForShell(binary)} mcp\n`);
        return 0;
    }
    if (subcommand === 'exec') {
        return runBinary(binary, ['exec', ...argv], options.timeoutMs ?? ASIDE_EXEC_LIMIT_MS);
    }
    return runBinary(binary, [subcommand, ...argv]);
}
