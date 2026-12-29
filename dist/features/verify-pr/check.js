/**
 * Checker for one verify-pr round. The artifact contract and the verdict rules follow the qwen-code skill
 * `.qwen/skills/verify-pr/SKILL.md` (Apache-2.0); the code is written for this repository.
 * It reads only the artifacts of the round and the host-held context
 * (its digest is passed in), and it returns the exit code the publisher acts on.
 *
 * Exit 0 is returned only when every rule below holds:
 * - the context matches its digest and names this round directory;
 * - the first line of report.md names the context head in `Verified head`;
 * - the first line of report.md carries the verdict word that verdict.txt names;
 * - assertions.json counts are consistent and every failure has an attribution;
 * - merge-ready needs no failure; findings and blocked need a `pr` failure; a harness or environment failure forces inconclusive;
 * - boundary.json matches the host-held approval, or, for a container round, the gate holds a nonce hash and at least one
 *   exec log starts with a nonce that hashes to it. That shows only that exec ran in the gate's container; it does not tie
 *   each A/B result to an exec log;
 * - a per-commit coverage claim lists exactly the non-merge commits of base..head, and has a row for each of them.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
export const VERDICT_WORDS = ['merge-ready', 'findings', 'blocked', 'inconclusive'];
const ATTRIBUTIONS = ['pr', 'harness', 'environment'];
/** The nonce scan reads the first line of each log, so its cost is the number of files; a set above this is refused. */
export const NONCE_SCAN_MAX_FILES = 10000;
/** Bytes read from the start of a log. A nonce line is 81 bytes; a first line longer than the window is not one. */
const FIRST_LINE_READ_BYTES = 256;
export function sha256Hex(text) {
    return createHash('sha256').update(text).digest('hex');
}
/** Canonical JSON text: object keys sorted, no whitespace. Used for digests that must not depend on key order. */
export function canonical(value) {
    if (Array.isArray(value))
        return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        const entries = Object.keys(value).sort()
            .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
        return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value);
}
function readJson(path) {
    return JSON.parse(readFileSync(path, 'utf8'));
}
function isCount(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}
function logFiles(dir) {
    if (!existsSync(dir))
        return [];
    const files = [];
    for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory())
            files.push(...logFiles(path));
        else
            files.push(path);
    }
    return files;
}
/** The first line of a log, read from its start; undefined when that line is longer than the read window. */
function readFirstLine(file) {
    const fd = openSync(file, 'r');
    try {
        const buffer = Buffer.alloc(FIRST_LINE_READ_BYTES);
        const read = readSync(fd, buffer, 0, FIRST_LINE_READ_BYTES, 0);
        const end = buffer.subarray(0, read).indexOf(0x0a);
        if (end >= 0)
            return buffer.subarray(0, end).toString('utf8');
        return read < FIRST_LINE_READ_BYTES ? buffer.subarray(0, read).toString('utf8') : undefined;
    }
    finally {
        closeSync(fd);
    }
}
/**
 * Counts the logs whose first line is a nonce line and checks each one against the gate; a value that does not hash to the gate is
 * an error. Only the first line is read: exec writes the nonce line there, and a later line of that form is PR output.
 */
