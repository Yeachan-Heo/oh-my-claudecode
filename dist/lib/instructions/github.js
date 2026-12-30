/**
 * gh calls for the instruction PR. Arguments go through an array (no shell); answers are JSON.
 */
import { spawnSync } from 'child_process';
import { InstructionsError } from './file.js';
import { INSTRUCTIONS_BRANCH } from './git.js';
function runGh(root, args) {
    const result = spawnSync('gh', [...args], {
        cwd: root,
        encoding: 'utf8',
        env: process.env,
        windowsHide: true,
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) {
        throw new InstructionsError(1, 'gh is required (GitHub CLI, logged in); it could not run');
    }
    if (result.status !== 0) {
        throw new InstructionsError(1, `gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim().slice(0, 400)}`);
    }
    return result.stdout;
}
function parseJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        throw new InstructionsError(1, 'gh returned output that is not JSON');
    }
}
/**
 * The instruction branch's PRs in `state`, from this repository only. `--head` matches the branch name in every fork
 * too, so a fork PR with the same branch name is left out.
 */
export function listPrs(root, state) {
    const parsed = parseJson(runGh(root, ['pr', 'list', '--head', INSTRUCTIONS_BRANCH, '--state', state, '--json', 'number,isCrossRepository,headRefOid']));
    if (!Array.isArray(parsed))
        throw new InstructionsError(1, 'gh pr list returned an unexpected shape');
    return parsed.flatMap((item) => {
        if (typeof item.number !== 'number' ||
            !Number.isInteger(item.number) ||
            typeof item.isCrossRepository !== 'boolean' ||
            typeof item.headRefOid !== 'string') {
            throw new InstructionsError(1, 'gh pr list returned an unexpected shape');
        }
        return item.isCrossRepository ? [] : [{ number: item.number, headRefOid: item.headRefOid }];
    });
}
export function listPrComments(root, number) {
    const parsed = parseJson(runGh(root, ['pr', 'view', String(number), '--json', 'comments']));
    return (parsed.comments ?? []).map((comment) => ({
        author: comment.author?.login ?? '',
        body: comment.body ?? '',
    }));
}
export function commentOnPr(root, number, body) {
    runGh(root, ['pr', 'comment', String(number), '--body', body]);
}
export function createPr(root, base, title, body) {
    runGh(root, ['pr', 'create', '--base', base, '--head', INSTRUCTIONS_BRANCH, '--title', title, '--body', body]);
}
export function editPrBody(root, number, body) {
    runGh(root, ['pr', 'edit', String(number), '--body', body]);
}
