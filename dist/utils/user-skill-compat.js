import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync, } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { getClaudeConfigDir } from './config-dir.js';
const CLAUDE_SKILLS_DIR = join(getClaudeConfigDir(), 'skills');
const OMC_LEARNED_DIR = join(CLAUDE_SKILLS_DIR, 'omc-learned');
const CLAUDE_SKILL_FILENAME = 'SKILL.md';
function getCompatSkillDir(skillName) {
    return join(CLAUDE_SKILLS_DIR, skillName);
}
/** Resolves symlinks on the longest existing prefix, so a path moved away still compares canonically. */
function canonicalPath(path) {
    const absolute = resolve(path);
    try {
        return realpathSync(absolute);
    }
    catch {
        const parent = dirname(absolute);
        if (parent === absolute)
            return absolute;
        return join(canonicalPath(parent), basename(absolute));
    }
}
function getCompatSkillPath(skillName) {
    return join(getCompatSkillDir(skillName), CLAUDE_SKILL_FILENAME);
}
function isSameSkillContent(sourceSkillPath, targetSkillPath) {
    try {
        return readFileSync(sourceSkillPath, 'utf-8') === readFileSync(targetSkillPath, 'utf-8');
    }
    catch {
        return false;
    }
}
function isCompatSymlinkTarget(sourceSkillPath, targetSkillPath) {
    try {
        return lstatSync(targetSkillPath).isSymbolicLink()
            && readFileSync(sourceSkillPath, 'utf-8') === readFileSync(targetSkillPath, 'utf-8');
    }
    catch {
        return false;
    }
}
export function ensureClaudeCodeUserSkillCompat(skillName, sourceSkillPath) {
    const targetDir = getCompatSkillDir(skillName);
    const targetSkillPath = getCompatSkillPath(skillName);
    if (existsSync(targetSkillPath)) {
        return isCompatSymlinkTarget(sourceSkillPath, targetSkillPath)
            || isSameSkillContent(sourceSkillPath, targetSkillPath);
    }
    if (existsSync(targetDir)) {
        try {
            const existingEntries = readdirSync(targetDir);
            if (existingEntries.length > 0) {
                return false;
            }
        }
        catch {
            return false;
        }
    }
    mkdirSync(targetDir, { recursive: true });
    try {
        symlinkSync(sourceSkillPath, targetSkillPath);
        return true;
    }
    catch {
        try {
            writeFileSync(targetSkillPath, readFileSync(sourceSkillPath, 'utf-8'));
            return true;
        }
        catch {
            try {
                rmSync(targetDir, { recursive: true, force: true });
            }
            catch {
                // Best-effort cleanup for partial compatibility dirs.
            }
            return false;
        }
    }
}
/**
 * The compat skill name of a file in the omc-learned directory, in either form the compat entries mirror:
 * `omc-learned/<name>.md` or `omc-learned/<name>/SKILL.md`. Null for any other path.
 */
export function omcLearnedCompatName(path) {
    const canonical = canonicalPath(path);
    const learned = canonicalPath(OMC_LEARNED_DIR);
    if (dirname(canonical) === learned && canonical.endsWith('.md'))
        return basename(canonical, '.md');
    if (basename(canonical) === CLAUDE_SKILL_FILENAME && dirname(dirname(canonical)) === learned) {
        return basename(dirname(canonical));
    }
    return null;
}
/** Removes the directory of a nested omc-learned skill after its file moved away. Does nothing when it is not empty. */
export function removeEmptyOmcLearnedSourceDir(path) {
    const dir = dirname(canonicalPath(path));
    if (dir === canonicalPath(OMC_LEARNED_DIR))
        return;
    try {
        rmdirSync(dir);
    }
    catch {
        // Not empty, or already gone.
    }
}
function lstatOrNull(path) {
    try {
        return lstatSync(path);
    }
    catch {
        return null;
    }
}
/**
 * Removes the compat entry of a skill that was moved from `sourceSkillPath` to `archivedCopy`. The entry is removed
 * only while it is still the one ensureClaudeCodeUserSkillCompat made: a symlink to the source, or a file with the
 * archived bytes (the copy fallback where symlinks are refused).
 */
export function removeClaudeCodeUserSkillCompat(skillName, sourceSkillPath, archivedCopy) {
    const targetDir = getCompatSkillDir(skillName);
    const targetSkillPath = getCompatSkillPath(skillName);
    const stats = lstatOrNull(targetSkillPath);
    if (!stats)
        return;
    const isCompatEntry = stats.isSymbolicLink()
        ? canonicalPath(resolve(dirname(targetSkillPath), readlinkSync(targetSkillPath))) === canonicalPath(sourceSkillPath)
        : stats.isFile() && isSameSkillContent(archivedCopy, targetSkillPath);
    if (!isCompatEntry)
        return;
    rmSync(targetSkillPath, { force: true });
    try {
        if (readdirSync(targetDir).length === 0)
            rmdirSync(targetDir);
    }
    catch {
        // The directory stays when it cannot be read or still holds other files.
    }
}
export function listOmcLearnedUserSkills() {
    if (!existsSync(OMC_LEARNED_DIR)) {
        return [];
    }
    const entries = [];
    for (const entry of readdirSync(OMC_LEARNED_DIR, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
            entries.push({
                skillName: basename(entry.name, '.md'),
                sourceSkillPath: join(OMC_LEARNED_DIR, entry.name),
            });
            continue;
        }
        if (!entry.isDirectory()) {
            continue;
        }
        const sourceSkillPath = join(OMC_LEARNED_DIR, entry.name, CLAUDE_SKILL_FILENAME);
        if (!existsSync(sourceSkillPath)) {
            continue;
        }
        entries.push({
            skillName: entry.name,
            sourceSkillPath,
        });
    }
    return entries;
}
export function syncOmcLearnedUserSkillsForClaudeCode() {
    const synced = [];
    for (const entry of listOmcLearnedUserSkills()) {
        if (ensureClaudeCodeUserSkillCompat(entry.skillName, entry.sourceSkillPath)) {
            synced.push(entry.skillName);
        }
    }
    return synced;
}
