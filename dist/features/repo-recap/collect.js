/**
 * Repository recap facts for `omc repo-recap collect` and the repo-recap skill.
 *
 * Reads open PRs, open issues, recent releases and recently merged PRs through
 * the gh CLI (read-only) and classifies open PRs. Rendering to Markdown is the
 * skill's job; this module reports facts and classes only.
 *
 * Size bands, the review and problem thresholds, the 50% file-overlap rule and
 * the three-PR cluster rule are ported from rtk's repo-recap skill
 * (`.claude/skills/repo-recap/SKILL.md`, Apache-2.0).
 */
import { spawnSync } from 'child_process';
const OPEN_PR_LIMIT = 50;
const MERGED_PR_LIMIT = 10;
const MERGED_PR_FETCH_LIMIT = 100;
const ISSUE_LIMIT = 50;
const RELEASE_LIMIT = 5;
const GH_TIMEOUT_MS = 60_000;
const GH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const LARGE_ADDITIONS = 1000;
const MAX_CHANGED_FILES = 10;
const OVERLAP_SHARE = 0.5;
const CLUSTER_MIN_PRS = 3;
export const defaultGhRunner = (args, cwd) => {
    const result = spawnSync('gh', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GH_MAX_BUFFER_BYTES,
    });
    return {
        status: result.status ?? null,
        stdout: result.stdout ?? '',
        stderr: result.error ? result.error.message : (result.stderr ?? ''),
    };
};
/** XS <50, S 50-199, M 200-499, L 500-1000, XL >1000 additions. */
export function prSizeLabel(additions) {
    if (additions < 50)
        return 'XS';
    if (additions < 200)
        return 'S';
    if (additions < 500)
        return 'M';
    if (additions <= LARGE_ADDITIONS)
        return 'L';
    return 'XL';
}
/**
 * Classifies open PRs. `own` PRs are those by an own author; every other PR is
 * `problematic` when it breaks a limit, requests changes or overlaps another
 * open PR, and `reviewable` otherwise. Input order is kept.
 */
