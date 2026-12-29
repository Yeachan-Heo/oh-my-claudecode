/**
 * Fleet command: the registry of PRs under the PR fix loop and the escalation to a
 * human (src/features/pr-fleet). Off unless OMC_FLEET=1.
 *
 *   omc fleet record --repo <[HOST/]owner/repo> --pr <N> --round <K> --verdict <V>
 */
import { Command } from 'commander';
import { join } from 'path';
import { defaultGhRunner } from '../../factory/map-ingest.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { terminalText } from '../../lib/terminal-text.js';
import { FLEET_TAKEOVER_LABEL, FLEET_VERDICTS, FleetError, fleetEnabled, listFleetPrs, readFleetSettings, rearmFleetPr, recordFleetRoundOutcome, resolveFleetRepo, sweepFleetPrs, } from '../../features/pr-fleet/index.js';
const SWITCH_HINT = 'omc fleet is off. Set OMC_FLEET=1 to enable it (default off).';
function positiveInteger(raw, flag) {
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1)
        throw new FleetError(`${flag} must be a positive integer, got "${raw}"`);
    return value;
}
function parseVerdict(raw) {
    if (!FLEET_VERDICTS.includes(raw)) {
        throw new FleetError(`--verdict must be one of ${FLEET_VERDICTS.join(', ')}, got "${raw}"`);
    }
    return raw;
}
/** Runs one fleet action with the switch check, the state directory and gh; prints its result or the error. */
function runFleet(action) {
    if (!fleetEnabled()) {
        console.error(SWITCH_HINT);
        process.exitCode = 1;
        return;
    }
    try {
        const ctx = {
            // No explicit root: getOmcRoot() anchors at the worktree, so running from a subdirectory shares one registry.
            stateDir: join(getOmcRoot(), 'state'),
            gh: defaultGhRunner,
            settings: readFleetSettings(),
            now: Date.now(),
            enabled: true,
        };
        console.log(action(ctx));
    }
    catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
}
export function fleetCommand() {
    const cmd = new Command('fleet');
    cmd.description('Registry of PRs under the PR fix loop, with escalation to a human (requires OMC_FLEET=1)');
    cmd
        .command('record')
        .description('Record one fix-loop round for a PR (the first record takes the PR over; the stop escalates it)')
        .requiredOption('--repo <[HOST/]owner/repo>', 'repository of the PR')
        .requiredOption('--pr <number>', 'PR number')
        .requiredOption('--round <number>', 'fix-loop round number (1-based)')
        .requiredOption('--verdict <verdict>', `round verdict: ${FLEET_VERDICTS.join(', ')}`)
        .action((options) => {
        runFleet((ctx) => {
            const pr = positiveInteger(options.pr, '--pr');
            const round = positiveInteger(options.round, '--round');
            const verdict = parseVerdict(options.verdict);
            const { entry, recorded } = recordFleetRoundOutcome(ctx, { repo: options.repo, pr, round, verdict });
            const stop = entry.needsHumanAt ? '; escalated to a human (omc:needs-human), stop the loop' : '';
            const counts = `${entry.rounds} rounds, ${entry.consecutiveFailures} failed in a row${stop}`;
            // A stop another state root escalated is adopted without counting this round: the output must say so.
            if (!recorded)
                return `round not recorded for ${options.repo}#${pr}: the stop was adopted from another state root; ${counts}`;
            return `recorded round ${round} for ${options.repo}#${pr}: ${counts}`;
        });
    });
    cmd
        .command('rearm')
        .description('Clear a PR escalation: remove omc:needs-human, restore omc:takeover, reset the round counts')
        .requiredOption('--repo <[HOST/]owner/repo>', 'repository of the PR')
        .requiredOption('--pr <number>', 'PR number')
        .action((options) => {
        runFleet((ctx) => {
            const pr = positiveInteger(options.pr, '--pr');
            rearmFleetPr(ctx, options.repo, pr);
            return `re-armed ${options.repo}#${pr}: omc:needs-human removed, omc:takeover restored, rounds reset to 0`;
        });
    });
    cmd
        .command('list')
        .description('List open PRs under omc:takeover with their state: working, conflicting, ci-red, idle, needs-human')
        .option('--repo <[HOST/]owner/repo>', 'repository (defaults to the current one)')
        .option('--json', 'print the rows as JSON', false)
        .action((options) => {
        runFleet((ctx) => {
            const repo = resolveFleetRepo(ctx, options.repo);
            // A PR title is written by its author: terminal controls and bidi marks are escaped before printing, in both formats.
            const rows = listFleetPrs(ctx, repo).map((row) => ({ ...row, title: terminalText(row.title) }));
            if (options.json)
                return JSON.stringify(rows, null, 2);
            if (rows.length === 0)
                return `no open PR under ${FLEET_TAKEOVER_LABEL} in ${repo}`;
            return rows.map((row) => `${row.repo}#${row.pr}\t${row.state}\t${row.title}`).join('\n');
        });
    });
    cmd
        .command('sweep')
        .description('Release takeovers of PRs stopped longer than OMC_FLEET_AUTO_RELEASE_DAYS (default 3); needs-human stays; at most 3 per run')
        .option('--repo <[HOST/]owner/repo>', 'repository (defaults to the current one)')
        .action((options) => {
        runFleet((ctx) => {
            const repo = resolveFleetRepo(ctx, options.repo);
            const outcomes = sweepFleetPrs(ctx, repo);
            if (outcomes.length === 0)
                return `no takeover to release in ${repo}`;
            return outcomes.map((o) => `${repo}#${o.pr}\t${o.action}\t${o.reason}`).join('\n');
        });
    });
    return cmd;
}
