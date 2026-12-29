/**
 * Teleport Command - Quick worktree creation for development
 *
 * Creates a git worktree for working on issues/PRs/features in isolation.
 * Default worktree location: ~/Workspace/omc-worktrees/
 */
import chalk from 'chalk';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync } from 'fs';
import { homedir } from 'os';
import { join, basename, isAbsolute, relative } from 'path';
import { loadConfig } from '../../config/loader.js';
import { parseRemoteUrl, getProvider } from '../../providers/index.js';
import { validateWorktreeRemovalTarget } from '../../lib/worktree-cleanup-safety.js';
import { preserveDirtyWorktree, preserveMaxBytesFromEnv, preserveModeFromEnv, } from '../../../scripts/lib/preserve-worktree.mjs';
// Default worktree root directory
const DEFAULT_WORKTREE_ROOT = join(homedir(), 'Workspace', 'omc-worktrees');
const PACKAGE_JSON_NAME = 'package.json';
const PACKAGE_MANAGER_LOCKFILES = {
    pnpm: 'pnpm-lock.yaml',
    yarn: 'yarn.lock',
    npm: 'package-lock.json',
};
function readPackageJsonText(directory) {
    try {
        return readFileSync(join(directory, PACKAGE_JSON_NAME), 'utf-8');
    }
    catch {
        return null;
    }
}
function detectPackageManager(parentRepoRoot, worktreePath) {
    for (const [manager, lockfile] of Object.entries(PACKAGE_MANAGER_LOCKFILES)) {
        if (existsSync(join(worktreePath, lockfile)) || existsSync(join(parentRepoRoot, lockfile))) {
            return manager;
        }
    }
    for (const directory of [worktreePath, parentRepoRoot]) {
        const packageJsonText = readPackageJsonText(directory);
        if (!packageJsonText)
            continue;
        try {
            const parsed = JSON.parse(packageJsonText);
            const packageManager = parsed.packageManager?.split('@')[0];
            if (packageManager === 'pnpm' || packageManager === 'yarn' || packageManager === 'npm') {
                return packageManager;
            }
        }
        catch {
            // Ignore and fall back to npm.
        }
    }
    return 'npm';
}
function symlinkNodeModules(parentRepoRoot, worktreePath) {
    const sourceNodeModules = join(parentRepoRoot, 'node_modules');
    const targetNodeModules = join(worktreePath, 'node_modules');
    if (!existsSync(sourceNodeModules) || existsSync(targetNodeModules)) {
        return false;
    }
    symlinkSync(sourceNodeModules, targetNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
}
function installDependencies(worktreePath, packageManager) {
    const argsByManager = {
        npm: ['install'],
        pnpm: ['install'],
        yarn: ['install'],
    };
    execFileSync(packageManager, argsByManager[packageManager], {
        cwd: worktreePath,
        stdio: 'inherit',
    });
}
function warnTeleportDependencyFallback(message, json) {
    if (json)
        return;
    console.warn(chalk.yellow(message));
}
function bootstrapTeleportDependencies(parentRepoRoot, worktreePath, options) {
    const worktreePackageJson = readPackageJsonText(worktreePath);
    // No package.json at the worktree root (for example a Python, Go or Rust repository):
    // there is nothing to install or link. One that exists but cannot be read still installs.
    if (worktreePackageJson === null && !existsSync(join(worktreePath, PACKAGE_JSON_NAME))) {
        return { mode: 'none' };
    }
    const packageManager = detectPackageManager(parentRepoRoot, worktreePath);
    if (!options.symlinkNodeModules) {
        installDependencies(worktreePath, packageManager);
        return { mode: 'install', packageManager };
    }
    const parentPackageJson = readPackageJsonText(parentRepoRoot);
    if (!parentPackageJson || !worktreePackageJson) {
        warnTeleportDependencyFallback('Warning: could not read package.json for teleport dependency reuse; running full install instead.', options.json);
        installDependencies(worktreePath, packageManager);
        return { mode: 'install', packageManager };
    }
    if (parentPackageJson !== worktreePackageJson) {
        warnTeleportDependencyFallback('Warning: worktree package.json differs from parent repo; running full install instead of symlinking node_modules.', options.json);
        installDependencies(worktreePath, packageManager);
        return { mode: 'install', packageManager };
    }
    if (symlinkNodeModules(parentRepoRoot, worktreePath)) {
        return { mode: 'symlink', packageManager };
    }
    warnTeleportDependencyFallback('Warning: parent node_modules is unavailable for teleport symlink reuse; running full install instead.', options.json);
    installDependencies(worktreePath, packageManager);
    return { mode: 'install', packageManager };
}
/**
 * Parse a reference string into components
 * Supports: omc#123, owner/repo#123, #123, URLs, feature names
 */
function parseRef(ref) {
    // GitHub PR URL: github.com/owner/repo/pull/N
    // Provider URLs may carry a trailing slash, a sub-page (/files, /diffs), or a .diff/.patch suffix.
    const ghPrUrlMatch = ref.match(/^https?:\/\/[^/]*github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\.(?:diff|patch))?(?:\/[^?#]*)?(?:[?#].*)?$/);
    if (ghPrUrlMatch) {
        return {
            type: 'pr',
            owner: ghPrUrlMatch[1],
            repo: ghPrUrlMatch[2],
            number: parseInt(ghPrUrlMatch[3], 10),
            provider: 'github',
        };
    }
    // GitHub Issue URL: github.com/owner/repo/issues/N
    const ghIssueUrlMatch = ref.match(/^https?:\/\/[^/]*github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
    if (ghIssueUrlMatch) {
        return {
            type: 'issue',
            owner: ghIssueUrlMatch[1],
            repo: ghIssueUrlMatch[2],
            number: parseInt(ghIssueUrlMatch[3], 10),
            provider: 'github',
        };
    }
    // GitLab MR URL: gitlab.*/namespace/-/merge_requests/N (supports nested groups and self-hosted)
    const glMrUrlMatch = ref.match(/^https?:\/\/[^/]*gitlab[^/]*\/(.+)\/-\/merge_requests\/(\d+)(?:\.(?:diff|patch))?(?:\/[^?#]*)?(?:[?#].*)?$/);
    if (glMrUrlMatch) {
        const namespaceParts = glMrUrlMatch[1].split('/');
        const repo = namespaceParts.pop();
        const owner = namespaceParts.join('/');
        return {
            type: 'pr',
            owner,
            repo,
            number: parseInt(glMrUrlMatch[2], 10),
            provider: 'gitlab',
        };
    }
    // GitLab Issue URL: gitlab.*/namespace/-/issues/N (supports nested groups and self-hosted)
    const glIssueUrlMatch = ref.match(/^https?:\/\/[^/]*gitlab[^/]*\/(.+)\/-\/issues\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
    if (glIssueUrlMatch) {
        const namespaceParts = glIssueUrlMatch[1].split('/');
        const repo = namespaceParts.pop();
        const owner = namespaceParts.join('/');
        return {
            type: 'issue',
            owner,
            repo,
            number: parseInt(glIssueUrlMatch[2], 10),
            provider: 'gitlab',
        };
    }
    // Bitbucket PR URL: bitbucket.org/workspace/repo/pull-requests/N
    const bbPrUrlMatch = ref.match(/^https?:\/\/[^/]*bitbucket\.org\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
    if (bbPrUrlMatch) {
        return {
            type: 'pr',
            owner: bbPrUrlMatch[1],
            repo: bbPrUrlMatch[2],
            number: parseInt(bbPrUrlMatch[3], 10),
            provider: 'bitbucket',
        };
    }
    // Bitbucket Issue URL: bitbucket.org/workspace/repo/issues/N
    const bbIssueUrlMatch = ref.match(/^https?:\/\/[^/]*bitbucket\.org\/([^/]+)\/([^/]+)\/issues\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
    if (bbIssueUrlMatch) {
        return {
            type: 'issue',
            owner: bbIssueUrlMatch[1],
            repo: bbIssueUrlMatch[2],
            number: parseInt(bbIssueUrlMatch[3], 10),
            provider: 'bitbucket',
        };
    }
    // Azure DevOps PR URL: dev.azure.com/org/project/_git/repo/pullrequest/N
    const azPrUrlMatch = ref.match(/^https?:\/\/[^/]*dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
    if (azPrUrlMatch) {
        return {
            type: 'pr',
            owner: `${azPrUrlMatch[1]}/${azPrUrlMatch[2]}`,
            repo: azPrUrlMatch[3],
            number: parseInt(azPrUrlMatch[4], 10),
            provider: 'azure-devops',
        };
    }
    // Azure DevOps legacy: https://{org}.visualstudio.com/{project}/_git/{repo}/pullrequest/{id}
    const azureLegacyPrMatch = ref.match(/^https?:\/\/([^.]+)\.visualstudio\.com\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)/i);
    if (azureLegacyPrMatch) {
        return {
            type: 'pr',
            provider: 'azure-devops',
            owner: `${azureLegacyPrMatch[1]}/${azureLegacyPrMatch[2]}`,
            repo: azureLegacyPrMatch[3],
            number: parseInt(azureLegacyPrMatch[4], 10),
        };
    }
    // owner/repo!123 format (GitLab MR shorthand, supports nested groups)
    const gitlabShorthand = ref.match(/^(.+?)\/([^!/]+)!(\d+)$/);
    if (gitlabShorthand) {
        return {
            type: 'pr',
            owner: gitlabShorthand[1],
            repo: gitlabShorthand[2],
            number: parseInt(gitlabShorthand[3], 10),
            provider: 'gitlab',
        };
    }
    // owner/repo#123 format (provider-agnostic, supports nested groups)
    const fullRefMatch = ref.match(/^(.+)\/([^/#]+)#(\d+)$/);
    if (fullRefMatch) {
        return {
            type: 'issue', // Will be refined by provider CLI
            owner: fullRefMatch[1],
            repo: fullRefMatch[2],
            number: parseInt(fullRefMatch[3], 10),
        };
    }
    // alias#123 format (e.g., omc#123)
    const aliasMatch = ref.match(/^([a-zA-Z][a-zA-Z0-9_-]*)#(\d+)$/);
    if (aliasMatch) {
        return {
            type: 'issue',
            name: aliasMatch[1], // Alias to resolve
            number: parseInt(aliasMatch[2], 10),
        };
    }
    // #123 format (current repo)
    const numberMatch = ref.match(/^#?(\d+)$/);
    if (numberMatch) {
        return {
            type: 'issue',
            number: parseInt(numberMatch[1], 10),
        };
    }
    // Feature name (anything else)
    return {
        type: 'feature',
        name: ref,
    };
}
/**
 * Sanitize a string for use in branch/directory names
 */
function sanitize(str, maxLen = 30) {
    return str
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, maxLen);
}
/**
 * Get current git repo info
 */
function getCurrentRepo(cwd) {
    try {
        const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
            cwd,
            encoding: 'utf-8',
            timeout: 5000,
            windowsHide: true,
        }).trim();
        const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
            cwd,
            encoding: 'utf-8',
            timeout: 5000,
            windowsHide: true,
        }).trim();
        const parsed = parseRemoteUrl(remoteUrl);
        if (parsed) {
            return { owner: parsed.owner, repo: parsed.repo, root, provider: parsed.provider };
        }
    }
    catch {
        // Not in a git repo or no origin
    }
    return null;
}
/**
 * Fetch issue/PR info via provider abstraction
 */
async function fetchProviderInfo(type, number, provider, owner, repo) {
    if (type === 'pr') {
        const pr = await provider.viewPR(number, owner, repo);
        return pr ? { title: pr.title, branch: pr.headBranch } : null;
    }
    const issue = await provider.viewIssue(number, owner, repo);
    return issue ? { title: issue.title } : null;
}
function githubReviewRemote(target, remotes) {
    let prefix = 'https://github.com/';
    for (const line of remotes.split(/\r?\n/)) {
        const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)(?:\s|$)/);
        if (!match)
            continue;
        const [, name, url] = match;
        const parsed = parseRemoteUrl(url);
        if (parsed?.provider !== 'github')
            continue;
        if (`${parsed.owner}/${parsed.repo}`.toLowerCase() === target.toLowerCase())
            return name;
        // Reuse origin's SSH transport for an unconfigured fork, never its HTTPS credentials.
        if (name === 'origin') {
            prefix = url.match(/^(?:git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/)/i)?.[0] ?? prefix;
        }
    }
    return `${prefix}${target}.git`;
}
/**
 * Create a git worktree
 */
function createWorktree(repoRoot, worktreePath, branchName, baseBranch, review) {
    try {
        // Ensure worktree parent directory exists
        const parentDir = join(worktreePath, '..');
        if (!existsSync(parentDir)) {
            mkdirSync(parentDir, { recursive: true });
        }
        // Check if worktree already exists
        if (existsSync(worktreePath)) {
            return { success: false, error: `Worktree already exists at ${worktreePath}` };
        }
        if (review) {
            const gitOptions = { cwd: repoRoot, stdio: 'pipe', encoding: 'utf-8', windowsHide: true };
            const remoteOptions = { ...gitOptions, timeout: 30000 };
            const remote = review.isOrigin ? 'origin'
                : githubReviewRemote(review.target, execFileSync('git', ['remote', '-v'], gitOptions));
            const ref = `refs/pull/${review.number}/head`;
            // Git can also match a branch ending in the requested ref name.
            const refs = execFileSync('git', ['ls-remote', '--refs', '--', remote, ref], remoteOptions);
            const head = refs.split(/\r?\n/).map(line => line.split('\t')).find(([, name]) => name === ref)?.[0];
            if (!head || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) {
                throw new Error(`Could not resolve ${ref} to a full commit ID`);
            }
            execFileSync('git', [
                'fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--', remote, head,
            ], remoteOptions);
            if (execFileSync('git', ['rev-parse', '--verify', `${head}^{commit}`], gitOptions).trim() !== head) {
                throw new Error(`${ref} does not point to a commit`);
            }
            // -b refuses an existing branch, even when it could be fast-forwarded.
            execFileSync('git', ['worktree', 'add', '-b', branchName, '--', worktreePath, head], gitOptions);
            const actual = execFileSync('git', ['-C', worktreePath, 'rev-parse', '--verify', 'HEAD'], gitOptions).trim();
            if (actual !== head) {
                throw new Error(`Expected worktree HEAD ${head}, got ${actual}`);
            }
            return { success: true };
        }
        // Fetch latest from origin
        execFileSync('git', ['fetch', 'origin', baseBranch], {
            cwd: repoRoot,
            stdio: 'pipe',
            windowsHide: true,
        });
        // Create branch from base if it doesn't exist
        try {
            execFileSync('git', ['branch', branchName, `origin/${baseBranch}`], {
                cwd: repoRoot,
                stdio: 'pipe',
                windowsHide: true,
            });
        }
        catch {
            // Branch might already exist, that's OK
        }
        // Create the worktree
        execFileSync('git', ['worktree', 'add', worktreePath, branchName], {
            cwd: repoRoot,
            stdio: 'pipe',
            windowsHide: true,
        });
        return { success: true };
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const error = review ? `Could not check out GitHub PR #${review.number} from ${review.target}: ${message}` : message;
        return { success: false, error };
    }
}
/**
 * Main teleport command
 */
export async function teleportCommand(ref, options) {
    const parsed = parseRef(ref);
    const baseBranch = options.base || 'main';
    const worktreeRoot = options.worktreePath || DEFAULT_WORKTREE_ROOT;
    // Get current repo info
    const currentRepo = getCurrentRepo(options.cwd);
    if (!currentRepo) {
        const error = 'Not in a git repository. Run this command from within a git repo.';
        if (!options.json) {
            console.error(chalk.red(error));
        }
        return { success: false, error };
    }
    const { owner, repo, root: repoRoot } = currentRepo;
    const repoName = basename(repoRoot);
    const config = loadConfig();
    const shouldSymlinkNodeModules = config.teleport?.symlinkNodeModules ?? true;
    // Use provider from parsed ref if available, otherwise fall back to current repo
    const effectiveProviderName = parsed.provider || currentRepo.provider;
    const provider = getProvider(effectiveProviderName);
    let branchName;
    let worktreeDirName;
    let title;
    let review;
    if (parsed.type === 'feature') {
        // Feature branch
        const safeName = sanitize(parsed.name || 'feature');
        branchName = `feat/${safeName}`;
        worktreeDirName = `feat/${repoName}-${safeName}`;
        title = parsed.name;
        if (!options.json) {
            console.log(chalk.blue(`Creating feature worktree: ${parsed.name}`));
        }
    }
    else {
        // Issue or PR
        const resolvedOwner = parsed.owner || owner;
        const resolvedRepo = parsed.repo || repo;
        if (!parsed.number) {
            const error = 'Could not parse issue/PR number from reference';
            if (!options.json) {
                console.error(chalk.red(error));
            }
            return { success: false, error };
        }
        if (!provider) {
            const error = `Could not fetch info for #${parsed.number}. Could not detect git provider.`;
            if (!options.json) {
                console.error(chalk.red(error));
            }
            return { success: false, error };
        }
        // GitLab issues and MRs have independent numbers. Only explicit GitLab refs select a type.
        const explicitType = parsed.provider === 'gitlab' ? parsed.type : undefined;
        const prInfo = explicitType === 'issue'
            ? null
            : await fetchProviderInfo('pr', parsed.number, provider, resolvedOwner, resolvedRepo);
        const issueInfo = !prInfo && explicitType !== 'pr'
            ? await fetchProviderInfo('issue', parsed.number, provider, resolvedOwner, resolvedRepo)
            : null;
        const info = prInfo || issueInfo;
        const isPR = !!prInfo;
        if (!info) {
            const cli = provider.getRequiredCLI();
            const error = `Could not fetch info for #${parsed.number} from ${provider.displayName}. ${cli ? `Make sure ${cli} CLI is installed and authenticated.` : 'Check your authentication credentials and network connection.'}`;
            if (!options.json) {
                console.error(chalk.red(error));
            }
            return { success: false, error };
        }
        title = info.title;
        const slug = sanitize(title, 20);
        if (isPR) {
            // For PRs, use the PR's branch
            branchName = info.branch || `pr-${parsed.number}-review`;
            worktreeDirName = `pr/${repoName}-${parsed.number}`;
            if (!options.json) {
                console.log(chalk.blue(`Creating PR review worktree: #${parsed.number} - ${title}`));
            }
            if (effectiveProviderName === 'github') {
                const target = `${resolvedOwner}/${resolvedRepo}`;
                const isOrigin = currentRepo.provider === 'github' && target.toLowerCase() === `${owner}/${repo}`.toLowerCase();
                review = { target, isOrigin, number: parsed.number };
            }
            else if (provider.prRefspec) {
                try {
                    const refspec = provider.prRefspec
                        .replace('{number}', String(parsed.number))
                        .replace('{branch}', branchName);
                    execFileSync('git', ['fetch', 'origin', refspec], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000, windowsHide: true });
                }
                catch {
                    // Branch might already exist
                }
            }
            else if (info.branch) {
                // For providers without prRefspec (Bitbucket, Azure, Gitea),
                // fetch the PR's head branch from origin
                try {
                    execFileSync('git', ['fetch', 'origin', `${info.branch}:${branchName}`], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000, windowsHide: true });
                }
                catch {
                    // Branch might already exist locally
                }
            }
        }
        else {
            // For issues, create a fix branch
            branchName = `fix/${parsed.number}-${slug}`;
            worktreeDirName = `issue/${repoName}-${parsed.number}`;
            if (!options.json) {
                console.log(chalk.blue(`Creating issue fix worktree: #${parsed.number} - ${title}`));
            }
        }
    }
    // Determine full worktree path
    const worktreePath = join(worktreeRoot, worktreeDirName);
    if (!options.json) {
        console.log(chalk.gray(`  Branch: ${branchName}`));
        console.log(chalk.gray(`  Path: ${worktreePath}`));
    }
    // Create the worktree
    const result = createWorktree(repoRoot, worktreePath, branchName, baseBranch, review);
    if (!result.success) {
        if (!options.json) {
            console.error(chalk.red(`Failed to create worktree: ${result.error}`));
        }
        return { success: false, error: result.error };
    }
    try {
        bootstrapTeleportDependencies(repoRoot, worktreePath, {
            json: options.json,
            symlinkNodeModules: shouldSymlinkNodeModules,
        });
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!options.json) {
            console.error(chalk.red(`Failed to bootstrap worktree dependencies: ${message}`));
        }
        return { success: false, error: message };
    }
    if (!options.json) {
        console.log('');
        console.log(chalk.green('Worktree created successfully!'));
        console.log('');
        console.log(chalk.bold('To start working:'));
        console.log(chalk.cyan(`  cd ${worktreePath}`));
        console.log('');
        if (title) {
            console.log(chalk.gray(`Title: ${title}`));
        }
    }
    if (options.json) {
        console.log(JSON.stringify({
            success: true,
            worktreePath,
            branch: branchName,
            title,
        }, null, 2));
    }
    return {
        success: true,
        worktreePath,
        branch: branchName,
    };
}
/**
 * Find worktree directories by scanning for .git files (not directories)
 */
function findWorktreeDirs(dir, maxDepth = 3, currentDepth = 0) {
    if (currentDepth >= maxDepth)
        return [];
    const results = [];
    try {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory())
                continue;
            const fullPath = join(dir, entry.name);
            try {
                const gitPath = join(fullPath, '.git');
                const stat = statSync(gitPath);
                if (stat.isFile()) {
                    results.push(fullPath);
                    continue; // Don't recurse into worktrees
                }
            }
            catch {
                // No .git file, recurse deeper
            }
            results.push(...findWorktreeDirs(fullPath, maxDepth, currentDepth + 1));
        }
    }
    catch {
        // Directory not readable
    }
    return results;
}
/**
 * List existing worktrees in the default location
 */
export async function teleportListCommand(options) {
    const worktreeRoot = DEFAULT_WORKTREE_ROOT;
    if (!existsSync(worktreeRoot)) {
        if (options.json) {
            console.log(JSON.stringify({ worktrees: [] }));
        }
        else {
            console.log(chalk.gray('No worktrees found.'));
        }
        return;
    }
    const worktreeDirs = findWorktreeDirs(worktreeRoot);
    const worktrees = worktreeDirs.map(worktreePath => {
        const relativePath = relative(worktreeRoot, worktreePath);
        let branch = 'unknown';
        try {
            branch = execFileSync('git', ['branch', '--show-current'], {
                cwd: worktreePath,
                encoding: 'utf-8',
                windowsHide: true,
            }).trim();
        }
        catch {
            // Ignore
        }
        return { path: worktreePath, relativePath, branch };
    });
    if (options.json) {
        console.log(JSON.stringify({ worktrees }, null, 2));
    }
    else {
        if (worktrees.length === 0) {
            console.log(chalk.gray('No worktrees found.'));
            return;
        }
        console.log(chalk.bold('\nOMC Worktrees:\n'));
        console.log(chalk.gray('─'.repeat(60)));
        for (const wt of worktrees) {
            console.log(`  ${chalk.cyan(wt.relativePath)}`);
            console.log(`    Branch: ${chalk.yellow(wt.branch)}`);
            console.log(`    Path: ${chalk.gray(wt.path)}`);
            console.log('');
        }
    }
}
/**
 * Remove a worktree
 * Returns 0 on success, 1 on failure.
 */
export async function teleportRemoveCommand(pathOrName, options) {
    const worktreeRoot = DEFAULT_WORKTREE_ROOT;
    // Resolve path - could be relative name or full path
    let worktreePath = pathOrName;
    if (!isAbsolute(pathOrName)) {
        worktreePath = join(worktreeRoot, pathOrName);
    }
    try {
        validateWorktreeRemovalTarget({
            candidatePath: worktreePath,
            expectedRoots: [worktreeRoot],
        });
    }
    catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const error = detail.startsWith('worktree_path_missing:')
            ? `Worktree not found: ${worktreePath}`
            : `Refusing to remove unsafe worktree path: ${detail}`;
        if (options.json) {
            console.log(JSON.stringify({ success: false, error }));
        }
        else {
            console.error(chalk.red(error));
        }
        return 1;
    }
    try {
        // Check for uncommitted changes
        if (!options.force) {
            const status = execFileSync('git', ['status', '--porcelain'], {
                cwd: worktreePath,
                encoding: 'utf-8',
                windowsHide: true,
            });
            if (status.trim()) {
                const error = 'Worktree has uncommitted changes. Use --force to remove anyway.';
                if (options.json) {
                    console.log(JSON.stringify({ success: false, error }));
                }
                else {
                    console.error(chalk.red(error));
                }
                return 1;
            }
        }
        // Find the main repo to run git worktree remove
        const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
            cwd: worktreePath,
            encoding: 'utf-8',
            windowsHide: true,
        }).trim();
        // A removable worktree reports a git-dir inside the main repo's .git/worktrees directory.
        // Main repos report .git or <repo>/.git; any other shape is unexpected and must fail closed
        // instead of deleting the target directory directly.
        const mainRepoMatch = gitDir.match(/(.+)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/);
        const mainRepo = mainRepoMatch ? mainRepoMatch[1] : null;
        if (!mainRepo) {
            throw new Error(`Refusing to remove ${worktreePath}: git directory ${JSON.stringify(gitDir)} is not a registered worktree git-dir`);
        }
        validateWorktreeRemovalTarget({
            candidatePath: worktreePath,
            expectedRoots: [worktreeRoot],
            mainRepoRoots: [mainRepo],
        });
        // A forced removal discards the changes of the worktree. With OMC_PRESERVE_DIRTY set, they are first copied into the main repository
        // (a snapshot outside the worktree), and require refuses the removal when that copy is incomplete.
        const preserveMode = preserveModeFromEnv(process.env.OMC_PRESERVE_DIRTY);
        let preserved = null;
        if (options.force && preserveMode !== 'off') {
            const snapshot = preserveDirtyWorktree(worktreePath, {
                commonDirOf: mainRepo,
                maxBytes: preserveMaxBytesFromEnv(process.env.OMC_PRESERVE_MAX_BYTES),
            });
            if (preserveMode === 'require' && !snapshot.snapshotComplete) {
                throw new Error(`Refusing to remove ${worktreePath}: its snapshot is incomplete (${snapshot.incompleteReasons.join(', ')})`);
            }
            preserved = snapshot.path;
        }
        const args = options.force
            ? ['worktree', 'remove', '--force', worktreePath]
            : ['worktree', 'remove', worktreePath];
        execFileSync('git', args, {
            cwd: mainRepo,
            stdio: 'pipe',
            windowsHide: true,
        });
        if (options.json) {
            console.log(JSON.stringify(preserveMode === 'off'
                ? { success: true, removed: worktreePath }
                : { success: true, removed: worktreePath, preserved }));
        }
        else {
            console.log(chalk.green(`Removed worktree: ${worktreePath}`));
            if (preserved !== null)
                console.log(chalk.green(`Preserved changes at: ${preserved}`));
        }
        return 0;
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (options.json) {
            console.log(JSON.stringify({ success: false, error: message }));
        }
        else {
            console.error(chalk.red(`Failed to remove worktree: ${message}`));
        }
        return 1;
    }
}
