import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';
import { findWorkspaceRoot, getOmcRoot, isSensitiveStateLocation, OmcPaths, probeGitTopLevel, validateSessionId, } from '../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';
export function listJsonFiles(rootDir) {
    if (!existsSync(rootDir))
        return [];
    const files = [];
    const stack = [rootDir];
    while (stack.length > 0) {
        const current = stack.pop();
        let entries;
        try {
            entries = readdirSync(current, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            const fullPath = join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(fullPath);
            }
            else if (entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.json'))) {
                files.push(fullPath);
            }
        }
    }
    return files;
}
function fileSessionId(name, replay) {
    const id = (replay ? /^agent-replay-(.+)\.jsonl$/ : /^(.+)\.json$/).exec(name)?.[1];
    if (!id)
        return undefined;
    try {
        validateSessionId(id);
        return id;
    }
    catch {
        return undefined;
    }
}
const ARTIFACT_DIRECTORIES = ['sessions', 'state'];
// A shared directory can link to all of another .omc, or only to its sessions or state.
function stateDirectoryIdentities(root, names = ARTIFACT_DIRECTORIES) {
    return [root, ...names.map(name => join(root, name))].flatMap((directory) => {
        const stat = statSync(directory, { bigint: true, throwIfNoEntry: false });
        return stat ? [`${stat.dev}:${stat.ino}`] : [];
    });
}
/**
 * True for a real directory that shares no storage, under any name, with the .omc of HOME
 * or of a parent directory, or with one of `sharedDirectories`. `names` limits the check to
 * those subdirectories of `root`.
 */
export function isUnsharedStateDirectory(root, sharedDirectories = [], names = ARTIFACT_DIRECTORIES) {
    try {
        if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
            return false;
        // Non-Git sessions share ~/.omc even when HOME is a Git repository, and other
        // repositories write to the .omc of a parent such as a workspace anchor.
        const shared = [...sharedDirectories, join(homedir(), OmcPaths.ROOT)];
        let parent = realpathSync(dirname(root));
        while (dirname(parent) !== parent) {
            parent = dirname(parent);
            shared.push(join(parent, OmcPaths.ROOT));
        }
        // Compare directory identities so aliases of the same location also match.
        const own = new Set(stateDirectoryIdentities(root, names));
        return !shared.some(directory => stateDirectoryIdentities(directory).some(identity => own.has(identity)));
    }
    catch {
        return false; // Inaccessible paths cannot establish ownership.
    }
}
export function isProjectStateRoot(projectRoot, root, names = ARTIFACT_DIRECTORIES) {
    // getOmcRoot ignores sensitive workspace anchors only for local storage.
    const workspace = findWorkspaceRoot(projectRoot);
    if (workspace && (process.env.OMC_STATE_DIR || !isSensitiveStateLocation(workspace)))
        return false;
    if (probeGitTopLevel(projectRoot).status !== 'ok')
        return false;
    if (!process.env.OMC_STATE_DIR)
        return isUnsharedStateDirectory(root, [], names);
    try {
        return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() === true;
    }
    catch {
        return false; // Inaccessible paths cannot establish ownership.
    }
}
export function listSessionArtifacts(projectRoot) {
    const root = getOmcRoot(projectRoot);
    const targets = [];
    for (const sourceType of ['omc-session-summary', 'omc-session-replay']) {
        const replay = sourceType === 'omc-session-replay';
        const name = replay ? 'state' : 'sessions';
        const dir = join(root, name);
        const files = listJsonFiles(dir);
        if (!files.length)
            continue;
        // A symlink to another project's state cannot establish ownership. Sharing one directory
        // says nothing about the other.
        const direct = isProjectStateRoot(projectRoot, root, [name]) && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
        const artifactProject = direct ? projectRoot : undefined;
        for (const filePath of files) {
            if (replay && !(filePath.includes('agent-replay-') && filePath.endsWith('.jsonl')))
                continue;
            // Keep legacy targets, but only the writers' direct files carry identity.
            const id = dirname(filePath) === dir ? fileSessionId(basename(filePath), replay) : undefined;
            targets.push({ filePath, sourceType, fileSessionId: id, artifactProject });
        }
    }
    return targets;
}
/**
 * The Claude transcript of each session started in this project: `<claude config>/projects/<encoded root>/<id>.jsonl`,
 * the direct files only. Subagent transcripts sit in subfolders and are not listed.
 */
export function listProjectTranscripts(projectRoot) {
    const dir = join(getClaudeConfigDir(), 'projects', encodeProjectPath(projectRoot));
    let names;
    try {
        names = readdirSync(dir);
    }
    catch {
        return [];
    }
    return names.flatMap((name) => {
        const id = /^(.+)\.jsonl$/.exec(name)?.[1];
        if (!id)
            return [];
        try {
            validateSessionId(id);
        }
        catch {
            return [];
        }
        return [{ filePath: join(dir, name), sourceType: 'project-transcript', fileSessionId: id }];
    });
}
export function sessionIdentity(target, entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        return null;
    const message = entry.message;
    let sessionId;
    if (typeof entry.sessionId === 'string')
        sessionId = entry.sessionId;
    else if (typeof entry.session_id === 'string')
        sessionId = entry.session_id;
    else if (typeof message?.sessionId === 'string')
        sessionId = message.sessionId;
    const projectPath = typeof entry.cwd === 'string' ? entry.cwd : undefined;
    if (target.sourceType === 'project-transcript' || target.sourceType === 'legacy-transcript' || target.sourceType === 'session-archive') {
        return sessionId ? { sessionId, projectPath } : null;
    }
    // Never replace malformed or conflicting ownership fields with inferred ones.
    if (entry.cwd !== undefined && (!projectPath || !isAbsolute(projectPath)))
        return null;
    if ([entry.sessionId, entry.session_id, message?.sessionId].some(id => id !== undefined && id !== sessionId))
        return null;
    if (sessionId === undefined) {
        // Only replay events omit the ID. Their t is elapsed time, not a date.
        if (target.sourceType !== 'omc-session-replay' || !target.fileSessionId)
            return null;
        if (typeof entry.event !== 'string' || !entry.event || typeof entry.agent !== 'string' || !Number.isFinite(entry.t))
            return null;
        const owner = projectPath ?? target.artifactProject;
        return owner ? { sessionId: target.fileSessionId, projectPath: owner } : null;
    }
    if (!sessionId)
        return null;
    const inferredProject = sessionId === target.fileSessionId ? target.artifactProject : undefined;
    return { sessionId, projectPath: projectPath ?? inferredProject };
}
