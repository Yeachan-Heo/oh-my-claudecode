/**
 * `omc tracker dupcheck`: is a draft a duplicate of an issue, a related issue, or already being fixed?
 *
 * Without a calibration (`.omc/tracker/fit.json`) the verdict is `related` at most, except when the title overlaps at
 * least 0.8 and a frame or an error code is shared: then `duplicate_of`. With a calibration the logistic model gives
 * the probability for each issue. A failing gh never gives `none`: the result says `unknown` with the epistemic state
 * `degraded` (gh failed) or `unavailable` (gh is missing).
 */
import { predict } from './calibrate.js';
import { GH_INSTALL_HINT, GhError, GhMissingError, listIssues, listOpenPulls, repoName, viewIssue, } from './gh.js';
import { errorCodes, featureVector, filePaths, framePath, referencedNumbers, samePath, scoreIssues, tokenize, } from './score.js';
const CORPUS_LIMIT = 50;
const PULL_LIMIT = 50;
const MAX_REFERENCED_FETCH = 3;
const MAX_ITEMS = 5;
const SEARCH_TERMS = 6;
const SHORT_SEARCH_TERMS = 3;
const MAX_SEARCHES = 6;
const RELATED_MIN = 0.2;
const CALIBRATED_DUPLICATE_MIN = 0.5;
const UNCALIBRATED_TITLE_MIN = 0.8;
const round = (value) => Math.round(value * 1000) / 1000;
export async function dupcheck(input, options) {
    try {
        return await triage(input, options);
    }
    catch (error) {
        if (error instanceof GhMissingError)
            return { verdict: 'unknown', epistemic: 'unavailable', items: [], warning: GH_INSTALL_HINT };
        if (error instanceof GhError)
            return { verdict: 'unknown', epistemic: 'degraded', items: [], warning: error.message };
        throw error;
    }
}
async function triage(input, options) {
    const { run, model } = options;
    const epistemic = model ? 'calibrated' : 'uncalibrated';
    const repo = options.repo ?? (await repoName(run));
    const keywords = [...new Set(tokenize(input.title))];
    if (keywords.length === 0)
        return { verdict: 'none', epistemic, items: [] };
    const pool = new Map();
    for (const query of searchQueries(input, keywords)) {
        for (const issue of await listIssues(run, repo, { search: query, limit: CORPUS_LIMIT }))
            pool.set(issue.number, issue);
    }
    for (const issue of await listIssues(run, repo, { limit: CORPUS_LIMIT }))
        pool.set(issue.number, issue);
    const referenced = new Set(referencedNumbers(`${input.title}\n${input.body}`));
    const warnings = [];
    for (const number of [...referenced].filter((item) => !pool.has(item)).slice(0, MAX_REFERENCED_FETCH)) {
        try {
            pool.set(number, await viewIssue(run, repo, number));
        }
        catch (error) {
            if (!(error instanceof GhError))
                throw error;
            warnings.push(`reference #${number} was not read: ${error.message}`);
        }
    }
    const ranked = rank(scoreIssues(input, [...pool.values()], referenced), model);
    const duplicate = pickDuplicate(ranked, model);
    const primary = duplicate ?? (ranked[0] !== undefined && ranked[0].confidence >= RELATED_MIN ? ranked[0] : undefined);
    let verdict = duplicate ? 'duplicate_of' : primary ? 'related' : 'none';
    let fixes = [];
    if (primary !== undefined) {
        const number = primary.scored.issue.number;
        const pulls = await listOpenPulls(run, repo, PULL_LIMIT);
        // A pull request that closes a related issue is listed with it; only one that closes the duplicate is a fix in flight.
        if (duplicate !== undefined && pulls.some((pull) => closesIssue(pull.body, number)))
            verdict = 'fix_in_flight';
        fixes = fixItems(pulls, number, input.path);
    }
    const issueItems = [primary, ...ranked.filter((entry) => entry !== primary && entry.confidence >= RELATED_MIN)]
        .filter((entry) => entry !== undefined)
        .map(issueItem);
    const result = { verdict, epistemic, items: [...fixes, ...issueItems].slice(0, MAX_ITEMS) };
    if (warnings.length > 0)
        result.warning = warnings.join('; ');
    return result;
}
/**
 * Search queries for the candidate pool: all title words, the first few title words, the error codes, and the file names
 * of the frames. GitHub search matches every word, so one query misses a paraphrased duplicate; the pool is the union.
 */
function searchQueries(input, keywords) {
    const frameFiles = input.frames
        .map(framePath)
        .filter((path) => path !== undefined)
        .map((path) => path.slice(path.lastIndexOf('/') + 1));
    const queries = [
        keywords.slice(0, SEARCH_TERMS).join(' '),
        keywords.slice(0, SHORT_SEARCH_TERMS).join(' '),
        ...errorCodes(`${input.title}\n${input.body}`),
        ...frameFiles,
    ];
    return [...new Set(queries)].slice(0, MAX_SEARCHES);
}
function rank(scored, model) {
    return scored
        .map((item) => ({ scored: item, confidence: model ? predict(model, featureVector(item)) : item.score }))
        .sort((a, b) => b.confidence - a.confidence);
}
function pickDuplicate(ranked, model) {
    if (model) {
        const best = ranked[0];
        return best !== undefined && best.confidence >= CALIBRATED_DUPLICATE_MIN ? best : undefined;
    }
    return ranked.find((entry) => entry.scored.titleSim >= UNCALIBRATED_TITLE_MIN && (entry.scored.frameHits.length > 0 || entry.scored.errorCode));
}
/** True when the pull request body says it closes or fixes the issue. */
function closesIssue(body, issueNumber) {
    return new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${issueNumber}\\b`, 'i').test(body);
}
/** Open pull requests that close the issue, or that mention the path of the fix. */
function fixItems(pulls, issueNumber, path) {
    const items = [];
    for (const pull of pulls) {
        if (closesIssue(pull.body, issueNumber)) {
            items.push({ kind: 'pr', number: pull.number, title: pull.title, url: pull.url, confidence: 1, reasons: [`closes #${issueNumber}`] });
        }
        else if (path !== undefined && path !== '' && filePaths(`${pull.title}\n${pull.body}`).some((file) => samePath(path, file))) {
            items.push({ kind: 'pr', number: pull.number, title: pull.title, url: pull.url, confidence: 0.5, reasons: [`mentions ${path}`] });
        }
    }
    return items;
}
function issueItem(entry) {
    const scored = entry.scored;
    const reasons = [];
    if (scored.titleSim > 0)
        reasons.push(`title ${round(scored.titleSim)}`);
    for (const hit of scored.frameHits)
        reasons.push(`frame ${hit}`);
    if (scored.component)
        reasons.push('component');
    if (scored.version)
        reasons.push('version');
    if (scored.errorCode)
        reasons.push('error code');
    if (scored.referenced)
        reasons.push('referenced');
    return {
        kind: 'issue',
        number: scored.issue.number,
        title: scored.issue.title,
        url: scored.issue.url,
        confidence: round(entry.confidence),
        reasons,
    };
}