function scanNonceLines(roundDir, nonceSha256, errors) {
    const files = logFiles(join(roundDir, 'logs'));
    if (files.length > NONCE_SCAN_MAX_FILES) {
        errors.push(`logs hold more than ${NONCE_SCAN_MAX_FILES} files; nonce scan refused`);
        return 0;
    }
    let found = 0;
    for (const file of files) {
        const match = /^container-nonce: (\S+)$/.exec(readFirstLine(file) ?? '');
        if (!match)
            continue;
        found += 1;
        if (sha256Hex(match[1]) !== nonceSha256)
            errors.push(`container-nonce in ${file} does not match boundary-gate.json`);
    }
    return found;
}
function checkAssertions(roundDir, errors) {
    const path = join(roundDir, 'assertions.json');
    if (!existsSync(path)) {
        errors.push('assertions.json is missing');
        return undefined;
    }
    const raw = readJson(path);
    const { pass, fail, total } = raw;
    if (!isCount(pass) || !isCount(fail) || !isCount(total) || pass + fail !== total) {
        errors.push('assertions.json needs integer pass, fail, total with pass + fail = total');
        return undefined;
    }
    const failures = (raw.failures ?? []);
    if (!Array.isArray(failures)) {
        errors.push('assertions.json failures must be an array');
        return undefined;
    }
    if (failures.length !== fail) {
        errors.push(`failures has ${failures.length} entries but fail is ${fail}`);
        return undefined;
    }
    for (const failure of failures) {
        if (typeof failure?.id !== 'string' || !ATTRIBUTIONS.includes(failure.attribution)) {
            errors.push('each failure needs an id and an attribution of pr, harness or environment');
            return undefined;
        }
    }
    return { failures, pass, fail, total };
}
/** The first line of report.md repeats the counts of assertions.json; a figure the files do not show is refused. */
function checkReportCounts(firstLine, counts, errors) {
    const match = /(\d+)\/(\d+) scripted assertions passed, (\d+) failed/.exec(firstLine);
    if (!match || Number(match[1]) !== counts.pass || Number(match[2]) !== counts.total || Number(match[3]) !== counts.fail) {
        errors.push('the first line of report.md must state the pass, total and fail counts of assertions.json');
    }
}
function checkVerdictRules(verdict, failures, errors) {
    const hasPr = failures.some((failure) => failure.attribution === 'pr');
    const hasHostFault = failures.some((failure) => failure.attribution !== 'pr');
    if (hasHostFault && verdict !== 'inconclusive')
        errors.push('a harness or environment failure forces inconclusive');
    if (verdict === 'merge-ready' && failures.length > 0)
        errors.push('merge-ready requires zero failed assertions');
    if ((verdict === 'findings' || verdict === 'blocked') && !hasPr)
        errors.push(`${verdict} requires a failure attributed to pr`);
}
function checkBoundary(roundDir, context, errors) {
    const approval = context.executionApproval;
    const boundaryPath = join(roundDir, 'boundary.json');
    if (!existsSync(boundaryPath) || !approval) {
        errors.push('boundary.json or executionApproval is missing');
        return;
    }
    const boundary = readJson(boundaryPath);
    if (approval.mode === 'container') {
        if (boundary.mode !== 'container')
            errors.push('container round needs boundary.json mode container');
        const gatePath = join(roundDir, 'boundary-gate.json');
        if (!existsSync(gatePath)) {
            errors.push('container round needs boundary-gate.json');
            return;
        }
        const gate = readJson(gatePath);
        if (typeof gate.nonceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(gate.nonceSha256)) {
            errors.push('boundary-gate.json needs nonceSha256');
            return;
        }
        const nonceLines = scanNonceLines(roundDir, gate.nonceSha256, errors);
        if (nonceLines === 0)
            errors.push('container round has no container-nonce line in its logs');
        return;
    }
    if (canonical(boundary) !== canonical(approval))
        errors.push('boundary.json does not match the host-held executionApproval');
}
function checkCommitCoverage(roundDir, context, errors) {
    const path = join(roundDir, 'mutations.json');
    if (!existsSync(path))
        return;
    const mutations = readJson(path);
    if (mutations.coverageClaim !== 'per-commit')
        return;
    // The list is the one prepare took before any PR code ran. The round clone is PR-writable and is never read here.
    const listed = context.productionCommits;
    if (!Array.isArray(listed) || !listed.every((item) => typeof item === 'string')) {
        errors.push('per-commit coverage needs the commit list that prepare recorded in the context');
        return;
    }
    const expected = [...listed].sort();
    const claimed = Array.isArray(mutations.productionCommits) ? [...mutations.productionCommits].sort() : undefined;
    if (!claimed || canonical(claimed) !== canonical(expected)) {
        errors.push('productionCommits does not match git log --no-merges base..head');
    }
    const rows = mutations.rows ?? [];
    for (const row of rows) {
        if (!row.commit || !expected.includes(row.commit))
            errors.push(`mutation row names a commit outside base..head: ${row.commit}`);
    }
    // A per-commit claim needs at least one row for every commit it lists: an empty row list proves no coverage.
    for (const commit of expected) {
        if (!rows.some((row) => row.commit === commit))
            errors.push(`no mutation row for production commit ${commit}`);
    }
}
/** Runs every rule against one round and returns the exit code and the report lines. */
export function checkRound(roundDir, options) {
    const errors = [];
    const contextText = readFileSync(options.contextPath, 'utf8');
    if (sha256Hex(contextText) !== options.contextSha256) {
        return { code: 1, lines: ['verdict: unknown', 'error: context digest does not match', 'check: refused'] };
    }
    const context = JSON.parse(contextText);
    // The context is the one prepare wrote for this round; a round directory from another round is not verified by it.
    if (typeof context.roundDir !== 'string' || resolve(context.roundDir) !== resolve(roundDir)) {
        errors.push('context.roundDir is not this round directory');
    }
    const verdictPath = join(roundDir, 'verdict.txt');
    const verdictWord = existsSync(verdictPath) ? readFileSync(verdictPath, 'utf8').trim() : '';
    const verdict = VERDICT_WORDS.find((word) => word === verdictWord);
    if (!verdict)
        errors.push('verdict.txt must hold exactly one of merge-ready, findings, blocked, inconclusive');
    const reportPath = join(roundDir, 'report.md');
    const firstLine = existsSync(reportPath) ? readFileSync(reportPath, 'utf8').split('\n', 1)[0] : '';
    if (verdict && !firstLine.includes(`**Verdict: ${verdict}**`)) {
        errors.push('the first line of report.md must carry the verdict from verdict.txt');
    }
    // The verified head is the commit the round checked; a report about another commit is refused.
    const reportHead = /Verified head: `([0-9a-f]{40})`/.exec(firstLine)?.[1];
    if (reportHead !== context.headSha)
        errors.push('the first line of report.md must name the context head in Verified head');
    const assertions = checkAssertions(roundDir, errors);
    if (verdict && assertions) {
        checkVerdictRules(verdict, assertions.failures, errors);
        if (verdict === 'merge-ready' && assertions.total === 0)
            errors.push('merge-ready needs at least one scripted assertion');
    }
    if (assertions)
        checkReportCounts(firstLine, assertions, errors);
    checkBoundary(roundDir, context, errors);
    checkCommitCoverage(roundDir, context, errors);
    const lines = [`verdict: ${verdict ?? 'unknown'}`, ...errors.map((message) => `error: ${message}`)];
    lines.push(errors.length === 0 ? 'check: ok' : 'check: refused');
    return { code: errors.length === 0 ? 0 : 1, lines };
}
