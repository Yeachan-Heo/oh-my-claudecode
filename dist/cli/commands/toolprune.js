import { join } from 'node:path';
import { applyTools, proposeTools, quietCheck, readStats, restoreTools, toolPruneMode, toolPruneProjectKey, toolPruneRestoreDirs, toolPruneSettingsDir, toolPruneThresholds, } from '../../../scripts/lib/toolprune.mjs';
export const TOOLPRUNE_HELP = `omc toolprune - Propose and apply deny rules for tools no recent session of this project used (OMC_TOOLPRUNE)

Usage: omc toolprune status|propose|apply|restore

  status    Show the mode, the thresholds and whether the project is quiet (read only)
  propose   List the unused tools (needs OMC_TOOLPRUNE=propose or apply)
  apply     Write their deny rules to .claude/settings.local.json: of the session directory, or of the project root
            outside a Claude session (needs OMC_TOOLPRUNE=apply;
            refused while a session of this project was active within OMC_TOOLPRUNE_QUIET_MINUTES)
  restore   Remove the deny rules apply added; rules you wrote stay. With OMC_TOOLPRUNE=apply still set,
            the next quiet SessionStart writes them again`;
/** Runs one `omc toolprune` subcommand and returns the exit code. */
export function toolpruneCommand(args, options = {}) {
    const env = options.env ?? process.env;
    // The same project root SessionStart and the statistics use, so `omc toolprune` from a subdirectory acts on the repository.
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
            // Inside a Claude session the rules go to its start directory. Outside one (no CLAUDE_PROJECT_DIR, no CLAUDE_PID) they go to
            // the project root, so a call from a subdirectory writes the file that the repository's sessions read.
            const settingsDir = (env.CLAUDE_PROJECT_DIR || env.CLAUDE_PID) ? toolPruneSettingsDir(options.cwd ?? process.cwd(), env) : project;
            const result = applyTools(settingsDir, proposeTools(stats, project, thresholds));
            if (!result.ok) {
                console.error(`omc toolprune apply refused: ${result.message}`);
                return 1;
            }
            const settingsFile = join(settingsDir, '.claude', 'settings.local.json');
            console.log(result.added.length > 0
                ? `Added ${result.added.length} deny rule(s) to ${settingsFile}: ${result.added.join(', ')}`
                : 'Nothing to apply: the proposal is already in place.');
            return 0;
        }
        case 'restore': {
            // The state may sit in the session directory (this version) or in its project root (earlier versions).
            const dirs = toolPruneRestoreDirs(options.cwd ?? process.cwd(), env);
            const result = restoreTools(dirs);
            if (!result.ok) {
                console.error(`omc toolprune restore refused: ${result.message}`);
                if (result.removed.length > 0)
                    console.error(`Removed before the refusal: ${result.removed.join(', ')}`);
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
                console.log(`Nothing to restore in ${dirs.join(', ')}.`);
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
