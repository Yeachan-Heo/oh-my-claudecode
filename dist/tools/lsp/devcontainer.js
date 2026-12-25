import { execFile } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { resolve, join, relative, sep, dirname, parse, basename, isAbsolute } from 'path';
import { posix } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseJsonc } from '../../utils/jsonc.js';
const DEVCONTAINER_PRIMARY_CONFIG_PATH = ['.devcontainer', 'devcontainer.json'];
const DEVCONTAINER_DOTFILE_NAME = '.devcontainer.json';
const DEVCONTAINER_CONFIG_DIR = '.devcontainer';
const DEVCONTAINER_LOCAL_FOLDER_LABELS = [
    'devcontainer.local_folder',
    'vsch.local.folder'
];
const DEVCONTAINER_CONFIG_FILE_LABELS = [
    'devcontainer.config_file',
    'vsch.config.file'
];
export const DEVCONTAINER_DOCKER_TIMEOUT_MS = 5000;
export const DEVCONTAINER_DOCKER_INSPECT_CONCURRENCY = 4;
export async function resolveDevContainerContext(workspaceRoot) {
    const hostWorkspaceRoot = resolve(workspaceRoot);
    const configFilePath = resolveDevContainerConfigPath(hostWorkspaceRoot);
    const config = readDevContainerConfig(configFilePath);
    const overrideContainerId = process.env.OMC_LSP_CONTAINER_ID?.trim();
    if (overrideContainerId) {
        return buildContextFromContainer(overrideContainerId, hostWorkspaceRoot, configFilePath, config);
    }
    const containerIds = await listRunningContainerIds();
    if (containerIds.length === 0) {
        return null;
    }
    let bestMatch = null;
    const inspections = await inspectContainers(containerIds);
    for (const inspect of inspections) {
        if (!inspect) {
            continue;
        }
        const score = scoreContainerMatch(inspect, hostWorkspaceRoot, configFilePath);
        if (score <= 0) {
            continue;
        }
        const context = buildContextFromInspect(inspect, hostWorkspaceRoot, configFilePath, config);
        if (!context) {
            continue;
        }
        if (!bestMatch || score > bestMatch.score) {
            bestMatch = { score, context };
        }
    }
    return bestMatch?.context ?? null;
}
// path.relative() can return an absolute path, for example across two drives on Windows.
export function isOutsideWorkspace(relativePath) {
    return relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
}
export function hostPathToContainerPath(filePath, context) {
    if (!context) {
        return resolve(filePath);
    }
    const resolvedPath = resolve(filePath);
    const relativePath = relative(context.hostWorkspaceRoot, resolvedPath);
    if (relativePath === '') {
        return context.containerWorkspaceRoot;
    }
    if (isOutsideWorkspace(relativePath)) {
        return resolvedPath;
    }
    const posixRelativePath = relativePath.split(sep).join('/');
    return posix.join(context.containerWorkspaceRoot, posixRelativePath);
}
export function containerPathToHostPath(filePath, context) {
    if (!context) {
        return resolve(filePath);
    }
    const normalizedContainerPath = normalizeContainerPath(filePath);
    const relativePath = posix.relative(context.containerWorkspaceRoot, normalizedContainerPath);
    if (relativePath === '') {
        return context.hostWorkspaceRoot;
    }
    if (relativePath === '..' || relativePath.startsWith('../')) {
        return normalizedContainerPath;
    }
    return resolve(context.hostWorkspaceRoot, ...relativePath.split('/'));
}
export function hostUriToContainerUri(uri, context) {
    if (!context || !uri.startsWith('file://')) {
        return uri;
    }
    return containerPathToFileUri(hostPathToContainerPath(fileURLToPath(uri), context));
}
export function containerUriToHostUri(uri, context) {
    if (!context || !uri.startsWith('file://')) {
        return uri;
    }
    const containerPath = containerFileUriToPath(uri);
    if (containerPath === null) {
        return uri;
    }
    const hostPath = containerPathToHostPath(containerPath, context);
    // A path outside the workspace mount has no host equivalent.
    return hostPath === containerPath ? uri : pathToFileURL(hostPath).href;
}
function resolveDevContainerConfigPath(workspaceRoot) {
    let dir = workspaceRoot;
    while (true) {
        const configFilePath = resolveDevContainerConfigPathAt(dir);
        if (configFilePath) {
            return configFilePath;
        }
        const parsed = parse(dir);
        if (parsed.root === dir) {
            return undefined;
        }
        dir = dirname(dir);
    }
}
function resolveDevContainerConfigPathAt(dir) {
    const primaryConfigPath = join(dir, ...DEVCONTAINER_PRIMARY_CONFIG_PATH);
    if (existsSync(primaryConfigPath)) {
        return primaryConfigPath;
    }
    const dotfileConfigPath = join(dir, DEVCONTAINER_DOTFILE_NAME);
    if (existsSync(dotfileConfigPath)) {
        return dotfileConfigPath;
    }
    const devcontainerDir = join(dir, DEVCONTAINER_CONFIG_DIR);
    if (!existsSync(devcontainerDir)) {
        return undefined;
    }
    try {
        const nestedConfigPaths = readdirSync(devcontainerDir, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => join(devcontainerDir, entry.name, 'devcontainer.json'))
            .filter(existsSync)
            .sort((left, right) => left.localeCompare(right));
        return nestedConfigPaths[0];
    }
    catch (error) {
        // A regular file named .devcontainer is not a config directory. Other read
        // errors must surface, or discovery would silently pick a parent's config.
        if (error.code === 'ENOTDIR')
            return undefined;
        throw error;
    }
}
function deriveHostDevContainerRoot(configFilePath) {
    const resolvedConfigPath = resolve(configFilePath);
    if (basename(resolvedConfigPath) === DEVCONTAINER_DOTFILE_NAME) {
        return dirname(resolvedConfigPath);
    }
    const configParentDir = dirname(resolvedConfigPath);
    if (basename(configParentDir) === DEVCONTAINER_CONFIG_DIR) {
        return dirname(configParentDir);
    }
    const configGrandparentDir = dirname(configParentDir);
    if (basename(configGrandparentDir) === DEVCONTAINER_CONFIG_DIR) {
        return dirname(configGrandparentDir);
    }
    return dirname(configParentDir);
}
function readDevContainerConfig(configFilePath) {
    if (!configFilePath || !existsSync(configFilePath)) {
        return null;
    }
    try {
        const parsed = parseJsonc(readFileSync(configFilePath, 'utf-8'));
        return typeof parsed === 'object' && parsed !== null ? parsed : null;
    }
    catch {
        return null;
    }
}
async function listRunningContainerIds() {
    const stdout = await runDocker(['ps', '-q']);
    if (stdout === null) {
        return [];
    }
    return stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
}
async function inspectContainers(containerIds) {
    const inspections = new Array(containerIds.length).fill(null);
    let nextIndex = 0;
    const workerCount = Math.min(DEVCONTAINER_DOCKER_INSPECT_CONCURRENCY, containerIds.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
            const index = nextIndex++;
            if (index >= containerIds.length)
                return;
            inspections[index] = await inspectContainer(containerIds[index]);
        }
    });
    await Promise.all(workers);
    return inspections;
}
async function inspectContainer(containerId) {
    const stdout = await runDocker(['inspect', containerId]);
    if (stdout === null) {
        return null;
    }
    try {
        const parsed = JSON.parse(stdout);
        const inspect = parsed[0];
        if (!inspect?.Id || inspect.State?.Running === false) {
            return null;
        }
        return inspect;
    }
    catch {
        return null;
    }
}
async function buildContextFromContainer(containerId, hostWorkspaceRoot, configFilePath, config) {
    const inspect = await inspectContainer(containerId);
    if (!inspect) {
        return null;
    }
    return buildContextFromInspect(inspect, hostWorkspaceRoot, configFilePath, config);
}
function buildContextFromInspect(inspect, hostWorkspaceRoot, configFilePath, config) {
    const containerWorkspaceRoot = deriveContainerWorkspaceRoot(inspect, hostWorkspaceRoot, config?.workspaceFolder);
    if (!containerWorkspaceRoot || !inspect.Id) {
        return null;
    }
    return {
        containerId: inspect.Id,
        hostWorkspaceRoot,
        containerWorkspaceRoot,
        configFilePath
    };
}
function deriveContainerWorkspaceRoot(inspect, hostWorkspaceRoot, workspaceFolder) {
    const mounts = Array.isArray(inspect.Mounts) ? inspect.Mounts : [];
    let bestMountMatch = null;
    for (const mount of mounts) {
        const source = mount.Source ? resolve(mount.Source) : '';
        const destination = mount.Destination ? normalizeContainerPath(mount.Destination) : '';
        if (!source || !destination) {
            continue;
        }
        if (source === hostWorkspaceRoot) {
            return destination;
        }
        const relativePath = relative(source, hostWorkspaceRoot);
        if (relativePath === '' || isOutsideWorkspace(relativePath)) {
            continue;
        }
        if (!bestMountMatch || source.length > bestMountMatch.sourceLength) {
            bestMountMatch = {
                sourceLength: source.length,
                destination: posix.join(destination, relativePath.split(sep).join('/'))
            };
        }
    }
    if (bestMountMatch) {
        return bestMountMatch.destination;
    }
    return workspaceFolder ? normalizeContainerPath(workspaceFolder) : null;
}
function scoreContainerMatch(inspect, hostWorkspaceRoot, configFilePath) {
    const labels = inspect.Config?.Labels ?? {};
    let score = 0;
    let hasDevContainerLabelMatch = false;
    const expectedLocalFolder = configFilePath
        ? deriveHostDevContainerRoot(configFilePath)
        : resolve(hostWorkspaceRoot);
    for (const label of DEVCONTAINER_LOCAL_FOLDER_LABELS) {
        if (labels[label] && isSameHostPath(labels[label], expectedLocalFolder)) {
            score += 4;
            hasDevContainerLabelMatch = true;
        }
    }
    if (configFilePath) {
        for (const label of DEVCONTAINER_CONFIG_FILE_LABELS) {
            if (labels[label] && isSameHostPath(labels[label], configFilePath)) {
                score += 3;
                hasDevContainerLabelMatch = true;
            }
        }
    }
    const mappedWorkspaceRoot = deriveContainerWorkspaceRoot(inspect, hostWorkspaceRoot);
    if (mappedWorkspaceRoot && (Boolean(configFilePath) || hasDevContainerLabelMatch)) {
        score += 1;
    }
    return score;
}
// The devcontainer CLI lowercases the drive letter in its labels on Windows,
// and path.relative() ignores case there.
function isSameHostPath(left, right) {
    return relative(resolve(left), resolve(right)) === '';
}
function normalizeContainerPath(filePath) {
    return posix.normalize(filePath.replace(/\\/g, '/'));
}
function containerPathToFileUri(filePath) {
    const normalizedPath = normalizeContainerPath(filePath);
    const encodedPath = normalizedPath
        .split('/')
        .map(segment => encodeURIComponent(segment))
        .join('/');
    return `file://${encodedPath.startsWith('/') ? encodedPath : `/${encodedPath}`}`;
}
// fileURLToPath() applies host rules, and on Windows it rejects a POSIX
// container path for having no drive letter.
function containerFileUriToPath(uri) {
    try {
        const { hostname, pathname } = new URL(uri);
        // A decoded %2F or %5C would read as a path separator and name a different file.
        // A host other than localhost names a file on another machine.
        return hostname !== '' || /%(2f|5c)/i.test(pathname) ? null : normalizeContainerPath(decodeURIComponent(pathname));
    }
    catch {
        return null;
    }
}
function runDocker(args) {
    return new Promise((resolve) => {
        let settled = false;
        let child;
        const timer = {};
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            if (timer.handle)
                clearTimeout(timer.handle);
            resolve(value);
        };
        try {
            child = execFile('docker', args, {
                encoding: 'utf8',
                maxBuffer: 10 * 1024 * 1024,
                windowsHide: true
            }, (error, stdout) => {
                finish(error ? null : stdout);
            });
        }
        catch {
            finish(null);
            return;
        }
        if (settled)
            return;
        timer.handle = setTimeout(() => {
            try {
                child?.kill();
            }
            finally {
                finish(null);
            }
        }, DEVCONTAINER_DOCKER_TIMEOUT_MS);
        if (typeof timer.handle === 'object' && 'unref' in timer.handle) {
            timer.handle.unref();
        }
    });
}