export function classifyPrs(prs, ownAuthors) {
    const fileSets = prs.map((pr) => new Set(pr.files));
    const overlaps = prs.map(() => []);
    for (let i = 0; i < prs.length; i++) {
        for (let j = i + 1; j < prs.length; j++) {
            const smaller = Math.min(fileSets[i].size, fileSets[j].size);
            if (smaller === 0)
                continue;
            let common = 0;
            for (const file of fileSets[i])
                if (fileSets[j].has(file))
                    common++;
            if (common / smaller > OVERLAP_SHARE) {
                overlaps[i].push(prs[j].number);
                overlaps[j].push(prs[i].number);
            }
        }
    }
    const classified = prs.map((pr, i) => {
        const problems = [];
        if (pr.additions > LARGE_ADDITIONS)
            problems.push(`too large (+${pr.additions})`);
        if (pr.changedFiles > MAX_CHANGED_FILES)
            problems.push(`too many files (${pr.changedFiles})`);
        if (pr.reviewDecision === 'CHANGES_REQUESTED')
            problems.push('changes requested');
        if (overlaps[i].length > 0)
            problems.push(`overlaps ${overlaps[i].map((n) => `#${n}`).join(', ')}`);
        // A PR whose author is an empty login (a deleted account) is never own.
        const category = pr.author !== '' && ownAuthors.has(pr.author)
            ? 'own'
            : problems.length > 0 ? 'problematic' : 'reviewable';
        const { files: _files, ...rest } = pr;
        return { ...rest, size: prSizeLabel(pr.additions), category, problems, overlaps: overlaps[i] };
    });
    const byAuthor = new Map();
    for (const pr of classified) {
        if (pr.author === '')
            continue;
        const list = byAuthor.get(pr.author) ?? [];
        list.push(pr);
        byAuthor.set(pr.author, list);
    }
    const clusters = [...byAuthor.entries()]
        .filter(([, list]) => list.length >= CLUSTER_MIN_PRS)
        .map(([author, list]) => ({
        author,
        count: list.length,
        numbers: [...list].sort((a, b) => a.additions - b.additions).map((p) => p.number),
    }))
        .sort((a, b) => b.count - a.count || a.author.localeCompare(b.author));
    return { prs: classified, clusters };
}
class RecapError extends Error {
}
/** Reads the recap through gh. Any failed or unparsable call stops the run with its reason. */
export function collectRepoRecap(options, runner = defaultGhRunner) {
    try {
        return { ok: true, data: readRecap(options, runner) };
    }
    catch (error) {
        if (error instanceof RecapError)
            return { ok: false, reason: error.message };
        throw error;
    }
}
function readRecap(options, runner) {
    const run = (args) => runner(args, options.cwd);
    const view = run(['repo', 'view', ...(options.repo ? [options.repo] : []), '--json', 'nameWithOwner,url,hasIssuesEnabled']);
    if (view.status !== 0) {
        throw new RecapError(`cannot read repo view; run "gh auth login" if you are not logged in:\n${view.stderr.trim().slice(0, 400)}`);
    }
    const { repo, hasIssues } = parseRepo(view.stdout);
    const host = hostOf(repo.url);
    const scope = ['--repo', `${host}/${repo.nameWithOwner}`];
    const rawOpenPrs = parseArray(must(run(['pr', 'list', '--state', 'open', '--limit', String(OPEN_PR_LIMIT), '--json', 'number,title,author,createdAt,url,additions,changedFiles,reviewDecision,isDraft,files', ...scope]), 'pr list'), 'pr list');
    const rawIssues = hasIssues
        ? parseArray(must(run(['issue', 'list', '--state', 'open', '--limit', String(ISSUE_LIMIT), '--json', 'number,title,author,createdAt,url,labels,assignees', ...scope]), 'issue list'), 'issue list')
        : [];
    const releases = parseArray(must(run(['release', 'list', '--exclude-drafts', '--limit', String(RELEASE_LIMIT), '--json', 'tagName,name,publishedAt,isPrerelease', ...scope]), 'release list'), 'release list').map((raw) => ({ tagName: raw.tagName, name: raw.name, publishedAt: raw.publishedAt, isPrerelease: raw.isPrerelease }));
    const mergedRaw = parseArray(must(run(['pr', 'list', '--state', 'merged', '--search', 'sort:updated-desc', '--limit', String(MERGED_PR_FETCH_LIMIT), '--json', 'number,title,author,mergedAt,url', ...scope]), 'merged pr list'), 'merged pr list');
    // gh orders the fetch by update time, so the recent merges are picked from it and then ordered by merge date.
    const mergedPullRequests = mergedRaw.map(toMergedPr).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).slice(0, MERGED_PR_LIMIT);
    const collaborators = run(['api', `repos/${repo.nameWithOwner}/collaborators`, '--hostname', host, '--paginate', '--jq', '.[].login']);
    const ownAuthors = collaborators.status === 0
        ? { source: 'collaborators', logins: lines(collaborators.stdout) }
        : {
            source: 'merged-authors',
            logins: [...new Set(mergedPullRequests.map((pr) => pr.author).filter((login) => login !== ''))],
            note: `collaborators unavailable (${firstLine(collaborators.stderr)}); own PRs are authors of recently merged PRs`,
        };
    const openPrs = rawOpenPrs.map((raw) => {
        const pr = toOpenPr(raw);
        if (raw.changedFiles <= pr.files.length)
            return pr;
        // gh returns at most 100 files per PR: the rest come from the REST files endpoint.
        const listing = run(['api', `repos/${repo.nameWithOwner}/pulls/${raw.number}/files`, '--hostname', host, '--paginate', '--jq', '.[].filename']);
        return { ...pr, files: lines(must(listing, `files of PR #${raw.number}`)) };
    });
    return {
        repo,
        pullRequests: classifyPrs(openPrs, new Set(ownAuthors.logins)),
        issues: rawIssues.map(toIssue),
        ...(hasIssues ? {} : { issuesDisabled: true }),
        releases,
        mergedPullRequests,
        ownAuthors,
        truncated: {
            openPullRequests: rawOpenPrs.length >= OPEN_PR_LIMIT,
            openIssues: rawIssues.length >= ISSUE_LIMIT,
        },
    };
}
function toOpenPr(raw) {
    return {
        number: raw.number,
        title: raw.title,
        author: raw.author?.login ?? '',
        createdAt: raw.createdAt,
        url: raw.url,
        additions: raw.additions,
        changedFiles: raw.changedFiles,
        reviewDecision: raw.reviewDecision || null,
        isDraft: raw.isDraft,
        files: (raw.files ?? []).map((file) => file.path),
    };
}
function toIssue(raw) {
    return {
        number: raw.number,
        title: raw.title,
        author: raw.author?.login ?? '',
        createdAt: raw.createdAt,
        url: raw.url,
        labels: (raw.labels ?? []).map((label) => label.name),
        assignees: (raw.assignees ?? []).map((assignee) => assignee.login ?? '').filter((login) => login !== ''),
    };
}
function toMergedPr(raw) {
    return { number: raw.number, title: raw.title, author: raw.author?.login ?? '', mergedAt: raw.mergedAt, url: raw.url };
}
function must(result, what) {
    if (result.status !== 0) {
        throw new RecapError(`cannot read ${what}:\n${result.stderr.trim().slice(0, 400)}`);
    }
    return result.stdout;
}
function parseJson(stdout, what) {
    try {
        return JSON.parse(stdout);
    }
    catch {
        throw new RecapError(`cannot parse gh ${what} output`);
    }
}
function parseArray(stdout, what) {
    const value = parseJson(stdout, what);
    if (!Array.isArray(value))
        throw new RecapError(`cannot parse gh ${what} output`);
    return value;
}
function parseRepo(stdout) {
    const value = parseJson(stdout, 'repo view');
    if (!value || typeof value.nameWithOwner !== 'string' || typeof value.url !== 'string') {
        throw new RecapError('cannot parse gh repo view output');
    }
    return {
        repo: { nameWithOwner: value.nameWithOwner, url: value.url },
        // Read as enabled when gh does not say, so the list is still asked for.
        hasIssues: value.hasIssuesEnabled !== false,
    };
}
/** The host of the repository URL: gh calls go to the host the repository lives on, GitHub Enterprise included. */
function hostOf(url) {
    try {
        return new URL(url).host;
    }
    catch {
        throw new RecapError(`cannot read the host of repository URL ${url}`);
    }
}
function lines(text) {
    return text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
}
function firstLine(text) {
    return lines(text)[0] ?? 'no details';
}
