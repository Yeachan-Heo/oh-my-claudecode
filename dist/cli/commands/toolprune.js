import { applyTools, proposeTools, quietCheck, readStats, restoreTools, toolPruneMode, toolPruneProjectKey, toolPruneThresholds, } from '../../../scripts/lib/toolprune.mjs';
export const TOOLPRUNE_HELP = `omc toolprune - Propose and apply deny rules for tools no recent session of this project used (OMC_TOOLPRUNE)

Usage: omc toolprune status|propose|apply|restore

  status    Show the mode, the thresholds and whether the project is quiet (read only)
  propose   List the unused tools (needs OMC_TOOLPRUNE=propose or apply)
  apply     Write their deny rules to .claude/settings.local.json (needs OMC_TOOLPRUNE=apply;
            refused while a session of this project was active within OMC_TOOLPRUNE_QUIET_MINUTES)
  restore   Remove the deny rules apply added; rules you wrote stay. With OMC_TOOLPRUNE=apply still set,
            the next quiet SessionStart writes them again`;
/** Runs one `omc toolprune` subcommand and returns the exit code. */
export function toolpruneCommand(args, options = {}) {
    const env = options.env ?? process.env;
    const project = toolPruneProjectKey(options.cwd ?? process.cwd(), env);
    const mode = toolPruneMode(env);
    const thresholds = toolPruneThresholds(env);
    const stats = readStats(options.statsFile);
    const subcommand = args[0];
    switch (subcommand) {
        case 'status': {
            const quiet = quietCheck(stats, project, { quietMinutes: thresholds.quietMinutes });
            console.log(`mode: ${mode}`);
            console.log(`sessions: the last ${thresholds.sessions} with at least ${thresholds.minCalls} calls each`);
            console.log(`quiet: ${quiet.ok ? 'yes' : 'no'}`);
            return 0;
        }
        case 'propose': {
            if (mode === 'off') {
                console.error('omc toolprune propose needs OMC_TOOLPRUNE=propose or apply');
                return 1;
            }
            const proposal = proposeTools(stats, project, thresholds);
            if (proposal.length === 0) {
                console.log(`No tool is unused in the last ${thresholds.sessions} sessions of this project with at least ${thresholds.minCalls} calls each.`);
                return 0;
            }
            console.log('Unused in the last sessions of this project (apply writes their deny rules):');
            for (const tool of proposal)
                console.log(`  ${tool}`);
            return 0;
        }
        case 'apply': {
            if (mode !== 'apply') {
                console.error('omc toolprune apply needs OMC_TOOLPRUNE=apply');
                return 1;
            }
            const quiet = quietCheck(stats, project, { quietMinutes: thresholds.quietMinutes });
            if (!quiet.ok) {
                console.error(`omc toolprune apply refused: ${quiet.message}`);
                return 1;
            }
            const result = applyTools(project, proposeTools(stats, project, thresholds));
            if (!result.ok) {
                console.error(`omc toolprune apply refused: ${result.message}`);
                return 1;
            }
            console.log(result.added.length > 0
                ? `Added ${result.added.length} deny rule(s) to .claude/settings.local.json: ${result.added.join(', ')}`
                : 'Nothing to apply: the proposal is already in place.');
            return 0;
        }
        case 'restore': {
            const result = restoreTools(project);
            if (!result.ok) {
                console.error(`omc toolprune restore refused: ${result.message}`);
                return 1;
            }
            if (result.removed.length > 0) {
                console.log(`Removed ${result.removed.length} deny rule(s) added by apply: ${result.removed.join(', ')}`);
            }
            if (result.unrecorded.length > 0) {
                console.log(`No record of the deny rules apply added, but .claude/settings.local.json denies candidate tool(s): ${result.unrecorded.join(', ')}. Restore does not remove rules it cannot tie to apply; remove them from permissions.deny by hand if apply added them.`);
            }
            if (result.legacy.length > 0) {
                console.log(`An older version recorded these rules in .omc/state/toolprune.json, and .claude/settings.local.json still denies them: ${result.legacy.join(', ')}. Restore does not remove them and does not change that file; remove them from permissions.deny by hand if apply added them.`);
            }
            if (result.removed.length === 0 && result.unrecorded.length === 0 && result.legacy.length === 0) {
                console.log('Nothing to restore.');
            }
            if (result.removed.length > 0 && mode === 'apply') {
                console.log('OMC_TOOLPRUNE=apply is still set: the next quiet SessionStart writes these rules again. Unset OMC_TOOLPRUNE to keep them off.');
            }
            return 0;
        }
        case 'help':
        case '--help':
        case '-h':
            console.log(TOOLPRUNE_HELP);
            return 0;
        default:
            console.error(subcommand === undefined
                ? TOOLPRUNE_HELP
                : `Unknown subcommand "${subcommand}".\n${TOOLPRUNE_HELP}`);
            return 1;
    }
}
