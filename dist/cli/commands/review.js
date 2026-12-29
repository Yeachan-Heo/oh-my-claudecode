/**
 * omc review: reads the review files that the report_findings tool saves under .omc/reviews/.
 *   show <file|id>                   verdict, counts, findings with file:line, outcomes
 *   save-artifact <file|id> <report> attaches the path of a Markdown report to the saved review
 *   plan [--base REF] [--max-units N] [--json] [--out FILE] splits the change into review units (read-only, reads git)
 *   submit <pr> --repo o/r --artifact <review-id|file> --plan <file> [--round N] [--dry-run] publishes the saved review
 *                                                    (needs OMC_ENABLE_REVIEW_SUBMIT=1) and dismisses superseded reviews
 *   rounds record|status|classify                    numbers the review rounds of a pull request and classifies a diff (needs OMC_REVIEW_ROUNDS=1)
 * Exit code 0 when done; 1 when the review or the report cannot be used, or the usage is wrong; 2 when submit posted the
 * review but could not dismiss a superseded one.
 */
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { DEFAULT_MAX_UNITS, readReviewPlan, submitReview, validateBase, } from '../../features/review-plan/index.js';
import { classifyDiffFile, readRoundsState, recordRound } from '../../features/review-rounds/index.js';
import { roundsEnabled } from '../../features/review-rounds/switch.js';
import { parseFloorOption } from '../../features/review-rounds/floor.js';
import { REVIEW_ID_PATTERN, REVIEW_OUTCOMES, REVIEW_SEVERITIES, readStoredReview, reviewFilePath, } from '../../tools/review-findings-tools.js';
const ROUNDS_HELP = `
  omc review rounds record --pr <n> --artifact <review-id|file> --src-lines <n> [--severity-floor auto|suggestion|critical]
                                                  Number this round, print the findings to publish and to defer (needs OMC_REVIEW_ROUNDS=1)
  omc review rounds status --pr <n> [--json]       Print the last recorded round of the pull request
  omc review rounds classify --diff <file>         Print docs-nav or full for a saved git diff (needs OMC_REVIEW_ROUNDS=1)
`;
/** The help text. The rounds commands are listed only while OMC_REVIEW_ROUNDS=1 is set; without it they are not mentioned. */
export function reviewHelp() {
    return `omc review - Show a code review saved by the report_findings tool

Usage:
  omc review show <file|id>                       Print the verdict, counts, findings and outcomes
  omc review save-artifact <file|id> <report.md>  Attach the path of a Markdown report to the saved review
  omc review plan [--base REF] [--max-units N] [--json] [--out FILE]
                                                  Split the change into review units and report the wrapper signal
                                                  (default base HEAD: the uncommitted change; read-only)
  omc review submit <pr> --repo o/r --artifact <review-id|file> --plan <file> [--round N] [--dry-run]
                                                  Publish the saved review with the ledger marker and dismiss your
                                                  superseded CHANGES_REQUESTED reviews. Needs OMC_ENABLE_REVIEW_SUBMIT=1;
                                                  the plan and the review (headSha) must be for the pull request head, and
                                                  the plan must cover every file of it.
                                                  --round defaults to one above your highest round on the pull request
${roundsEnabled() ? ROUNDS_HELP : ''}
A review id is the id of the session that saved it. A file is a path to a review JSON file.
Exit code: 0 on success, 1 when the review or the report cannot be used, 2 when submit posted the review but a superseded
review was not dismissed.`;
}
class ReviewCommandError extends Error {
}
function resolveReviewFile(target, cwd) {
    if (target.includes('/') || target.includes('\\') || target.endsWith('.json'))
        return resolve(cwd, target);
    if (!REVIEW_ID_PATTERN.test(target))
        throw new ReviewCommandError(`${target}: not a review id or a path to a review file`);
    return reviewFilePath(target, cwd);
}
function countBy(values, order) {
    return order
        .map((value) => ({ value, count: values.filter((item) => item === value).length }))
        .filter((entry) => entry.count > 0)
        .map((entry) => `${entry.value} ${entry.count}`)
        .join(', ');
}
/** Control, format and line separator characters print as spaces, so a field of a review file cannot clear or add lines on the terminal. */
const printable = (text) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');
function describeFinding(finding) {
    const location = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
    const tags = [];
    if (finding.id !== undefined)
        tags.push(finding.id);
    if (finding.confidence !== undefined)
        tags.push(`confidence ${finding.confidence}`);
    if (finding.outcome !== undefined) {
        tags.push(finding.outcomeNote === undefined ? `outcome ${finding.outcome}` : `outcome ${finding.outcome}: ${finding.outcomeNote}`);
    }
    const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
    return `  ${finding.severity} ${location} ${finding.summary}${suffix}`;
}
function showReview(file) {
    const review = readStoredReview(file);
    const severities = review.findings.map((finding) => finding.severity);
    const outcomes = review.findings.flatMap((finding) => (finding.outcome === undefined ? [] : [finding.outcome]));
    const lines = [
        `Review ${review.reviewId}: ${review.verdict}`,
        `Findings: ${severities.length > 0 ? countBy(severities, REVIEW_SEVERITIES) : 'none'}`,
    ];
    if (outcomes.length > 0)
        lines.push(`Outcomes: ${countBy(outcomes, REVIEW_OUTCOMES)}`);
    if (review.reportPath !== undefined)
        lines.push(`Report: ${review.reportPath}`);
    lines.push(...review.findings.map(describeFinding));
    if (review.openQuestions.length > 0) {
        lines.push('Open questions (not gating):', ...review.openQuestions.map(describeFinding));
    }
    console.log(lines.map(printable).join('\n'));
}
function saveArtifact(file, reportArg, cwd) {
    const review = readStoredReview(file);
    const reportPath = resolve(cwd, reportArg);
    let isFile;
    try {
        isFile = lstatSync(reportPath).isFile();
    }
    catch {
        throw new ReviewCommandError(`${reportArg}: no such file`);
    }
    if (!isFile)
        throw new ReviewCommandError(`${reportArg}: not a regular file`);
    atomicWriteJsonSync(file, { ...review, reportPath });
    console.log(`Attached ${reportPath} to ${file}`);
}
function planText(plan) {
    const lines = [`Head ${plan.head}`, `Units ${plan.units.length}`];
    for (const unit of plan.units)
        lines.push(`  ${unit.name} (${unit.changedLines} lines): ${unit.files.join(', ')}`);
    for (const excluded of plan.excluded)
        lines.push(`Excluded ${excluded.reason}: ${excluded.path}`);
    lines.push(`Wrapper signal: ${plan.wrapperSignal ? 'yes' : 'no'}`);
    if (plan.suggestUnits !== undefined) {
        lines.push(plan.suggestUnits ? `Suggest units: yes, ${plan.extraPasses} extra passes` : 'Suggest units: no');
    }
    return lines.map(printable).join('\n');
}
function submitCommand(args, cwd) {
    const [prArg, ...rest] = args;
    if (prArg === undefined || !/^[1-9]\d*$/.test(prArg)) {
        throw new ReviewCommandError(`submit needs a pull request number, got ${prArg ?? 'nothing'}`);
    }
    let repo;
    let artifact;
    let plan;
    let round;
    let dryRun = false;
    for (let index = 0; index < rest.length; index++) {
        const arg = rest[index];
        if (arg === '--dry-run') {
            dryRun = true;
            continue;
        }
        if (arg === '--repo' || arg === '--artifact' || arg === '--plan' || arg === '--round') {
            if (index + 1 >= rest.length)
                throw new ReviewCommandError(`${arg} needs a value`);
            const value = rest[++index];
            if (arg === '--repo')
                repo = value;
            else if (arg === '--artifact')
                artifact = value;
            else if (arg === '--plan')
                plan = value;
            else {
                if (!/^[1-9]\d*$/.test(value))
                    throw new ReviewCommandError(`--round: ${value} is not a positive whole number`);
                round = Number(value);
            }
            continue;
        }
        throw new ReviewCommandError(`submit: unknown option ${arg}`);
    }
    if (repo === undefined || artifact === undefined || plan === undefined) {
        throw new ReviewCommandError('submit needs --repo o/r, --artifact <review-id|file> and --plan <file>');
    }
    const result = submitReview({
        repo,
        pr: Number(prArg),
        artifactFile: resolveReviewFile(artifact, cwd),
        planFile: resolve(cwd, plan),
        round,
        dryRun,
        cwd,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.staleReviewDismissalFailures > 0)
        process.exitCode = 2;
}
/** Valued options take the next argument; flags stand alone. Anything else is an error. */
function parseOptions(args, valued, flags) {
    const values = new Map();
    const found = new Set();
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (flags.includes(arg)) {
            found.add(arg);
            continue;
        }
        if (valued.includes(arg)) {
            if (index + 1 >= args.length)
                throw new ReviewCommandError(`${arg} needs a value`);
            values.set(arg, args[++index]);
            continue;
        }
        throw new ReviewCommandError(`rounds: unknown option ${arg}`);
    }
    return { values, flags: found };
}
function requireOption(values, name) {
    const value = values.get(name);
    if (value === undefined)
        throw new ReviewCommandError(`${name} is required`);
    return value;
}
function wholeNumber(value, name, min) {
    if (!/^\d+$/.test(value) || Number(value) < min)
        throw new ReviewCommandError(`${name}: ${value} is not a whole number from ${min}`);
    return Number(value);
}
function planCommand(args, cwd) {
    let base = 'HEAD';
    let maxUnits = DEFAULT_MAX_UNITS;
    let json = false;
    let out;
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--json') {
            json = true;
            continue;
        }
        if (arg === '--base' || arg === '--max-units' || arg === '--out') {
            if (index + 1 >= args.length)
                throw new ReviewCommandError(`${arg} needs a value`);
            const value = args[++index];
            if (arg === '--base')
                base = value;
            else if (arg === '--out')
                out = value;
            else {
                if (!/^[1-9]\d*$/.test(value))
                    throw new ReviewCommandError(`--max-units: ${value} is not a positive whole number`);
                maxUnits = Number(value);
            }
            continue;
        }
        throw new ReviewCommandError(`plan: unknown option ${arg}`);
    }
    validateBase(base);
    // The suggestion is on only with OMC_REVIEW_SUGGEST_UNITS=1; off, the plan has no suggestion keys.
    const suggestUnits = process.env.OMC_REVIEW_SUGGEST_UNITS === '1';
    const plan = readReviewPlan({ cwd, base, maxUnits, suggestUnits });
    if (out !== undefined) {
        const file = resolve(cwd, out);
        atomicWriteJsonSync(file, plan);
        console.log(`Wrote ${file}`);
        return;
    }
    console.log(json ? JSON.stringify(plan, null, 2) : planText(plan));
}
function roundsRecord(args, cwd) {
    const { values } = parseOptions(args, ['--pr', '--artifact', '--src-lines', '--severity-floor'], []);
    const pr = wholeNumber(requireOption(values, '--pr'), '--pr', 1);
    const artifact = requireOption(values, '--artifact');
    const srcLines = wholeNumber(requireOption(values, '--src-lines'), '--src-lines', 0);
    const floor = parseFloorOption(values.get('--severity-floor') ?? 'auto');
    const result = recordRound({ pr, artifactFile: resolveReviewFile(artifact, cwd), srcLines, floor, cwd });
    console.log(JSON.stringify(result, null, 2));
}
function roundsStatus(args, cwd) {
    const { values, flags } = parseOptions(args, ['--pr'], ['--json']);
    const pr = wholeNumber(requireOption(values, '--pr'), '--pr', 1);
    const state = readRoundsState(pr, cwd);
    if (flags.has('--json')) {
        console.log(JSON.stringify({ pr, round: state.round, flatRounds: state.flatRounds, latched: state.latched, rounds: state.rounds }, null, 2));
        return;
    }
    const latched = state.latched ? ', floor critical (signaled)' : '';
    console.log(`PR ${pr}: round ${state.round}, flat rounds ${state.flatRounds}${latched}`);
}
function roundsClassify(args, cwd) {
    const { values } = parseOptions(args, ['--diff'], []);
    const diff = requireOption(values, '--diff');
    console.log(classifyDiffFile(resolve(cwd, diff), cwd));
}
function roundsCommand(args, cwd) {
    // The switch is checked before any argument is parsed, so a disabled feature always prints disabled and exits 0.
    if (!roundsEnabled()) {
        console.log('disabled');
        return;
    }
    const [subcommand, ...rest] = args;
    if (subcommand === 'record')
        return roundsRecord(rest, cwd);
    if (subcommand === 'status')
        return roundsStatus(rest, cwd);
    if (subcommand === 'classify')
        return roundsClassify(rest, cwd);
    throw new ReviewCommandError('rounds needs record, status or classify');
}
export async function reviewCommand(args, cwd = process.cwd()) {
    const [subcommand, ...rest] = args;
    try {
        if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
            console.log(reviewHelp());
            return;
        }
        if (subcommand === 'show' && rest.length === 1) {
            showReview(resolveReviewFile(rest[0], cwd));
            return;
        }
        if (subcommand === 'save-artifact' && rest.length === 2) {
            saveArtifact(resolveReviewFile(rest[0], cwd), rest[1], cwd);
            return;
        }
        if (subcommand === 'plan') {
            planCommand(rest, cwd);
            return;
        }
        if (subcommand === 'submit') {
            submitCommand(rest, cwd);
            return;
        }
        if (subcommand === 'rounds') {
            roundsCommand(rest, cwd);
            return;
        }
        console.error(reviewHelp());
        process.exitCode = 1;
    }
    catch (error) {
        console.error(printable(error instanceof Error ? error.message : String(error)));
        process.exitCode = 1;
    }
}
