/**
 * `omc connectors` - read-only source routing for content and ops work, behind OMC_CONNECTORS=1.
 *
 * Ported in part from loopx value-connectors (Apache-2.0):
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md.
 * Every command returns a CommandResult; the commander action prints it and sets the exit code.
 * Exit codes: 0 done, 1 refused or invalid input, 2 switch off or a required binary is missing.
 */
import { Command } from 'commander';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { runAgentReachDoctor } from '../../connectors/agent-reach.js';
import { githubMaturityScore, KNOWN_ROUTES, routeBoundary, routeGate } from '../../connectors/routes.js';
import { renderOpsBrief } from '../../connectors/brief.js';
import { consentMismatch, parseConsent, parsePublishDraft, } from '../../connectors/publish-gate.js';
import { appendEvidenceCards, readEvidenceCards } from '../../connectors/signal-card.js';
import { repliesSince, replyKey, GhError, assertPublicRepo, issueMetadata, parseGithubIssueUrl, searchRepositories, } from '../../connectors/github.js';
const SWITCH = 'OMC_CONNECTORS';
function ok(stdout) {
    return { exitCode: 0, stdout, stderr: '' };
}
function fail(stderr, exitCode = 1) {
    return { exitCode, stdout: '', stderr: `${stderr}\n` };
}
/** The switch check every command runs first: nothing is read or written while the switch is off. */
function switchOffResult(env) {
    if (env[SWITCH] === '1')
        return null;
    return fail(`omc connectors is off: set ${SWITCH}=1 to use it.`, 2);
}
/** The connectors directory under the OMC state root: cards, cursors, audit and consent live here. */
export function connectorsRoot(env) {
    return join(getOmcRoot(undefined, env), 'connectors');
}
const READY_STATUSES = new Set(['ready', 'search_ready']);
export async function installCheck(options) {
    const env = options.env ?? process.env;
    const off = switchOffResult(env);
    if (off)
        return off;
    const doctor = await runAgentReachDoctor(env);
    if (doctor.kind === 'missing') {
        return fail('agent-reach is not on PATH. Install Agent-Reach, then run `agent-reach doctor --json` to see its routes.', 2);
    }
    if (doctor.kind === 'error')
        return fail(doctor.message);
    const routes = doctor.channels.map((row) => {
        const boundary = routeBoundary(row.channel);
        return {
            channel: row.channel,
            status: row.status,
            ready: READY_STATUSES.has(row.status) && boundary !== 'forbidden',
            boundary,
            gate: routeGate(boundary, row.status),
        };
    });
    if (options.json)
        return ok(`${JSON.stringify({ ok: true, routes }, null, 2)}\n`);
    const lines = routes.map((route) => `${route.channel.padEnd(12)} ${route.status.padEnd(14)} ${route.boundary.padEnd(20)} ${route.ready ? 'ready' : 'not ready'}${route.gate ? `  gate: ${route.gate}` : ''}`);
    return ok(`${lines.join('\n')}\n`);
}
/** A failed gh call: a missing binary exits 2 like a missing agent-reach, anything else exits 1. */
/** An ISO time as UTC with whole seconds, the form GitHub's since filter takes. */
function toUtcSeconds(value) {
    return new Date(Math.floor(Date.parse(value) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}
function ghFailure(error) {
    if (error instanceof GhError && error.missing)
        return fail(error.message, 2);
    return fail(error instanceof Error ? error.message : String(error));
}
export async function githubPublicProbe(options) {
    const env = options.env ?? process.env;
    const off = switchOffResult(env);
    if (off)
        return off;
    const ref = parseGithubIssueUrl(options.url);
    if (!ref)
        return fail('probe needs an https://github.com/<owner>/<repo>/issues/<n> or /pull/<n> URL');
    try {
        await assertPublicRepo(ref, env);
        const meta = await issueMetadata(ref, env);
        if (options.json)
            return ok(`${JSON.stringify({ ok: true, boundary: 'logged_in_read', ...meta }, null, 2)}\n`);
        return ok(`${meta.kind} #${meta.number} ${meta.title} [${meta.state}] comments: ${meta.comments} updated: ${meta.updated_at}\n${meta.html_url}\n`);
    }
    catch (error) {
        return ghFailure(error);
    }
}
function readCursor(file) {
    if (!existsSync(file))
        return null;
    let value;
    try {
        value = JSON.parse(readFileSync(file, 'utf8'));
    }
    catch {
        throw new Error(`cursor file is not valid JSON: ${file}`);
    }
    const fields = (typeof value === 'object' && value !== null ? value : {});
    if (typeof fields.since !== 'string' || Number.isNaN(Date.parse(fields.since))) {
        throw new Error(`cursor file has no valid since time: ${file}`);
    }
    const seenAtSince = Array.isArray(fields.seen_at_since) && fields.seen_at_since.every((key) => typeof key === 'string')
        ? fields.seen_at_since
        : [];
    return { since: fields.since, seenAtSince };
}
/**
 * The replies after the cursor: issue comments, and for a pull request also reviews and review comments, as one stream in the order
 * of their visible time (see ReplyItem.at). The saved cursor wins over --since, except that a later --since replaces it. The cursor
 * moves to the newest reported item and is saved after every run.
 */
export async function githubReplyMonitor(options) {
    const env = options.env ?? process.env;
    const off = switchOffResult(env);
    if (off)
        return off;
    const ref = parseGithubIssueUrl(options.issueUrl);
    if (!ref)
        return fail('monitor needs an https://github.com/<owner>/<repo>/issues/<n> or /pull/<n> URL');
    const cursorFile = join(connectorsRoot(env), 'cursors', `${ref.owner}__${ref.repo}__${ref.number}.json`);
    let saved;
    try {
        saved = readCursor(cursorFile);
    }
    catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    if (options.since !== undefined && Number.isNaN(Date.parse(options.since))) {
        return fail('--since must be an ISO time, for example 2026-12-01T00:00:00Z');
    }
    // Stored and sent as UTC with whole seconds, the form of GitHub's since filter. A time without a zone is read in the local zone.
    const explicit = options.since === undefined ? undefined : toUtcSeconds(options.since);
    // An explicit --since later than the saved cursor replaces it. An earlier one never moves the cursor back, so nothing repeats.
    const since = explicit !== undefined && (saved === null || Date.parse(explicit) > Date.parse(saved.since)) ? explicit : (saved?.since ?? null);
    if (since === null)
        return fail('no cursor yet: pass --since <ISO time> on the first run');
    const start = since;
    // The keys of the saved cursor second apply only while the cursor is the saved one.
    const seenAtStart = saved !== null && start === saved.since ? saved.seenAtSince : [];
    try {
        await assertPublicRepo(ref, env);
        // The snapshot boundary is taken before the first fetch. A reply created after it is left for the next poll, so a list
        // fetched later cannot advance the cursor past a reply that a list fetched earlier did not see.
        const boundary = new Date().toISOString();
        const newComments = await repliesSince(ref, start, env, new Set(seenAtStart), boundary);
        const cursor = newComments.reduce((latest, item) => (Date.parse(item.at) > Date.parse(latest) ? item.at : latest), start);
        // The keys of the items at the new cursor second. When the cursor did not move, the keys reported before stay.
        const cursorMs = Date.parse(cursor);
        const seenAtCursor = [
            ...(cursorMs === Date.parse(start) ? seenAtStart : []),
            ...newComments.filter((item) => Date.parse(item.at) === cursorMs).map(replyKey),
        ];
        atomicWriteFileSync(cursorFile, `${JSON.stringify({ issue: options.issueUrl, since: cursor, seen_at_since: [...new Set(seenAtCursor)] })}\n`);
        if (options.json) {
            return ok(`${JSON.stringify({ ok: true, issue: options.issueUrl, since: start, cursor, newComments }, null, 2)}\n`);
        }
        const lines = [
            `${newComments.length} new comment(s) since ${start}; cursor ${cursor}`,
            ...newComments.map((item) => `${item.at} ${item.author ?? 'unknown'} ${item.kind} ${item.url}`),
        ];
        return ok(`${lines.join('\n')}\n`);
    }
    catch (error) {
        return ghFailure(error);
    }
}
/** The ops brief of one day's cards, as Markdown. A card that fails the schema stops the brief with its line. */
export async function brief(options) {
    const env = options.env ?? process.env;
    const off = switchOffResult(env);
    if (off)
        return off;
    const date = options.date ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
        return fail('--date must be YYYY-MM-DD');
    const file = join(connectorsRoot(env), 'cards', `${date}.jsonl`);
    if (!existsSync(file))
        return fail(`no evidence cards for ${date}: run source-map first`);
    try {
        return ok(renderOpsBrief(date, readEvidenceCards(file)));
    }
    catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
}
function readJsonFile(path) {
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    }
    catch (error) {
        if (error instanceof SyntaxError)
            throw new Error(`${path} is not valid JSON`);
        throw error;
    }
}
/**
 * Records the draft in the audit log, when the consent file names the draft's channel and account. Without a consent file
 * nothing is recorded. The consent scope is copied into the audit entry but not checked against the draft, and the gate cannot
 * tell who wrote the consent file. OMC does not publish; the user or the channel tool does.
 */
export async function publishGate(options) {
    const env = options.env ?? process.env;
    const off = switchOffResult(env);
    if (off)
        return off;
    const root = connectorsRoot(env);
    const consentFile = options.consentPath ?? join(root, 'consent.json');
    let draft;
    try {
        draft = parsePublishDraft(readJsonFile(options.draftPath));
    }
    catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    if (!existsSync(consentFile))
        return fail(`no owner consent file at ${consentFile}: draft not recorded`);
    let consent;
    try {
        consent = parseConsent(readJsonFile(consentFile));
    }
    catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    const mismatch = consentMismatch(draft, consent);
    if (mismatch)
        return fail(`${mismatch}: draft not recorded`);
    const entry = {
        at: new Date().toISOString(),
        channel: draft.channel,
        account: draft.account,
        body: draft.body,
        sources: draft.sources,
        stop_conditions: draft.stop_conditions,
        consent_scope: consent.scope,
        consent_approved_at: consent.approved_at,
        result: 'recorded',
    };
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const audit = join(root, 'audit.jsonl');
    appendFileSync(audit, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return ok(`Recorded the draft in ${audit}; the consent's channel and account matched, its scope is recorded but not checked. OMC does not publish; the user or the channel tool does.\n`);
}
/** The route choice for a query from the boundary table. Only the GitHub route has an adapter in this command. */
export function sourceMapRoutes() {
    return KNOWN_ROUTES.map((channel) => {
        const boundary = routeBoundary(channel);
        if (channel === 'github')
            return { channel, boundary, decision: 'queried', note: 'gh api search/repositories' };
        return {
            channel,
            boundary,
            decision: 'not_queried',
            note: `no adapter here; read with agent-reach ${channel} search and record cards that pass the evidence-card schema`,
        };
    });
}
export async function sourceMap(options) {
    const env = options.env ?? process.env;
    const off = switchOffResult(env);
    if (off)
        return off;
    const query = options.query.trim();
    if (query === '')
        return fail('source-map needs a non-empty --query');
    const observed = new Date().toISOString();
    let cards;
    try {
        const repos = await searchRepositories(query, env);
        cards = repos.map((repo) => ({
            channel: 'github',
            backend: 'gh CLI',
            query,
            title: repo.full_name,
            url: repo.html_url,
            summary: (repo.description ?? '').slice(0, 300),
            boundary: routeBoundary('github'),
            operation: 'read',
            observed_at: observed,
            confidence: 'source_metadata',
            maturity_score: githubMaturityScore(repo.stargazers_count),
            maturity_reason: `${repo.stargazers_count} stars`,
        }));
    }
    catch (error) {
        return ghFailure(error);
    }
    const cardsFile = join(connectorsRoot(env), 'cards', `${observed.slice(0, 10)}.jsonl`);
    try {
        appendEvidenceCards(cardsFile, cards);
    }
    catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
    }
    const routes = sourceMapRoutes();
    if (options.json) {
        return ok(`${JSON.stringify({ ok: true, query, routes, cardsFile, cards }, null, 2)}\n`);
    }
    const lines = [
        `Query: ${query}`,
        ...routes.map((route) => `route ${route.channel.padEnd(10)} ${route.decision.padEnd(12)} ${route.note}`),
        ...cards.map((card) => `score ${card.maturity_score}  ${card.title}  ${card.url}`),
        `Cards: ${cards.length} -> ${cardsFile}`,
    ];
    return ok(`${lines.join('\n')}\n`);
}
export function connectorsCommand() {
    const cmd = new Command('connectors').description(`Read-only source routing for ops work (requires ${SWITCH}=1)`);
    const print = (result) => {
        process.stdout.write(result.stdout);
        process.stderr.write(result.stderr);
        process.exitCode = result.exitCode;
    };
    cmd
        .command('install-check')
        .description('Show Agent-Reach routes, their readiness and gates')
        .option('--json', 'Output as JSON')
        .action(async (options) => print(await installCheck(options)));
    cmd
        .command('source-map')
        .description('Route a query by the boundary table; write maturity-scored GitHub evidence cards')
        .requiredOption('--query <query>', 'Search query')
        .option('--json', 'Output as JSON')
        .action(async (options) => print(await sourceMap(options)));
    cmd
        .command('publish-gate <draft>')
        .description('Record a draft in the audit log when an owner consent file names its channel and account (not enforcement)')
        .option('--consent <path>', 'Consent file (default: connectors/consent.json under the OMC state root)')
        .action(async (draft, options) => print(await publishGate({ draftPath: draft, consentPath: options.consent })));
    cmd
        .command('brief')
        .description('Markdown ops brief of one day of evidence cards (default: today, UTC)')
        .option('--date <yyyy-mm-dd>', 'Day of the cards file')
        .action(async (options) => print(await brief(options)));
    cmd
        .command('github-public-probe')
        .description('Read title, state and counts of a GitHub issue or PR (metadata only, gh api GET)')
        .requiredOption('--url <url>', 'https://github.com/<owner>/<repo>/issues/<n> or /pull/<n>')
        .option('--json', 'Output as JSON')
        .action(async (options) => print(await githubPublicProbe(options)));
    cmd
        .command('github-reply-monitor')
        .description('List replies since the saved cursor: issue comments and, for a pull request, its reviews and review comments (gh api GET; the cursor moves after each run)')
        .requiredOption('--issue-url <url>', 'https://github.com/<owner>/<repo>/issues/<n> or /pull/<n>')
        .option('--since <iso>', 'Start time for the first run, ISO 8601')
        .option('--json', 'Output as JSON')
        .action(async (options) => print(await githubReplyMonitor({ issueUrl: options.issueUrl, since: options.since, json: options.json })));
    return cmd;
}
