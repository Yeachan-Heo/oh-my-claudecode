/**
 * The project files the semantic index may read. Dependencies, build output, VCS and OMC state, the matches of
 * .gitignore and .omcignore, secret files, binary files and files over 1 MB never reach the embedding provider.
 * Symbolic links are not followed. Only the root .gitignore and .omcignore are read.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { basename, join } from 'path';
export const MAX_INDEXABLE_BYTES = 1024 * 1024;
const BINARY_PROBE_BYTES = 8000;
const EXCLUDED_DIRECTORIES = new Set(['node_modules', 'dist', '.git', '.omc', 'secrets', '.ssh']);
// .env and .env.local; id_rsa and similar private keys; certificates and keys (*.pem, *.key, *.p12, *.pfx, *.keystore,
// *.jks); tool credential files (.npmrc, .netrc, .pgpass, .git-credentials, .htpasswd, .pypirc); Terraform state
// (*.tfstate and *.tfstate.*); *.env files; and files named credentials* or secrets*. Their contents need not have a token shape that mask recognises.
const SECRET_FILE = /^\.env|\.env$|^id_(rsa|dsa|ecdsa|ed25519)$|\.(pem|key|p12|pfx|keystore|jks)$|\.tfstate(\..*)?$|^\.(npmrc|netrc|pgpass|git-credentials|htpasswd|pypirc)$|^(credentials|secrets)/i;
function isValidRegExp(source) {
    try {
        return new RegExp(source) instanceof RegExp;
    }
    catch {
        return false;
    }
}
/**
 * A bracket class as a regex. A range that runs backwards (`[z-a]`) is a class that matches no character in git, so a
 * rule with one matches nothing; its negation `[!z-a]` matches every character except '/'. The regex stays valid, and
 * the other rules of the file still apply.
 */
function bracketClass(negated, members) {
    const cls = `[${negated ? '^' : ''}${members}]`;
    if (isValidRegExp(cls))
        return cls;
    return negated ? '[^/]' : '(?!)';
}
function globToRegExp(glob) {
    let out = '';
    for (let i = 0; i < glob.length; i++) {
        const char = glob[i];
        if (char === '*' && glob[i + 1] === '*' && glob[i + 2] === '/') {
            out += '(?:.*/)?';
            i += 2;
        }
        else if (char === '*' && glob[i + 1] === '*') {
            out += '.*';
            i += 1;
        }
        else if (char === '*') {
            out += '[^/]*';
        }
        else if (char === '?') {
            out += '[^/]';
        }
        else if (char === '[') {
            // A bracket class as in gitignore: [abc], [a-z], and [!abc] for the negated class. A ']' first is a member. An
            // unclosed '[' is a plain character.
            let start = i + 1;
            const negated = glob[start] === '!';
            if (negated)
                start++;
            if (glob[start] === ']')
                start++;
            const close = glob.indexOf(']', start);
            if (close === -1) {
                out += '\\[';
            }
            else {
                const members = glob.slice(negated ? i + 2 : i + 1, close).replace(/[\\\][]/g, '\\$&');
                out += bracketClass(negated, members);
                i = close;
            }
        }
        else {
            out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    return out;
}
/** The rules of an ignore file, in file order. Blank lines and comments are skipped. */
export function parseIgnoreRules(text) {
    const rules = [];
    for (const raw of text.split(/\r?\n/)) {
        let line = raw.trim();
        if (line === '' || line.startsWith('#'))
            continue;
        const negated = line.startsWith('!');
        if (negated)
            line = line.slice(1);
        const directoryOnly = line.endsWith('/');
        if (directoryOnly)
            line = line.slice(0, -1);
        const anchored = line.includes('/');
        if (line.startsWith('/'))
            line = line.slice(1);
        if (line === '')
            continue;
        rules.push({ regex: new RegExp(`^${globToRegExp(line)}$`), negated, directoryOnly, anchored });
    }
    return rules;
}
/** Whether the last matching rule ignores the entry (a later `!` rule re-includes it). */
function ignoredBy(rules, relPath, name, isDirectory) {
    let ignored = false;
    for (const rule of rules) {
        if (rule.directoryOnly && !isDirectory)
            continue;
        if (rule.regex.test(rule.anchored ? relPath : name))
            ignored = !rule.negated;
    }
    return ignored;
}
/** A file or directory that vanished or cannot be read is left out of the index; the build goes on with the rest. */
export function isSkippableFileError(error) {
    const code = error?.code;
    return code === 'ENOENT' || code === 'EACCES';
}
function readRules(file) {
    let text;
    try {
        text = readFileSync(file, 'utf8');
    }
    catch (error) {
        // Only a missing file means no rules. Any other error stops the build, so its files are not indexed unfiltered.
        if (error.code === 'ENOENT')
            return [];
        throw new Error(`cannot read ${basename(file)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return parseIgnoreRules(text);
}
/** The indexable files under `root`, sorted by path. */
export function listIndexableFiles(root) {
    const rules = [...readRules(join(root, '.gitignore')), ...readRules(join(root, '.omcignore'))];
    const files = [];
    const visit = (directory, relDirectory) => {
        const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        for (const entry of entries) {
            if (entry.isSymbolicLink())
                continue;
            const relPath = relDirectory === '' ? entry.name : `${relDirectory}/${entry.name}`;
            const absolute = join(directory, entry.name);
            if (entry.isDirectory()) {
                if (EXCLUDED_DIRECTORIES.has(entry.name) || ignoredBy(rules, relPath, entry.name, true))
                    continue;
                try {
                    visit(absolute, relPath);
                }
                catch (error) {
                    if (!isSkippableFileError(error))
                        throw error;
                }
            }
            else if (entry.isFile()) {
                if (SECRET_FILE.test(entry.name) || ignoredBy(rules, relPath, entry.name, false))
                    continue;
                let stats;
                try {
                    stats = statSync(absolute);
                }
                catch (error) {
                    if (isSkippableFileError(error))
                        continue;
                    throw error;
                }
                if (stats.size > MAX_INDEXABLE_BYTES)
                    continue;
                files.push({ path: relPath, absolute, mtimeMs: stats.mtimeMs });
            }
        }
    };
    visit(root, '');
    return files;
}
/** The text of a file, or null when it is binary (a NUL byte in its first 8000 bytes) or over 1 MB. */
export function readIndexableText(absolute) {
    let bytes;
    try {
        if (statSync(absolute).size > MAX_INDEXABLE_BYTES)
            return null;
        bytes = readFileSync(absolute);
    }
    catch (error) {
        if (isSkippableFileError(error))
            return null;
        throw error;
    }
    if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0))
        return null;
    return bytes.toString('utf8');
}
