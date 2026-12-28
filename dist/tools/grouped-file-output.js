/**
 * Grouped tool output: one heading per directory and per file instead of the
 * full path on every line. Off by default; OMC_GROUPED_OUTPUT=1 turns it on
 * for the MCP search, replace and LSP tools.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { probeGitTopLevel } from '../lib/worktree-paths.js';
export function isGroupedOutputEnabled() {
    return process.env.OMC_GROUPED_OUTPUT === '1';
}
/** The output settings of this process. Calls that run here use them; a call from a shared daemon carries its own. */
export function currentOutputContext() {
    return { groupedOutput: isGroupedOutputEnabled(), cwd: process.cwd() };
}
/**
 * Root for relative paths: the git top level of the working directory, or the
 * working directory itself when it is not inside a repository.
 */
export function groupedOutputRoot() {
    const probe = probeGitTopLevel(process.cwd());
    return probe.status === 'ok' ? probe.root : process.cwd();
}
/**
 * Output layout: `Root: <root>`, then per directory `# dir/` once, and per file
 * `## name` once with all of its bodies under it. Directories and files appear
 * in the order of their first entry. A file outside the root keeps its absolute
 * path as its heading and gets no directory heading.
 */
export function formatGroupedFiles(entries, options) {
    const sections = new Map();
    for (const { file, body } of entries) {
        const absolute = resolve(file);
        const rel = relative(options.root, absolute);
        let sectionKey;
        let heading;
        let name;
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
            sectionKey = `file:${absolute}`;
            heading = undefined;
            name = absolute;
        }
        else {
            const parts = rel.split(sep);
            name = parts.pop() ?? rel;
            const dir = parts.length > 0 ? parts.join('/') : '.';
            sectionKey = `dir:${dir}`;
            heading = `# ${dir}/`;
        }
        let section = sections.get(sectionKey);
        if (!section) {
            section = { heading, files: new Map() };
            sections.set(sectionKey, section);
        }
        const bodies = section.files.get(name);
        if (bodies) {
            bodies.push(body);
        }
        else {
            section.files.set(name, [body]);
        }
    }
    const blocks = [`Root: ${options.root}`];
    for (const section of sections.values()) {
        if (section.heading !== undefined)
            blocks.push(section.heading);
        for (const [name, bodies] of section.files) {
            blocks.push(`## ${name}\n${bodies.join('\n\n')}`);
        }
    }
    return blocks.join('\n\n');
}
