#!/usr/bin/env node

/**
 * Oh-My-ClaudeCode CLI
 *
 * Command-line interface for the OMC multi-agent system.
 *
 * Commands:
 * - run: Start an interactive session
 * - config: Show or edit configuration
 * - setup: Sync all OMC components (hooks, agents, skills)
 */

import './settings-env.js';
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { installCrashHandlers } from '../../scripts/lib/crash-log.cjs';
import { Command, CommanderError, Option } from 'commander';
import chalk from 'chalk';
import { join } from 'path';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { OMC_PLUGIN_ROOT_ENV } from '../lib/env-vars.js';
import {
  loadConfig,
  getConfigPaths,
} from '../config/loader.js';

import {
  checkForUpdates,
  performUpdate,
  formatUpdateNotification,
  getInstalledVersion,
  reconcileUpdateRuntime,
  silentAutoUpdate,
  CONFIG_FILE,
  type OMCConfig,
} from '../features/auto-update.js';
import {
  install as installOmc,
  isInstalled,
  hasEnabledOmcPlugin,
  hasPluginProvidedSkillFiles,
  getInstallInfo
} from '../installer/index.js';
import { ensureContainedFsAddon } from '../installer/contained-fs-addon.js';
import { getPackageDir } from '../utils/package-dir.js';
import { DEFAULT_POLL_INTERVAL_SECONDS } from '../features/rate-limit-wait/types.js';
import {
  waitCommand,
  waitStatusCommand,
  waitDaemonCommand,
  waitDetectCommand
} from './commands/wait.js';
import { doctorConflictsCommand } from './commands/doctor-conflicts.js';
import { connectorsCommand } from './commands/connectors.js';
import { escalateCommand } from './commands/escalate.js';
import { acpCommand, reportAcpError } from './commands/acp.js';
import { budgetCommand } from './commands/budget.js';
import { usageReportCommand } from './commands/usage-report.js';
import { ralphCommand } from './commands/ralph.js';
import { refineCommand } from './commands/refine.js';
import { doctorTeamRoutingCommand } from './commands/doctor-team-routing.js';
import { consentGrantCommand, consentListCommand, consentRevokeCommand } from './commands/consent.js';
import { doctorProcessesCommand } from './commands/doctor-processes.js';
import { doctorProvidersCommand } from './commands/doctor-providers.js';
import { doctorPushCommand } from './commands/doctor-push.js';
import { doctorJevCommand } from './commands/doctor-jev.js';
import { doctorPolicyCommand } from './commands/doctor-policy.js';
import { crashListCommand, crashReportCommand, crashShowCommand, printCrashReport } from './commands/crash.js';
import { doctorBinaryCommand } from './commands/doctor-binary.js';
import { doctorMcpCommand } from './commands/doctor-mcp.js';
import { doctorGrepContextCommand } from './commands/doctor-grep-context.js';
import { doctorClaudeMdCommand } from './commands/doctor-claude-md.js';
import { doctorCacheCommand } from './commands/doctor-cache.js';
import { jevStatusCommand } from './commands/jev-status.js';
import { runTmpCommand, type TmpAction, type TmpResult } from './commands/tmp.js';
import { githubAccountClearCommand, githubAccountSetCommand, githubAccountShowCommand } from './commands/github-account.js';
import { deliveryCheckCommand } from './commands/delivery.js';
import { kmCommand } from './commands/km.js';
import { docsExportCommand } from './commands/docs-export.js';
import { whatsNewList, whatsNewRecord } from './commands/whats-new.js';
import { featuresCommand } from './commands/features.js';
import {
  jevOnnxDownloadCommand,
  jevOnnxInstallRuntimeCommand,
  jevOnnxModelsCommand,
  jevOnnxProbeCommand,
  jevOnnxServeCommand,
  jevOnnxVerifyCommand,
} from './commands/jev-onnx.js';
import { presenceCommand } from './commands/presence.js';
import {
  compressDiscoverCommand,
  compressRulesExplainCommand,
  compressRulesTestCommand,
  compressRulesValidateCommand,
  compressSimulateCommand,
  compressStatsCommand,
  compressTrustCommand,
} from './commands/compress.js';
import { advisorCommand } from './commands/advisor.js';
import { secretCommand } from './commands/secret.js';
import { prPrecheckCommand } from './commands/pr-precheck.js';
import { verifyPrCommand } from './commands/verify-pr.js';
import { capabilitiesCheckCommand, capabilitiesLockCommand } from './commands/capabilities.js';
import { tddGuardInitCommand } from './commands/tdd-guard.js';
import { factcheckClaimsCommand, factcheckReadinessCommand } from './commands/factcheck.js';
import { locksCommand } from './commands/file-claims.js';
import { acceptPublicBoundaryRulesCommand, publicCheckCommand } from './commands/public-check.js';
import { secretsAuditCommand, secretsCheckCommand } from './commands/secrets.js';
import { buildPolicyCommand } from './commands/policy.js';
import { buildDelegateCommand } from './commands/delegate.js';
import { hookIntegrityStoreCommand, hookIntegrityVerifyCommand } from './commands/hook-integrity.js';
import { sessionSearchCommand } from './commands/session-search.js';
import { parsePrNumberOption, prBindCommand, prListCommand, prUnbindCommand } from './commands/pr.js';
import { registerMeetCommand } from './commands/meet.js';
import { registerInferCommand } from './commands/infer.js';
import { sessionFrictionReportCommand } from './commands/session-friction-report.js';
import { memoryDirectivesListCommand, memoryDirectivesRemoveCommand } from './commands/memory-directives.js';
import { captureTerminalCommand } from './commands/capture-terminal.js';
import { sessionImportCommand } from './commands/session-import.js';
import {
  backupCompareCommand,
  backupExportCommand,
  backupReceiptCommand,
  backupRestoreCommand,
  backupVerifyCommand,
} from './commands/backup.js';
import { memoryInboxAcceptCommand, memoryInboxListCommand, memoryInboxRejectCommand, type InboxKind } from './commands/memory-inbox.js';
import { resolveMemoryUtilityRoot, resolveProjectMemoryRoot, resolveReportRoot } from '../hooks/project-memory/root.js';
import { recoverAutoCommand, recoverDismissCommand, recoverListCommand, recoverResumeCommand } from './commands/recover.js';
import { serviceCommand } from './commands/service.js';
import { queueRunCommand, queueStatusCommand } from './commands/queue.js';
import { annotateRenderCommand } from './commands/annotate.js';
import { registerMemoryCorpusCommand } from './commands/memory-corpus.js';
import { registerMemoryBundleCommands } from './commands/memory-bundle.js';
import { applySettingsMemorySwitch, registerMemoryPublishCommands } from './commands/memory-publish.js';
import { registerMemoryBackupCommands } from './commands/memory-backup.js';
import { registerMemoryChangesCommand } from './commands/memory-changes.js';
import { registerMemoryRelocateCommand } from './commands/memory-relocate.js';
import { registerMemoryModeCommand } from './commands/memory-mode.js';
import { registerMemoryEntryCommands } from './commands/memory-entry.js';
import { registerMemoryProjectsCommands } from './commands/memory-projects.js';
import { registerMemoryDeleteCommand } from './commands/memory-delete.js';
import { registerMemoryShareCommand } from './commands/memory-share.js';
import { registerMemorySemanticCommands } from './commands/memory-semantic.js';
import { registerMediaMemoryCommand } from './commands/media-memory.js';
import { resolveSessionStateAnchor } from '../lib/worktree-paths.js';
import {
  commandGlobalWiki,
  commandMemoryRoot,
  registerMemoryConsolidateCommand,
  memoryDiagnoseCommand,
  memoryHistoryCommand,
  memoryReportCommand,
  memoryForgetCommand,
  memoryIndexCommand,
  memoryResetCommand,
  memorySearchCommand,
  memoryStatusCommand,
} from './commands/memory.js';
import { instructionsCommand } from './commands/instructions.js';
import { sessionTimelineCommand } from './commands/session-timeline.js';
import { sessionTurnsCommand } from './commands/session-turns.js';
import { sessionUsageCommand } from './commands/session-usage.js';
import { sessionCompareCommand } from './commands/session-compare.js';
import { sessionExportCommand } from './commands/session-export.js';
import { sessionDiscoverCommand } from './commands/session-discover.js';
import { SPARKSHELL_USAGE, sparkshellCommand } from './commands/sparkshell.js';
import { runAutoMemoryCommand } from './commands/memory-auto.js';
import { runTuneCommand } from './commands/tune.js';
import { sessionGradeCommand, sessionGradesCommand } from './commands/session-grade.js';
import {
  sessionArchiveCommand,
  sessionArchivedCommand,
  sessionOpenCommand,
  sessionPruneCommand,
  sessionRestoreCommand,
} from './commands/session-archive.js';
import { jqCommand, JQ_USAGE } from './commands/jq.js';
import { memoryRecallLogCommand } from './commands/memory-recall.js';
import { memoryUtilityCommand } from './commands/memory-utility.js';
import { memoryPalaceCommand } from './commands/memory-palace.js';
import { sessionStuckCommand } from './commands/session-stuck.js';
import { reviewNotifyDrainCommand, reviewNotifySendCommand, reviewNotifyStatusCommand } from './commands/review-notify.js';
import { larkDocsReplyCommand, larkDocsSyncCommand, larkKanbanSyncCommand, larkInboxAckCommand, larkInboxCatchUpCommand, larkInboxListCommand, larkInboxReplyCommand } from './commands/lark.js';
import { qualityGatesListCommand } from './commands/quality-gates.js';
import { finalizeCheck, finalizeInit, finalizeRecordReview, finalizeRequire, finalizeRun } from './commands/finalize.js';
import { operateObserve, operateResume, operateStart, operateStatus, operateStop } from './commands/operate.js';
import { OPERATE_DEFAULTS } from '../operate/state.js';
import {
  toolPolicyGuardSet,
  toolPolicyList,
  toolPolicyMode,
  toolPolicyPackAdd,
  toolPolicyPackRemove,
  toolPolicyReview,
  toolPolicySetEnabled,
  toolPolicyShowTarget,
  toolPolicyBacktest,
  toolPolicyStatus,
  toolPolicyTest,
  toolPolicyTrust,
} from './commands/tool-policy.js';
import { disciplineCommand } from './commands/discipline.js';
import { ciEvidenceChallenge, ciEvidenceCollect, ciEvidenceSign, ciEvidenceVerify } from '../lib/ci-evidence/commands.js';
import { teamCommand } from './commands/team.js';
import { stackCommand } from './commands/stack.js';
import { ralphthonCommand } from './commands/ralphthon.js';
import { ultragoalCommand, ULTRAGOAL_HELP } from './commands/ultragoal.js';
import { plansCommand, plansCommandEnabled } from './commands/plans.js';
import { resourcesCommand, resourcesCommandEnabled } from './commands/resources.js';
import { reviewCommand, reviewHelp } from './commands/review.js';
import { extragoalCommand, EXTRAGOAL_HELP } from './commands/extragoal.js';
import { planAttestCommand } from './commands/plan-attest.js';
import { skillStatesCommand, SKILLS_HELP } from './commands/skill-states.js';
import {
  changeWindowInstall,
  changeWindowList,
  changeWindowRecord,
  changeWindowReconcile,
  changeWindowResolve,
  changeWindowStatus,
  changeWindowUninstall,
  changeWindowVerify,
} from './commands/change-window.js';
import { hintCommand, HINT_HELP } from './hint.js';
import { aliasRetirementCommand, ALIAS_RETIREMENT_HELP } from './commands/alias-retirement.js';
import { skillCuratorCommand } from './commands/skill-curator.js';
import { moaCommand, MOA_HELP } from './commands/moa.js';
import { toolpruneCommand, TOOLPRUNE_HELP } from './commands/toolprune.js';
import {
  teleportCommand,
  teleportListCommand,
  teleportRemoveCommand
} from './commands/teleport.js';
import { refsCommand } from './commands/refs.js';
import { publishCommand } from './commands/publish.js';
import { integrationBranchCommand } from './commands/integration-branch.js';
import { registerCheckCommand } from './commands/change-check.js';

import { getRuntimePackageVersion } from '../lib/version.js';
import { resolvePluginDirArg } from '../lib/plugin-dir.js';
import { launchCommand } from './launch.js';
import { describeActiveModelProfile, runModelProfileCommand } from './model-profile.js';
import { interopCommand } from './interop.js';
import { runAskCommand, ASK_USAGE } from './ask.js';
import { codexDiscoveryWarnings, MODELS_USAGE, modelsCommand } from './commands/models.js';
import { asideCommand } from './aside.js';
import { adaptCommand, ADAPT_OPS, ADAPT_TARGETS } from './commands/adapt.js';
import { graphCommand } from './graph.js';
import { semanticIndexCommand } from './semantic-index.js';
import { checkpointCommand } from './checkpoint.js';
import { worktreeCommand } from './commands/worktree.js';
import { undoCommand } from './undo.js';
import { rollbackPacketCommand } from './rollback-packet.js';
import { sandboxCommand } from './sandbox.js';
import { lookoutCommand } from './lookout.js';
import { mcpFilterCommand } from './mcp-filter.js';
import { intakeCommand } from './commands/intake.js';
import { rtkCheckCommand } from './commands/rtk-check.js';
import { fleetCommand } from './commands/fleet.js';
import { goalCommand } from './commands/goal.js';
import { cronCommand } from './commands/cron.js';
import { boardCommand } from './commands/board.js';
import { teamReportCommand } from './commands/team-report.js';
import { gateCommand } from './commands/gate.js';
import { modelCostCommand } from './commands/model-cost.js';
import { councilCommand } from './commands/council.js';
import { repoRecapCommand } from './commands/repo-recap.js';
import { trackerCommand, trackerSwitchOn } from './commands/tracker.js';
import { factoryCommand } from './commands/factory.js';
import { serveCommand } from './commands/serve.js';
import { observeCommand } from './commands/observe.js';
import { referencesCommand } from './commands/references.js';
import { webchatCommand } from './commands/webchat.js';
import { watchCommand } from './commands/watch.js';
import { eventWatchCommand } from './commands/event-watch.js';
import { eventRulesCommand } from './commands/event-rules.js';
import { a2aCommand } from './commands/a2a.js';
import { sshCommand } from './commands/ssh.js';
import { egressTunnelCommand } from './commands/egress-tunnel.js';
import { mcpCommand } from './commands/mcp-registry.js';
import { mobileCommand } from './commands/mobile.js';
import { addMcpCallCommands } from './commands/mcp-call.js';
import { addMcpStaleCommand } from './commands/mcp-stale.js';
import { addMcpShareCommand } from './commands/mcp-share.js';
import { remoteCommand } from './commands/remote.js';
import { guiCommand } from './commands/gui.js';
import { registerTermCommand } from './commands/term.js';
import { verifyTreeCommand } from '../verify-tree/command.js';
import { toolsCommand } from './commands/tools-serve.js';
import { voiceCommand } from './commands/voice-serve.js';
import { phoneCommand } from './commands/phone.js';
import { createClaudeDriver } from '../phone/drivers/claude.js';
import { bridgeAccess } from '../phone/drivers/bridge-access.js';
import { profileCommand } from './commands/profile.js';
import { channelCommand } from './commands/channel.js';
import { commitmentsCommand } from './commands/commitments.js';
import { msgraphCommand } from './commands/msgraph.js';
import { channelsCommand } from './commands/channels.js';
import { prWatchCommand } from './commands/pr-watch.js';
import { warnIfWin32 } from './win32-warning.js';
import { autoresearchCommand } from './autoresearch.js';
import { parseHudWatchInterval, runHudWatchLoop } from './hud-watch.js';
import { integerOption } from './utils/integer-option.js';
import { removedCommand } from './removed-command.js';
import { isTelemetryEnabled } from '../../scripts/lib/update-telemetry.mjs';
import { migrateCommand } from './commands/migrate.js';
import { notifyCommand } from './commands/notify.js';
import { setupWhatsApp } from '../notifications/whatsapp-consent.js';
import { ledgerQueryCommand, ledgerStatusCommand, ledgerVerifyCommand } from './commands/ledger.js';
import { doctorHeadroomCommand, headroomCommand } from './commands/headroom.js';
import { relayCommand } from './commands/relay.js';
import { addConfigSchema } from './config-schema.js';
import { suggestCommand } from './command-typo.js';

hardenWindowsExeSearch();

const version = getRuntimePackageVersion();

/**
 * Apply a --plugin-dir option value: resolve to absolute path, warn if it
 * disagrees with a pre-existing OMC_PLUGIN_ROOT env var, then set the env var
 * so all subsequent code in this process sees the correct plugin root.
 *
 * No-op when `rawPath` is undefined/empty (option was not passed).
 */
export function applyPluginDirOption(rawPath: string | undefined): void {
  if (!rawPath) return;
  let resolved: string;
  try {
    resolved = resolvePluginDirArg(rawPath);
  } catch (err) {
    console.error(chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  }
  const existing = process.env[OMC_PLUGIN_ROOT_ENV];
  if (existing && existing !== resolved) {
    console.warn(
      chalk.yellow(
        `Warning: --plugin-dir "${resolved}" overrides ${OMC_PLUGIN_ROOT_ENV}="${existing}"`
      )
    );
  }
  process.env[OMC_PLUGIN_ROOT_ENV] = resolved;
}

// For commands that write the config back: getOMCConfig returns only the fields auto-update knows,
// so writing its result would drop every other key.
function loadConfigForUpdate(): OMCConfig {
  try {
    if (!existsSync(CONFIG_FILE)) return { silentAutoUpdate: false };
    const parsed: unknown = JSON.parse(readFileSync(CONFIG_FILE, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('expected a JSON object');
    }
    return parsed as OMCConfig;
  } catch (error) {
    console.error(chalk.red(`Cannot read ${CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`));
    console.error(chalk.gray('Fix or remove the file, then run this command again.'));
    process.exit(1);
  }
}

// Deprecated commands stay runnable until the next major release; each run says so on stderr.
const DEPRECATED_COMMAND_SUFFIX = ' (deprecated; removed in the next major)';
function warnDeprecatedCommand(name: string, replacement?: string): void {
  const instead = replacement ? ` Use \`${replacement}\` instead.` : '';
  console.error(chalk.yellow(`[omc] \`omc ${name}\` is deprecated and will be removed in the next major.${instead}`));
}

const program = new Command();
installCrashHandlers('cli');

// Win32 platform warning - OMC requires tmux which is not available on native Windows
warnIfWin32();

// Commands registered only with their switch on (the registrations below). Switched off, the name is an unknown command: the default
// action would otherwise pass its words to Claude as the prompt. Keep this list in step with those registrations.
const SWITCHED_COMMANDS: ReadonlySet<string> = new Set([
  'integration-branch',
  'cron',
  'team-report',
  'tracker',
  'plans',
  'mobile',
  'refine',
  'gate',
  'board',
  'resources',
  'usage',
]);

// Default action when running 'omc' with no subcommand
// Forwards all args to launchCommand so 'omc --notify false --madmax' etc. work directly
async function defaultAction() {
  // Pass all CLI args through to launch (strip node + script path)
  const args = process.argv.slice(2);

  // Defensive fallback: wrapper/bridge invocations must preserve explicit ask routing
  // so nested Claude launch checks only apply to actual Claude launches.
  if (args[0] === 'ask') {
    await runAskCommand(args.slice(1));
    return;
  }

  // A switched-off command word is an unknown command, not a prompt for Claude. With its switch on the command parser takes the word before this action.
  if (SWITCHED_COMMANDS.has(args[0])) {
    console.error(`error: unknown command '${args[0]}'`);
    process.exit(1);
  }

  // A single word close to a command name is a mistyped command, not a prompt for Claude.
  const visibleNames = program.createHelp().visibleCommands(program).flatMap((command) => [command.name(), ...command.aliases()]);
  const suggestion = suggestCommand(args, [...visibleNames, 'help']);
  if (suggestion) {
    console.error(`error: unknown command '${args[0]}'. Did you mean 'omc ${suggestion}'?`);
    console.error(`To start Claude with this word as the prompt, run: omc launch ${args[0]}`);
    process.exit(1);
  }

  await launchCommand(args);
}


program
  .name('omc')
  .description('Multi-agent orchestration system for Claude Agent SDK')
  .version(version)
  .enablePositionalOptions()
  .allowUnknownOption()
  .action(defaultAction);

/**
 * Launch command - Native tmux shell launch for Claude Code
 */
program
  .command('launch [args...]')
  .description('Launch Claude Code with native tmux shell integration')
  .allowUnknownOption()
  .addHelpText('after', `
Examples:
  $ omc                                Launch Claude Code
  $ omc --madmax                       Launch with permissions bypass
  $ omc --yolo                         Launch with permissions bypass (alias)
  $ omc --notify false                 Launch without CCNotifier events
  $ omc launch                         Explicit launch subcommand (same as bare omc)
  $ omc launch --madmax                Explicit launch with flags
  $ omc launch --profile work          Launch with the work profile for this launch only

Options:
  --notify <bool>   Enable/disable CCNotifier events. false sets OMC_NOTIFY=0
                    and suppresses all stop/session-start/session-idle notifications.
                    Default: true
  --headroom        Route this session through the local Headroom proxy (omc headroom start).
                    Needs OMC_HEADROOM=1 and ANTHROPIC_API_KEY; disables Remote Control.
  --profile <name>, -P <name>
                    Use the omc profile's config directory for this launch. Without it,
                    the sticky profile from omc profile use applies; without that, the
                    default Claude config directory. A sticky profile that no longer exists
                    stops the launch (fix it with omc profile use <name>).

Environment:
  OMC_NOTIFY=0              Suppress all notifications (set by --notify false)
  OMC_PROFILES_DIR=<dir>    Root of the omc profiles (default: $XDG_CONFIG_HOME/claude-omc/profiles)
`)
  .action(async (args: string[]) => {
    await launchCommand(args);
  });

/**
 * Interop command - Split-pane tmux session with OMC and OMX
 */
program
  .command('interop')
  .description('Launch split-pane tmux session with Claude Code (OMC) and Codex (OMX)')
  .addHelpText('after', `
Requirements:
  - Must be running inside a tmux session (or a Herdr pane / herdr backend)
  - Claude CLI must be installed
  - Codex CLI recommended (graceful fallback if missing)`)
  .action(async () => {
    await interopCommand();
  });

registerMeetCommand(program);
registerInferCommand(program);
registerMediaMemoryCommand(program);


/**
 * Ask command - Run provider advisor prompt (claude|gemini)
 */
program
  .command('ask [args...]')
  .description('Run provider advisor prompt and write an ask artifact')
  .allowUnknownOption()
  .addHelpText('after', `\n${ASK_USAGE}`)
  .action(async (args: string[]) => {
    await runAskCommand(args || []);
  });

/**
 * Jq command - jq with the program built in, for pipelines in Bash (the same run as the jq_query tool)
 */
program
  .command('jq [args...]')
  .description('Run a jq filter on stdin or a file, with jq built in')
  .allowUnknownOption()
  .addHelpText('after', `\n${JQ_USAGE}\n`)
  .action(async (args: string[]) => {
    const result = await jqCommand(args || []);
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.code;
  });

/**
 * Models command - List the models the local codex app-server advertises
 */
program
  .command('models [args...]')
  .description('List the models a provider CLI advertises (omc models discover codex)')
  .allowUnknownOption()
  .addHelpText('after', `\n${MODELS_USAGE}`)
  .action(async (args: string[]) => {
    process.exitCode = await modelsCommand(args || []);
  });

/**
 * Service command - runs wait, recover, event-watch or the reply listener as user services that restart after a failure
 */
program
  .command('service [args...]')
  .description('Run wait, recover, event-watch or the reply listener as user services (systemd on Linux, launchd on macOS, Task Scheduler on Windows)')
  .helpOption(false)
  .allowUnknownOption()
  .passThroughOptions()
  .action(async (args: string[]) => {
    process.exitCode = await serviceCommand(args || []);
  });

/**
 * Aside command - Run the external Aside CLI (explicit opt-in; OMC never installs it)
 */
program
  .command('aside [args...]')
  .description('Run the external Aside CLI (exec, prompt, account, mcp, repl)')
  .helpOption(false)
  .allowUnknownOption()
  .action(async (args: string[]) => {
    process.exitCode = await asideCommand(args || []);
  });
/**
 * Adapt command - Read adapter evidence (herdr, openclaw)
 */
program
  .command('adapt <target> <op>')
  .description(`Read adapter evidence: <target> ${ADAPT_TARGETS.join('|')}, <op> ${ADAPT_OPS.join('|')}`)
  .option('--json', 'Print JSON')
  .action(async (target: string, op: string, options: { json?: boolean }) => {
    process.exitCode = await adaptCommand(target, op, options);
  });


/**
 * Connectors command - read-only source routing (behind OMC_CONNECTORS=1)
 */
program.addCommand(connectorsCommand());
// Document export: renders a Markdown file with a local pandoc (the doc-delivery skill runs it after the user confirms the text).
const docsCmd = program
  .command('docs')
  .description('Document tools');

docsCmd
  .command('export <file>')
  .description('Export a Markdown file to PPTX, DOCX, PDF or Markdown with a local pandoc')
  .requiredOption('--to <format>', 'Output format: pptx, docx, pdf or md')
  .option('--out <path>', 'Output file; its extension must match --to (default: next to the input)')
  .option('--reference-doc <file>', 'Reference document for the pptx or docx styles')
  .option('--force', 'Replace an existing output file')
  .addHelpText('after', `\nRequires pandoc on PATH. PDF also needs typst (preferred) or xelatex.\nExamples:\n  $ omc docs export notes.md --to pptx\n  $ omc docs export notes.md --to pdf --out out/notes.pdf --force`)
  .action((file: string, options: { to: string; out?: string; referenceDoc?: string; force?: boolean }) => {
    process.exit(docsExportCommand(file, options));
  });

/**
 * Sparkshell command - Run one command and print a short model summary of its output (needs OMC_SPARKSHELL=1)
 */
program
  .command('sparkshell [args...]')
  .description('Run a command and print a short model summary of its output (needs OMC_SPARKSHELL=1)')
  .helpOption(false)
  .allowUnknownOption()
  // Commander drops a `--` after the first operand unless options pass through: the wrapped command's own `--` must stay.
  .passThroughOptions()
  .addHelpText('after', `\n${SPARKSHELL_USAGE}`)
  .action(async (args: string[]) => {
    process.exitCode = await sparkshellCommand(args || []);
  });


/**
 * Config command - Show or validate configuration
 */
program
  .command('config')
  .description('Show current configuration')
  .option('-v, --validate', 'Validate configuration')
  .option('-p, --paths', 'Show configuration file paths')
  .option('--add-schema', 'Add the $schema key that points editors at the config schema')
  .option('--project', 'With --add-schema: write the project config (.claude/omc.jsonc) instead of the user config')
  .addHelpText('after', `
Examples:
  $ omc config                   Show current configuration
  $ omc config --validate        Validate configuration files
  $ omc config --paths           Show config file locations
  $ omc config --add-schema      Add $schema to the user config for editor completion
  $ omc config --add-schema --project  Add $schema to the project config

  }`)
  .action(async (options) => {
    if (options.paths) {
      const paths = getConfigPaths();
      console.log(chalk.blue('Configuration file paths:'));
      console.log(`  User:    ${paths.user}`);
      console.log(`  Project: ${paths.project}`);

      console.log(chalk.blue('\nFile status:'));
      console.log(`  User:    ${existsSync(paths.user) ? chalk.green('exists') : chalk.gray('not found')}`);
      console.log(`  Project: ${existsSync(paths.project) ? chalk.green('exists') : chalk.gray('not found')}`);
      return;
    }

    if (options.addSchema) {
      try {
        const result = addConfigSchema({ project: Boolean(options.project), cwd: process.cwd() });
        console.log(result.changed ? `Added $schema to ${result.file}` : `$schema is already set in ${result.file}`);
      } catch (error) {
        console.error(chalk.red(error instanceof Error ? error.message : String(error)));
        process.exitCode = 1;
      }
      return;
    }
    if (options.project) {
      console.error(chalk.red('--project needs --add-schema'));
      process.exitCode = 1;
      return;
    }

    const config = loadConfig();

    if (options.validate) {
      console.log(chalk.blue('Validating configuration...\n'));

      // Check for required fields
      const warnings: string[] = [];
      const errors: string[] = [];

      if (!process.env.ANTHROPIC_API_KEY) {
        warnings.push('ANTHROPIC_API_KEY environment variable not set');
      }

      if (config.mcpServers?.exa?.enabled && !process.env.EXA_API_KEY && !config.mcpServers.exa.apiKey) {
        warnings.push('Exa is enabled but EXA_API_KEY is not set');
      }

      if (process.env.OMC_CODEX_DISCOVERY === '1') {
        warnings.push(...(await codexDiscoveryWarnings(config)));
      }

      if (errors.length > 0) {
        console.log(chalk.red('Errors:'));
        errors.forEach(e => console.log(chalk.red(`  - ${e}`)));
      }

      if (warnings.length > 0) {
        console.log(chalk.yellow('Warnings:'));
        warnings.forEach(w => console.log(chalk.yellow(`  - ${w}`)));
      }

      if (errors.length === 0 && warnings.length === 0) {
        console.log(chalk.green('Configuration is valid!'));
      }

      return;
    }

    console.log(chalk.blue('Current configuration:\n'));
    const activeProfile = describeActiveModelProfile(config);
    if (activeProfile) console.log(chalk.gray(`${activeProfile}\n`));
    // The Exa key may come from EXA_API_KEY, so apiKey values are masked before printing.
    console.log(JSON.stringify(config, (key, value: unknown) => (key === 'apiKey' && typeof value === 'string' && value !== '' ? '***' : value), 2));
  });

/**
 * Config stop-callback subcommand - Configure stop hook callbacks
 */
const _configStopCallback = program
  .command('config-stop-callback <type>')
  .description('Configure stop hook callbacks (file/telegram/discord/slack)')
  .option('--enable', 'Enable callback')
  .option('--disable', 'Disable callback')
  .option('--path <path>', 'File path (supports {session_id}, {date}, {time})')
  .option('--format <format>', 'File format: markdown | json')
  .option('--token <token>', 'Bot token (telegram or discord-bot)')
  .option('--chat <id>', 'Telegram chat ID')
  .option('--webhook <url>', 'Discord webhook URL')
  .option('--channel-id <id>', 'Discord bot channel ID (used with --profile)')
  .option('--tag-list <csv>', 'Replace tag list (comma-separated, telegram/discord only)')
  .option('--add-tag <tag>', 'Append one tag (telegram/discord only)')
  .option('--remove-tag <tag>', 'Remove one tag (telegram/discord only)')
  .option('--clear-tags', 'Clear all tags (telegram/discord only)')
  .option('--profile <name>', 'Named notification profile to configure')
  .option('--show', 'Show current configuration')
  .addHelpText('after', `
Types:
  file       File system callback (saves session summary to disk)
  telegram   Telegram bot notification
  discord    Discord webhook notification
  slack      Slack incoming webhook notification

Profile types (use with --profile):
  discord-bot  Discord Bot API (token + channel ID)
  slack        Slack incoming webhook
  webhook      Generic webhook (POST with JSON body)

Examples:
  $ omc config-stop-callback file --enable --path ${join(getClaudeConfigDir(), 'logs/{date}.md')}
  $ omc config-stop-callback telegram --enable --token <token> --chat <id>
  $ omc config-stop-callback discord --enable --webhook <url>
  $ omc config-stop-callback file --disable
  $ omc config-stop-callback file --show

  # Named profiles (stored in notificationProfiles):
  $ omc config-stop-callback discord --profile work --enable --webhook <url>
  $ omc config-stop-callback telegram --profile work --enable --token <tk> --chat <id>
  $ omc config-stop-callback discord-bot --profile ops --enable --token <tk> --channel-id <id>

  # Select profile at launch:
  $ OMC_NOTIFY_PROFILE=work claude`)
  .action(async (type: string, options) => {
    // When --profile is used, route to profile-based config
    if (options.profile) {
      const profileValidTypes = ['file', 'telegram', 'discord', 'discord-bot', 'slack', 'webhook'];
      if (!profileValidTypes.includes(type)) {
        console.error(chalk.red(`Invalid type for profile: ${type}`));
        console.error(chalk.gray(`Valid types: ${profileValidTypes.join(', ')}`));
        process.exit(1);
      }

      const config = loadConfigForUpdate() as OMCConfig & { notificationProfiles?: Record<string, any> };
      config.notificationProfiles = config.notificationProfiles || {};
      const profileName = options.profile as string;
      const profile = config.notificationProfiles[profileName] || { enabled: true };

      // Show current profile config
      if (options.show) {
        if (config.notificationProfiles[profileName]) {
          console.log(chalk.blue(`Profile "${profileName}" — ${type} configuration:`));
          const platformConfig = profile[type];
          if (platformConfig) {
            console.log(JSON.stringify(platformConfig, null, 2));
          } else {
            console.log(chalk.yellow(`No ${type} platform configured in profile "${profileName}".`));
          }
        } else {
          console.log(chalk.yellow(`Profile "${profileName}" not found.`));
        }
        return;
      }

      let enabled: boolean | undefined;
      if (options.enable) enabled = true;
      else if (options.disable) enabled = false;

      switch (type) {
        case 'discord': {
          const current = profile.discord;
          if (enabled === true && (!options.webhook && !current?.webhookUrl)) {
            console.error(chalk.red('Discord requires --webhook <webhook_url>'));
            process.exit(1);
          }
          profile.discord = {
            ...current,
            enabled: enabled ?? current?.enabled ?? false,
            webhookUrl: options.webhook ?? current?.webhookUrl,
          };
          break;
        }
        case 'discord-bot': {
          const current = profile['discord-bot'];
          if (enabled === true && (!options.token && !current?.botToken)) {
            console.error(chalk.red('Discord bot requires --token <bot_token>'));
            process.exit(1);
          }
          if (enabled === true && (!options.channelId && !current?.channelId)) {
            console.error(chalk.red('Discord bot requires --channel-id <channel_id>'));
            process.exit(1);
          }
          profile['discord-bot'] = {
            ...current,
            enabled: enabled ?? current?.enabled ?? false,
            botToken: options.token ?? current?.botToken,
            channelId: options.channelId ?? current?.channelId,
          };
          break;
        }
        case 'telegram': {
          const current = profile.telegram;
          if (enabled === true && (!options.token && !current?.botToken)) {
            console.error(chalk.red('Telegram requires --token <bot_token>'));
            process.exit(1);
          }
          if (enabled === true && (!options.chat && !current?.chatId)) {
            console.error(chalk.red('Telegram requires --chat <chat_id>'));
            process.exit(1);
          }
          profile.telegram = {
            ...current,
            enabled: enabled ?? current?.enabled ?? false,
            botToken: options.token ?? current?.botToken,
            chatId: options.chat ?? current?.chatId,
          };
          break;
        }
        case 'slack': {
          const current = profile.slack;
          if (enabled === true && (!options.webhook && !current?.webhookUrl)) {
            console.error(chalk.red('Slack requires --webhook <webhook_url>'));
            process.exit(1);
          }
          profile.slack = {
            ...current,
            enabled: enabled ?? current?.enabled ?? false,
            webhookUrl: options.webhook ?? current?.webhookUrl,
          };
          break;
        }
        case 'webhook': {
          const current = profile.webhook;
          if (enabled === true && (!options.webhook && !current?.url)) {
            console.error(chalk.red('Webhook requires --webhook <url>'));
            process.exit(1);
          }
          profile.webhook = {
            ...current,
            enabled: enabled ?? current?.enabled ?? false,
            url: options.webhook ?? current?.url,
          };
          break;
        }
        case 'file': {
          console.error(chalk.yellow('File callbacks are not supported in notification profiles.'));
          console.error(chalk.gray('Use without --profile for file callbacks.'));
          process.exit(1);
          break;
        }
      }

      config.notificationProfiles[profileName] = profile;

      try {
        writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
        console.log(chalk.green(`\u2713 Profile "${profileName}" — ${type} configured`));
        console.log(JSON.stringify(profile[type], null, 2));
      } catch (error) {
        console.error(chalk.red('Failed to write configuration:'), error);
        process.exit(1);
      }
      return;
    }

    // Legacy (non-profile) path
    console.error(chalk.yellow('Deprecated: omc config-stop-callback has no replacement command and will be removed in the next major release.'));
    const validTypes = ['file', 'telegram', 'discord', 'slack'];
    if (!validTypes.includes(type)) {
      console.error(chalk.red(`Invalid callback type: ${type}`));
      console.error(chalk.gray(`Valid types: ${validTypes.join(', ')}`));
      process.exit(1);
    }

    const config = loadConfigForUpdate();
    config.stopHookCallbacks = config.stopHookCallbacks || {};

    // Show current config
    if (options.show) {
      const current = config.stopHookCallbacks[type as keyof typeof config.stopHookCallbacks];
      if (current) {
        console.log(chalk.blue(`Current ${type} callback configuration:`));
        console.log(JSON.stringify(current, null, 2));
      } else {
        console.log(chalk.yellow(`No ${type} callback configured.`));
      }
      return;
    }

    // Determine enabled state
    let enabled: boolean | undefined;
    if (options.enable) {
      enabled = true;
    } else if (options.disable) {
      enabled = false;
    }

    const hasTagListChanges = options.tagList !== undefined
      || options.addTag !== undefined
      || options.removeTag !== undefined
      || options.clearTags;

    const parseTagList = (value: string): string[] => value
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);

    const resolveTagList = (currentTagList?: string[]): string[] => {
      let next = options.tagList !== undefined
        ? parseTagList(options.tagList)
        : [...(currentTagList ?? [])];

      if (options.clearTags) {
        next = [];
      }

      if (options.addTag !== undefined) {
        const tagToAdd = String(options.addTag).trim();
        if (tagToAdd && !next.includes(tagToAdd)) {
          next.push(tagToAdd);
        }
      }

      if (options.removeTag !== undefined) {
        const tagToRemove = String(options.removeTag).trim();
        if (tagToRemove) {
          next = next.filter((tag) => tag !== tagToRemove);
        }
      }

      return next;
    };

    // Update config based on type
    switch (type) {
      case 'file': {
        const current = config.stopHookCallbacks.file;
        config.stopHookCallbacks.file = {
          ...current,
          enabled: enabled ?? current?.enabled ?? false,
          path: options.path ?? current?.path ?? join(getClaudeConfigDir(), 'session-logs/{session_id}.md'),
          format: (options.format as 'markdown' | 'json') ?? current?.format ?? 'markdown',
        };
        break;
      }

      case 'telegram': {
        const current = config.stopHookCallbacks.telegram;
        if (enabled === true && (!options.token && !current?.botToken)) {
          console.error(chalk.red('Telegram requires --token <bot_token>'));
          process.exit(1);
        }
        if (enabled === true && (!options.chat && !current?.chatId)) {
          console.error(chalk.red('Telegram requires --chat <chat_id>'));
          process.exit(1);
        }
        config.stopHookCallbacks.telegram = {
          ...current,
          enabled: enabled ?? current?.enabled ?? false,
          botToken: options.token ?? current?.botToken,
          chatId: options.chat ?? current?.chatId,
          tagList: hasTagListChanges ? resolveTagList(current?.tagList) : current?.tagList,
        };
        break;
      }

      case 'discord': {
        const current = config.stopHookCallbacks.discord;
        if (enabled === true && (!options.webhook && !current?.webhookUrl)) {
          console.error(chalk.red('Discord requires --webhook <webhook_url>'));
          process.exit(1);
        }
        config.stopHookCallbacks.discord = {
          ...current,
          enabled: enabled ?? current?.enabled ?? false,
          webhookUrl: options.webhook ?? current?.webhookUrl,
          tagList: hasTagListChanges ? resolveTagList(current?.tagList) : current?.tagList,
        };
        break;
      }

      case 'slack': {
        const current = config.stopHookCallbacks.slack;
        if (enabled === true && (!options.webhook && !current?.webhookUrl)) {
          console.error(chalk.red('Slack requires --webhook <webhook_url>'));
          process.exit(1);
        }
        config.stopHookCallbacks.slack = {
          ...current,
          enabled: enabled ?? current?.enabled ?? false,
          webhookUrl: options.webhook ?? current?.webhookUrl,
          tagList: hasTagListChanges ? resolveTagList(current?.tagList) : current?.tagList,
        };
        break;
      }
    }

    // Write config
    try {
      writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
      console.log(chalk.green(`\u2713 Stop callback '${type}' configured`));
      console.log(JSON.stringify(config.stopHookCallbacks[type as keyof typeof config.stopHookCallbacks], null, 2));
    } catch (error) {
      console.error(chalk.red('Failed to write configuration:'), error);
      process.exit(1);
    }
  });

/**
 * Config notify-profile subcommand - List, show, and delete notification profiles
 */
program
  .command('config-notify-profile [name]')
  .description('Manage notification profiles')
  .option('--list', 'List all profiles')
  .option('--show', 'Show profile configuration')
  .option('--delete', 'Delete a profile')
  .addHelpText('after', `
Examples:
  $ omc config-notify-profile --list
  $ omc config-notify-profile work --show
  $ omc config-notify-profile work --delete

  # Create/update profiles via config-stop-callback --profile:
  $ omc config-stop-callback discord --profile work --enable --webhook <url>

  # Select profile at launch:
  $ OMC_NOTIFY_PROFILE=work claude`)
  .action(async (name: string | undefined, options) => {
    const config = loadConfigForUpdate() as OMCConfig & { notificationProfiles?: Record<string, any> };
    const profiles = config.notificationProfiles || {};

    if (options.list || !name) {
      const names = Object.keys(profiles);
      if (names.length === 0) {
        console.log(chalk.yellow('No notification profiles configured.'));
        console.log(chalk.gray('Create one with: omc config-stop-callback <type> --profile <name> --enable ...'));
      } else {
        console.log(chalk.blue('Notification profiles:'));
        for (const pName of names) {
          const p = profiles[pName];
          const platforms = ['discord', 'discord-bot', 'telegram', 'slack', 'webhook']
            .filter((plat) => p[plat]?.enabled)
            .join(', ');
          const status = p.enabled !== false ? chalk.green('enabled') : chalk.red('disabled');
          console.log(`  ${chalk.bold(pName)} [${status}] — ${platforms || 'no platforms'}`);
        }
      }
      const activeProfile = process.env.OMC_NOTIFY_PROFILE;
      if (activeProfile) {
        console.log(chalk.gray(`\nActive profile (OMC_NOTIFY_PROFILE): ${activeProfile}`));
      }
      return;
    }

    if (options.show) {
      if (profiles[name]) {
        console.log(chalk.blue(`Profile "${name}":`));
        console.log(JSON.stringify(profiles[name], null, 2));
      } else {
        console.log(chalk.yellow(`Profile "${name}" not found.`));
      }
      return;
    }

    if (options.delete) {
      if (!profiles[name]) {
        console.log(chalk.yellow(`Profile "${name}" not found.`));
        return;
      }
      delete profiles[name];
      config.notificationProfiles = profiles;
      if (Object.keys(profiles).length === 0) {
        delete config.notificationProfiles;
      }
      try {
        writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
        console.log(chalk.green(`\u2713 Profile "${name}" deleted`));
      } catch (error) {
        console.error(chalk.red('Failed to write configuration:'), error);
        process.exit(1);
      }
      return;
    }

    // Default: show the named profile
    if (profiles[name]) {
      console.log(chalk.blue(`Profile "${name}":`));
      console.log(JSON.stringify(profiles[name], null, 2));
    } else {
      console.log(chalk.yellow(`Profile "${name}" not found.`));
      console.log(chalk.gray('Create it with: omc config-stop-callback <type> --profile ' + name + ' --enable ...'));
    }
  });


removedCommand(program, 'config-star-reminder', 'There is no replacement: the GitHub star request was removed.');

/**
 * Model-profile subcommand - list, show, and activate named model profiles
 */
program
  .command('model-profile [name]')
  .description('Manage named model profiles for agent roles')
  .option('--list', 'List profiles; the active one is marked with *')
  .option('--show', 'Show a profile (default: the active one)')
  .option('--use', 'Make the named profile active in the user config')
  .option('--project', 'With --use, write the active profile to the project config')
  .addHelpText('after', `
Examples:
  $ omc model-profile --list
  $ omc model-profile eco --show
  $ omc model-profile eco --use
  $ omc model-profile eco --use --project

  # One launch only (sets the profile and the main model):
  $ omc launch --model-profile eco`)
  .action((name: string | undefined, options) => {
    const result = runModelProfileCommand(name, options);
    result.stdout.forEach((line) => console.log(line));
    result.stderr.forEach((line) => console.error(chalk.red(line)));
    process.exitCode = result.exitCode;
  });

/**
 * Info command - Show system information
 */
program
  .command('info', { hidden: true })
  .description(`Show system and agent information${DEPRECATED_COMMAND_SUFFIX}`)
  .addHelpText('after', `
Examples:
  $ omc info                     Show agents, features, and MCP servers`)
  .action(async () => {
    warnDeprecatedCommand('info');
    const { createOmcSessionAsync } = await import('../index.js');
    const session = await createOmcSessionAsync();

    console.log(chalk.blue.bold('\nOh-My-ClaudeCode System Information\n'));
    console.log(chalk.gray('━'.repeat(50)));

    console.log(chalk.blue('\nAvailable Agents:'));
    const agents = session.queryOptions.options.agents;
    for (const [name, agent] of Object.entries(agents)) {
      console.log(`  ${chalk.green(name)}`);
      console.log(`    ${chalk.gray(agent.description.split('\n')[0])}`);
    }

    console.log(chalk.blue('\nEnabled Features:'));
    const features = session.config.features;
    if (features) {
      console.log(`  Parallel Execution:      ${features.parallelExecution ? chalk.green('enabled') : chalk.gray('disabled')} (retired: changes no agent)`);
      console.log(`  LSP Tools:               ${features.lspTools ? chalk.green('enabled') : chalk.gray('disabled')}`);
      console.log(`  AST Tools:               ${features.astTools ? chalk.green('enabled') : chalk.gray('disabled')}`);
      console.log(`  Continuation Enforcement:${features.continuationEnforcement ? chalk.green('enabled') : chalk.gray('disabled')}`);
      console.log(`  Auto Context Injection:  ${features.autoContextInjection ? chalk.green('enabled') : chalk.gray('disabled')}`);
    }

    console.log(chalk.blue('\nMCP Servers:'));
    const mcpServers = session.queryOptions.options.mcpServers;
    for (const name of Object.keys(mcpServers)) {
      console.log(`  ${chalk.green(name)}`);
    }

    console.log(chalk.blue('\nMagic Keywords:'));
    console.log(`  Search:    ${chalk.cyan(session.config.magicKeywords?.search?.join(', ') ?? 'search, find, locate')}`);
    console.log(`  Analyze:   ${chalk.cyan(session.config.magicKeywords?.analyze?.join(', ') ?? 'analyze, investigate, examine')}`);

    console.log(chalk.gray('\n━'.repeat(50)));
    console.log(chalk.gray(`Version: ${version}`));
  });

/**
 * Test command - Test prompt enhancement
 */
program
  .command('test-prompt <prompt>', { hidden: true })
  .description(`Test how a prompt would be enhanced${DEPRECATED_COMMAND_SUFFIX}`)
  .addHelpText('after', `
Examples:
  $ omc test-prompt "analyze this code"     See how magic keywords are detected
  $ omc test-prompt "analyze this code"     Test prompt enhancement`)
  .action(async (prompt: string) => {
    warnDeprecatedCommand('test-prompt');
    const { createOmcSessionAsync } = await import('../index.js');
    const session = await createOmcSessionAsync();

    console.log(chalk.blue('Original prompt:'));
    console.log(chalk.gray(prompt));

    const keywords = session.detectKeywords(prompt);
    if (keywords.length > 0) {
      console.log(chalk.blue('\nDetected magic keywords:'));
      console.log(chalk.yellow(keywords.join(', ')));
    }

    console.log(chalk.blue('\nEnhanced prompt:'));
    console.log(chalk.green(session.processPrompt(prompt)));
  });

/**
 * Update command - Check for and install updates
 */
program
  .command('update')
  .description('Check for and install updates')
  .option('-c, --check', 'Only check for updates, do not install')
  .option('-f, --force', 'Force reinstall even if up to date')
  .option('-q, --quiet', 'Suppress output except for errors')
  .option('--standalone', 'Force npm update even in plugin context')
  .option('--clean', 'Purge old plugin cache versions immediately (bypass 24h grace period)')
  .option('--agents', 'Update the agent CLIs that omc team has used and that are not running (with none used yet, every installed agent with a release source)')
  .addOption(new Option('--background', 'Silent update run by the SessionStart hook; prints nothing').hideHelp())
  .addHelpText('after', `
Examples:
  $ omc update                   Check and install updates
  $ omc update --check           Only check, don't install
  $ omc update --force           Force reinstall
  $ omc update --standalone      Force npm update in plugin context
  $ omc update --agents          Update the idle agent CLIs (add --check to only list them)`)
  .action(async (options) => {
    if (options.background) {
      // Started detached by the standalone SessionStart hook: prints nothing, and silentAutoUpdate() writes its own log.
      // It repeats the opt-in and security checks and takes the update lock.
      await silentAutoUpdate().catch(() => null);
      return;
    }
    if (options.agents) {
      const { updateAgents } = await import('../features/agent-cli-updates/install.js');
      let result: Awaited<ReturnType<typeof updateAgents>>;
      try {
        result = await updateAgents({ check: Boolean(options.check) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(chalk.red(`Update failed: ${message}`));
        process.exit(1);
      }
      for (const line of result.lines) {
        if (result.failed) console.error(line);
        else if (!options.quiet) console.log(line);
      }
      if (result.failed) process.exit(1);
      return;
    }
    if (!options.quiet) {
      console.log(chalk.blue('Oh-My-ClaudeCode Update\n'));
    }

    try {
      if (!options.quiet) {
        const installed = getInstalledVersion();
        console.log(chalk.gray(`Current version: ${installed?.version ?? 'unknown'}`));
        console.log(chalk.gray(`Install method: ${installed?.installMethod ?? 'unknown'}`));
        console.log('');
        console.log('Checking for updates...');
      }

      const checkResult = await checkForUpdates();

      if (!checkResult.updateAvailable && !options.force) {
        if (!options.quiet) {
          console.log(chalk.green(`\n✓ You are running the latest version (${checkResult.currentVersion})`));
        }
        for (const note of await announceInstalledDaemonCode()) console.error(note);
        return;
      }

      if (!options.quiet) {
        console.log(formatUpdateNotification(checkResult));
      }

      // If check-only mode, stop here
      if (options.check) {
        if (!options.quiet && checkResult.updateAvailable) {
          console.log(chalk.yellow('\nRun without --check to install the update.'));
        }
        return;
      }

      // Perform the update
      if (!options.quiet) {
        console.log(chalk.blue('\nStarting update...\n'));
      }

      const result = await performUpdate({ verbose: !options.quiet, standalone: options.standalone, clean: options.clean });

      if (result.success) {
        if (!options.quiet) {
          console.log(chalk.green(`\n✓ ${result.message}`));
          console.log(chalk.gray('\nPlease restart your Claude Code session to use the new version.'));
        }
      } else {
        console.error(chalk.red(`\n✗ ${result.message}`));
        if (result.errors) {
          result.errors.forEach(err => console.error(chalk.red(`  - ${err}`)));
        }
        process.exit(1);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(chalk.red(`Update failed: ${message}`));
      console.error(chalk.gray('Try again with "omc update --force", or reinstall with "omc install --force".'));
      process.exit(1);
    }
  });

/**
 * Telemetry command - Show or change anonymous update telemetry (off by default)
 */
program
  .command('telemetry <action>')
  .description('Show or change anonymous update telemetry: status, on, off')
  .addHelpText('after', `
Examples:
  $ omc telemetry status         Show whether update telemetry is enabled
  $ omc telemetry on             Enable update telemetry
  $ omc telemetry off            Disable update telemetry`)
  .action((action: string) => {
    if (action === 'status') {
      if (process.env.OMC_DISABLE_TELEMETRY === '1') {
        // The variable wins over the config file, so a config value of enabled: true is not in effect.
        console.log('Update telemetry: disabled (OMC_DISABLE_TELEMETRY=1 overrides the config)');
        return;
      }
      console.log(isTelemetryEnabled() ? 'Update telemetry: enabled' : 'Update telemetry: disabled');
      return;
    }
    if (action !== 'on' && action !== 'off') {
      console.error(chalk.red(`Expected "status", "on" or "off", got "${action}"`));
      process.exit(1);
    }
    const config = loadConfigForUpdate();
    config.telemetry = { ...config.telemetry, enabled: action === 'on' };
    try {
      writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
    } catch (error) {
      console.error(chalk.red('Failed to write configuration:'), error);
      process.exit(1);
    }
    console.log(chalk.green(`\u2713 Update telemetry ${action === 'on' ? 'enabled' : 'disabled'}`));
    if (action === 'on' && process.env.OMC_DISABLE_TELEMETRY === '1') {
      console.log('  OMC_DISABLE_TELEMETRY=1 keeps it off in this environment.');
    }
  });

/**
 * Announces the installed code to the background daemons and returns the notes about daemons whose code version is unknown.
 * Does nothing and imports nothing unless OMC_DAEMON_HANDOFF=1. Never throws: an update must not fail on it.
 */
async function announceInstalledDaemonCode(): Promise<string[]> {
  if (process.env.OMC_DAEMON_HANDOFF !== '1') return [];
  const daemonCode = await import('../lib/daemon-code.js').catch(() => null);
  if (daemonCode === null) return [];
  try {
    daemonCode.announceDaemonCode(getPackageDir());
  } catch {
    // The announcement is advisory: a state file that cannot be written must not fail the update.
  }
  try {
    return daemonCode.unversionedDaemons();
  } catch {
    return [];
  }
}

/**
 * Update reconcile command - Internal command for post-update reconciliation
 * Called automatically after npm install to ensure hooks/settings are updated with NEW code
 */
program
  .command('update-reconcile', { hidden: true })
  .description('Internal: Reconcile runtime state after update (called by update command)')
  .option('-v, --verbose', 'Show detailed output')
  .option('--skip-grace-period', 'Bypass 24h grace period for cache purge')
  .action(async (options) => {
    try {
      const reconcileResult = reconcileUpdateRuntime({ verbose: options.verbose, skipGracePeriod: options.skipGracePeriod });
      if (!reconcileResult.success) {
        console.error(chalk.red('Reconciliation failed:'));
        if (reconcileResult.errors) {
          reconcileResult.errors.forEach(err => console.error(chalk.red(`  - ${err}`)));
        }
        process.exit(1);
      }
      if (options.verbose) {
        console.log(chalk.green(reconcileResult.message));
      }
      for (const note of await announceInstalledDaemonCode()) console.error(note);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(chalk.red(`Reconciliation error: ${message}`));
      process.exit(1);
    }
  });

/**
 * Version command - Show version information
 */
program
  .command('version')
  .description('Show detailed version information')
  .addHelpText('after', `
Examples:
  $ omc version                  Show version, install method, and commit hash`)
  .action(async () => {
    const installed = getInstalledVersion();

    console.log(chalk.blue.bold('\nOh-My-ClaudeCode Version Information\n'));
    console.log(chalk.gray('━'.repeat(50)));

    console.log(`\n  Package version:   ${chalk.green(version)}`);

    if (installed) {
      console.log(`  Installed version: ${chalk.green(installed.version)}`);
      console.log(`  Install method:    ${chalk.cyan(installed.installMethod)}`);
      console.log(`  Installed at:      ${chalk.gray(installed.installedAt)}`);
      if (installed.lastCheckAt) {
        console.log(`  Last update check: ${chalk.gray(installed.lastCheckAt)}`);
      }
      if (installed.commitHash) {
        console.log(`  Commit hash:       ${chalk.gray(installed.commitHash)}`);
      }
    } else {
      console.log(chalk.yellow('  No installation metadata found'));
      console.log(chalk.gray('  (Run the install script to create version metadata)'));
    }

    console.log(chalk.gray('\n━'.repeat(50)));
    console.log(chalk.gray('\nTo check for updates, run: oh-my-claudecode update --check'));
  });

function printPluginSetupHints(): void {
  if (!hasEnabledOmcPlugin() || !hasPluginProvidedSkillFiles()) return;

  console.log('');
  console.log(chalk.yellow('Configure CLAUDE.md in Claude Code:'));
  console.log('  /oh-my-claudecode:omc-setup --local   # Current project');
  console.log('  /oh-my-claudecode:omc-setup --global  # All projects');
}

/**
 * Install command - Install agents and commands (default: ~/.claude/)
 */
program
  .command('install')
  .description(`Install OMC agents and commands to Claude Code config directory (default: ~/.claude/)${DEPRECATED_COMMAND_SUFFIX}`)
  .option('-f, --force', 'Overwrite existing files')
  .option('-q, --quiet', 'Suppress output except for errors')
  .option('--skip-claude-check', 'Skip checking if Claude Code is installed')
  .addHelpText('after', `
Examples:
  $ omc install                  Install to config directory (default: ~/.claude/)
  $ omc install --force          Reinstall, overwriting existing files
  $ omc install --quiet          Silent install for scripts
  $ CLAUDE_CONFIG_DIR=$HOME/.claude-isolated-workspace omc install  Isolated config directory`)
  .action(async (options) => {
    if (!options.quiet) {
      warnDeprecatedCommand('install', 'omc setup');
      console.log(chalk.blue('╔═══════════════════════════════════════════════════════════╗'));
      console.log(chalk.blue('║         Oh-My-ClaudeCode Installer                        ║'));
      console.log(chalk.blue('║   Multi-Agent Orchestration for Claude Code               ║'));
      console.log(chalk.blue('╚═══════════════════════════════════════════════════════════╝'));
      console.log('');
    }

    // Check if already installed
    if (isInstalled() && !options.force) {
      const info = getInstallInfo();
      if (!options.quiet) {
        console.log(chalk.yellow('OMC is already installed.'));
        if (info) {
          console.log(chalk.gray(`  Version: ${info.version}`));
          console.log(chalk.gray(`  Installed: ${info.installedAt}`));
        }
        console.log(chalk.gray('\nUse --force to reinstall.'));
      }
      return;
    }

    // Run installation
    const result = installOmc({
      force: options.force,
      verbose: !options.quiet,
      skipClaudeCheck: options.skipClaudeCheck
    });

    if (result.success) {
      if (!options.quiet) {
        console.log('');
        console.log(chalk.green('╔═══════════════════════════════════════════════════════════╗'));
        console.log(chalk.green('║         Installation Complete!                            ║'));
        console.log(chalk.green('╚═══════════════════════════════════════════════════════════╝'));
        console.log('');
        console.log(chalk.gray(`Installed to: ${getClaudeConfigDir()}`));
        console.log('');
        console.log(chalk.yellow('Usage:'));
        console.log('  claude                        # Start Claude Code normally');
        console.log('');
        console.log(chalk.yellow('Slash Commands:'));
        console.log('  /omc <task>              # Activate OMC orchestration mode');
        console.log('  /team <task>                  # Coordinated parallel execution');
        console.log('  /deepsearch <query>           # Thorough codebase search');
        console.log('  /analyze <target>             # Deep analysis mode');
        console.log('  /plan <description>           # Start planning with Planner');
        console.log('  /review [plan-path]           # Review plan with Critic');
        console.log('');
        console.log(chalk.yellow('Available Agents (via Task tool):'));
        console.log(chalk.gray('  Base Agents:'));
        console.log('    architect              - Architecture & debugging (Opus)');
        console.log('    document-specialist   - External docs & reference lookup (Sonnet)');
        console.log('    explore             - Fast pattern matching (Haiku)');
        console.log('    designer            - UI/UX specialist (Sonnet)');
        console.log('    writer              - Technical writing (Haiku)');
        console.log('    vision              - Visual analysis (Sonnet)');
        console.log('    critic               - Plan review (Opus)');
        console.log('    analyst               - Pre-planning analysis (Opus)');
        console.log('    debugger            - Root-cause diagnosis (Sonnet)');
        console.log('    executor            - Focused execution (Sonnet)');
        console.log('    planner          - Strategic planning (Opus)');
        console.log('    qa-tester           - Interactive CLI testing (Sonnet)');
        printPluginSetupHints();
      }
    } else {
      console.error(chalk.red(`Installation failed: ${result.message}`));
      if (result.errors.length > 0) {
        result.errors.forEach(err => console.error(chalk.red(`  - ${err}`)));
      }
      console.error(chalk.gray('\nTry "omc install --force" to overwrite existing files.'));
      console.error(chalk.gray('For more diagnostics, run "omc doctor conflicts".'));
      process.exit(1);
    }
  });

/**
 * Wait command - Rate limit wait and auto-resume
 *
 * Zero learning curve design:
 * - `omc wait` alone shows status and suggests next action
 * - `omc wait --start` starts the daemon (shortcut)
 * - `omc wait --stop` stops the daemon (shortcut)
 * - Subcommands available for power users
 */
const waitCmd = program
  .command('wait')
  .description('Rate limit wait and auto-resume (just run "omc wait" to get started)')
  .option('--json', 'Output as JSON')
  .option('--start', 'Start the auto-resume daemon')
  .option('--stop', 'Stop the auto-resume daemon')
  .addHelpText('after', `
Examples:
  $ omc wait                     Show status and suggestions
  $ omc wait --start             Start auto-resume daemon
  $ omc wait --stop              Stop auto-resume daemon
  $ omc wait status              Show detailed rate limit status
  $ omc wait detect              Scan for blocked tmux sessions`)
  .action(async (options) => {
    await waitCommand(options);
  });

waitCmd
  .command('status')
  .description('Show detailed rate limit and daemon status')
  .option('--json', 'Output as JSON')
  .action(async (_options, command) => {
    await waitStatusCommand({ json: command.optsWithGlobals().json });
  });

waitCmd
  .command('daemon <action>')
  .description('Start or stop the auto-resume daemon')
  .option('-v, --verbose', 'Enable verbose logging')
  .option('-f, --foreground', 'Run in foreground (blocking)')
  .option('-i, --interval <seconds>', 'Poll interval in seconds', integerOption(1), DEFAULT_POLL_INTERVAL_SECONDS)
  .addHelpText('after', `
Examples:
  $ omc wait daemon start            Start background daemon
  $ omc wait daemon stop             Stop the daemon
  $ omc wait daemon start -f         Run in foreground`)
  .action(async (action: string, options) => {
    if (action !== 'start' && action !== 'stop') {
      console.error(chalk.red(`Invalid action "${action}". Valid options: start, stop`));
      console.error(chalk.gray('Example: omc wait daemon start'));
      process.exit(1);
    }
    await waitDaemonCommand(action as 'start' | 'stop', {
      verbose: options.verbose,
      foreground: options.foreground,
      interval: options.interval,
    });
  });

waitCmd
  .command('detect')
  .description('Scan for blocked Claude Code sessions in tmux')
  .option('--json', 'Output as JSON')
  .option('-l, --lines <number>', 'Number of pane lines to analyze', integerOption(1), 15)
  .action(async (options, command) => {
    await waitDetectCommand({
      json: command.optsWithGlobals().json,
      lines: options.lines,
    });
  });

program.addCommand(escalateCommand());


/**
 * Teleport command - Quick worktree creation
 *
 * Usage:
 * - `omc teleport '#123'` - Create worktree for issue/PR #123
 * - `omc teleport my-feature` - Create worktree for feature branch
 * - `omc teleport list` - List existing worktrees
 * - `omc teleport remove <path>` - Remove a worktree
 */
const teleportCmd = program
  .command('teleport [ref]')
  .description("Create git worktree for isolated development (e.g., omc teleport '#123')")
  .option('--worktree', 'Create worktree (default behavior, flag kept for compatibility)')
  .option('-p, --path <path>', 'Custom worktree path (default: ~/Workspace/omc-worktrees/)')
  .option('-b, --base <branch>', 'Base branch (default: the default branch of the fork\'s source, else main). Use origin/<branch> to start from your fork')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc teleport '#42'           Create worktree for issue/PR #42
  $ omc teleport add-auth        Create worktree for a feature branch
  $ omc teleport list            List existing worktrees
  $ omc teleport remove ./path   Remove a worktree

Note:
  In many shells, # starts a comment. Quote refs: omc teleport '#42'`)
  .action(async (ref: string | undefined, options) => {
    if (!ref) {
      // No ref provided, show help
      console.log(chalk.blue('Teleport - Quick worktree creation\n'));
      console.log('Usage:');
      console.log('  omc teleport <ref>           Create worktree for issue/PR/feature');
      console.log('  omc teleport list            List existing worktrees');
      console.log('  omc teleport remove <path>   Remove a worktree');
      console.log('');
      console.log('Reference formats:');
      console.log("  '#123'                       Issue/PR in current repo (quoted for shell safety)");
      console.log('  owner/repo#123               Issue/PR in specific repo');
      console.log('  my-feature                   Feature branch name');
      console.log('  https://github.com/...       GitHub URL');
      console.log('');
      console.log(chalk.yellow("Note: In many shells, # starts a comment. Quote refs: omc teleport '#42'"));
      console.log('');
      console.log('Examples:');
      console.log("  omc teleport '#42'           Create worktree for issue #42");
      console.log('  omc teleport add-auth        Create worktree for feature "add-auth"');
      console.log('');
      return;
    }

    const result = await teleportCommand(ref, {
      worktree: true, // Always create worktree
      worktreePath: options.path,
      base: options.base,
      json: options.json,
    });
    if (!result.success) {
      // teleportCommand prints the error only in text mode. Set the exit code
      // instead of exiting, so that a long error reaches a pipe in full.
      if (options.json) {
        console.log(JSON.stringify({ success: false, error: result.error }));
      }
      process.exitCode = 1;
    }
  });

// Teleport still works in this release. The notice goes to stderr only, so --json and list output stay unchanged.
// Commander runs a parent preAction hook for subcommands too, so this prints once for `teleport <ref>`, `list` and `remove`.
teleportCmd.hook('preAction', () => {
  console.error('omc teleport is removed in the next major release. Use `claude --worktree "#123"` or `claude --worktree <name>` instead. For one task in several repositories, use omc worktree create <name> --repos <dir,dir>.');
});

teleportCmd
  .command('list')
  .description('List existing worktrees in ~/Workspace/omc-worktrees/')
  .option('--json', 'Output as JSON')
  .action(async (_options, command) => {
    await teleportListCommand({ json: command.optsWithGlobals().json });
  });

teleportCmd
  .command('remove <path>')
  .alias('rm')
  .description('Remove a worktree')
  .option('-f, --force', 'Force removal even with uncommitted changes')
  .option('--json', 'Output as JSON')
  .action(async (path: string, options, command) => {
    const exitCode = await teleportRemoveCommand(path, { ...options, json: command.optsWithGlobals().json });
    if (exitCode !== 0) process.exit(exitCode);
  });

/**
 * `omc publish <session-id> --yes` publishes a session as a static Cloudflare Pages site. It needs OMC_PUBLISH=1;
 * without --yes nothing is sent and the exit code is 2.
 */
program
  .command('publish <session-id>')
  .description('Publish a session as a static page (needs OMC_PUBLISH=1; --yes confirms it becomes public)')
  .option('--yes', 'Confirm that the session becomes public')
  .action(async (sessionId: string, options: { yes?: boolean }) => {
    // Set the exit code instead of exiting, so the output reaches a pipe in full.
    process.exitCode = await publishCommand(sessionId, options);
  });

/**
 * Annotate command - Turn notes on a file or on the last reply into feedback text
 */
const annotateCmd = program
  .command('annotate')
  .description('Turn notes on a file or on your last reply into feedback text (requires OMC_ANNOTATE=1)');

annotateCmd
  .command('render [parts...]')
  .description('Print feedback for <file> <notes-file>, or for --last-reply <notes-file>')
  .option('--last-reply', 'Annotate the last assistant reply of --session instead of a file')
  .option('--session <id>', 'Session whose last assistant reply is annotated (with --last-reply)')
  .option('--include-source', 'Include the annotated file text as a Source section')
  .option('--context <file>', 'Include a file as generated context, marked as not instructions')
  .action(async (parts: string[], options) => {
    const code = await annotateRenderCommand({
      parts,
      lastReply: options.lastReply,
      session: options.session,
      includeSource: options.includeSource,
      context: options.context,
      workingDirectory: process.cwd(),
    });
    if (code !== 0) process.exit(code);
  });
// Opt-in: the integration-branch command stays unregistered unless OMC_INTEGRATION_BRANCH=1.
if (process.env.OMC_INTEGRATION_BRANCH === '1') {
  program.addCommand(integrationBranchCommand());
}


/**
 * Session command - Search prior local session history
 */
const sessionCmd = program
  .command('session')
  .alias('sessions')
  .description('Inspect prior local session history')
  .addHelpText('after', `
Examples:
  $ omc session search "team leader stale"
  $ omc session search notify-hook --since 7d
  $ omc session search provider-routing --project all --json
  $ omc session friction report --since 24h
  $ omc session friction report --json
  $ omc session discover --since 7d --json
  $ omc session stuck 4242
  $ omc session stuck "no output for 10 minutes"`);

sessionCmd
  .command('search <query>')
  .description('Search prior local session transcripts and OMC session artifacts')
  .option('-l, --limit <number>', 'Maximum number of matches to return', integerOption(1), 10)
  .option('-s, --session <id>', 'Restrict search to a specific session id')
  .option('--since <duration|date>', 'Only include matches since a duration (e.g. 7d, 24h) or absolute date')
  .option('--project <scope>', 'Project scope. Defaults to current project. Use "all" to search all local projects')
  .option('--workspace-only', 'Search only the active workspace history without parent or legacy fallback')
  .option('--include-archived', 'Also search transcripts in the session archive (omc session archive)')
  .option('--pr <number>', 'Only sessions bound to this pull request (needs OMC_SESSION_PR=1)', parsePrNumberOption)
  .option('--json', 'Output results as JSON')
  .option('--case-sensitive', 'Match query case-sensitively')
  .option('--context <chars>', 'Approximate snippet context on each side of a match', integerOption(0), 120)
  .action(async (query: string, options) => {
    await sessionSearchCommand(query, {
      limit: options.limit,
      session: options.session,
      pr: options.pr,
      since: options.since,
      project: options.project,
      json: options.json,
      caseSensitive: options.caseSensitive,
      context: options.context,
      workingDirectory: process.cwd(),
      workspaceOnly: options.workspaceOnly,
      includeArchived: options.includeArchived,
    });
  });

sessionCmd
  .command('import [file]')
  .description('Import a Codex rollout or Claude transcript/export into a bounded, redacted context document')
  .addOption(new Option('--provider <provider>', 'Source provider; omitted = detected from the file').choices(['codex', 'claude', 'claude-ai']))
  .addOption(new Option('--discover <kind>', 'List importable sessions of this directory instead of importing a file').choices(['codex', 'claude']))
  .option('--conversation <id>', 'Conversation to import from a claude.ai export with several conversations')
  .option('--next-session', 'Point the next session start at this import (read once, then removed)')
  .option('--json', 'Output the result as JSON')
  .action(async (file: string | undefined, options) => {
    const exitCode = await sessionImportCommand(file, {
      cwd: process.cwd(),
      provider: options.provider,
      conversationId: options.conversation,
      discover: options.discover,
      nextSession: options.nextSession,
      json: options.json,
    });
    if (exitCode !== 0) process.exit(exitCode);
  });

sessionCmd
  .command('friction')
  .description('Report local session context-bloat and operator-friction signals')
  .command('report')
  .description('Summarize local session/context bloat and friction without raw prompt content')
  .option('-l, --limit <number>', 'Maximum number of sessions to return', integerOption(1), 10)
  .option('-s, --session <id>', 'Restrict report to a specific session id')
  .option('--since <duration|date>', 'Only include artifacts since a duration (e.g. 7d, 24h) or absolute date')
  .option('--project <scope>', 'Project scope. Defaults to current project. Use "all" to inspect all local projects')
  .option('--json', 'Output report as JSON')
  .option('--hygiene', 'Add per-session trajectory hygiene: hook-injected context, immaterial results and repeated actions')
  .action(async (options) => {
    await sessionFrictionReportCommand({
      limit: options.limit,
      session: options.session,
      since: options.since,
      project: options.project,
      json: options.json,
      hygiene: options.hygiene,
      workingDirectory: process.cwd(),
    });
  });

sessionCmd
  .command('timeline <id>')
  .description('List a session\'s prompts, tool calls, compactions and subagent calls in time order')
  .option('--project <scope>', 'Project scope: current (default) or all')
  .option('--no-subagents', 'Leave out subagent transcripts')
  .option('--json', 'Output events as JSON')
  .action(async (id: string, options) => {
    const code = await sessionTimelineCommand(id, {
      project: options.project,
      subagents: options.subagents,
      json: options.json,
      workingDirectory: process.cwd(),
    });
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('turns <id>')
  .description('Summarize one line per user turn: tool calls and response characters')
  .option('--project <scope>', 'Project scope: current (default) or all')
  .option('--no-subagents', 'Leave out subagent transcripts')
  .option('--json', 'Output turns as JSON')
  .action(async (id: string, options) => {
    const code = await sessionTurnsCommand(id, {
      project: options.project,
      subagents: options.subagents,
      json: options.json,
      workingDirectory: process.cwd(),
    });
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('usage')
  .description('Sum token usage per session and model from local transcripts')
  .option('-s, --session <id>', 'Restrict to one session id')
  .option('--since <duration|date>', 'Only include rows since a duration (e.g. 7d, 24h) or absolute date')
  .option('--project <scope>', 'Project scope: current (default) or all')
  .option('--no-subagents', 'Leave out subagent transcripts')
  .option('--cost', 'Add the cost at list prices (the bundled table, with the models of OMC_PRICING_FILE added or replacing theirs); not a bill')
  .option('--json', 'Output usage as JSON')
  .action(async (options) => {
    const code = await sessionUsageCommand({
      session: options.session,
      since: options.since,
      project: options.project,
      subagents: options.subagents,
      cost: options.cost,
      json: options.json,
      workingDirectory: process.cwd(),
    });
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('compare <idA> <idB>')
  .description('Compare two sessions: turns, tool calls per tool, tokens and duration')
  .option('--project <scope>', 'Project scope: current (default) or all')
  .option('--no-subagents', 'Leave out subagent transcripts')
  .option('--json', 'Output the comparison as JSON')
  .action(async (idA: string, idB: string, options) => {
    const code = await sessionCompareCommand(idA, idB, {
      project: options.project,
      subagents: options.subagents,
      json: options.json,
      workingDirectory: process.cwd(),
    });
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('discover')
  .description('Count the Bash command families of local sessions and the commands rtk would rewrite (no command text is printed)')
  .option('-s, --session <id>', 'Restrict to one session id')
  .option('--since <duration|date>', 'Only include calls since a duration (e.g. 7d, 24h) or absolute date')
  .option('--project <scope>', 'Project scope: current (default) or all')
  .option('--no-rtk', 'Do not ask rtk which commands it would rewrite')
  .option('--json', 'Output the report as JSON')
  .action(async (options) => {
    const code = await sessionDiscoverCommand({
      session: options.session,
      since: options.since,
      project: options.project,
      rtk: options.rtk,
      json: options.json,
      workingDirectory: process.cwd(),
    });
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('export <id>')
  .description('Export one session as markdown or JSON, without thinking blocks')
  .option('--format <format>', 'Output format: md (default) or json', 'md')
  .option('--out <file>', 'Write the export to a file instead of stdout')
  .option('--force', 'Overwrite the --out file when it exists')
  .option('--full', 'Keep tool results whole instead of cutting them at 2000 characters')
  .option('--project <scope>', 'Project scope: current (default) or all')
  .action(async (id: string, options) => {
    const code = await sessionExportCommand(id, {
      format: options.format,
      out: options.out,
      force: options.force,
      full: options.full,
      project: options.project,
      workingDirectory: process.cwd(),
    });
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('grade [target]')
  .description('Grade a saved session with graders, or store a verdict from CI')
  .option('--graders <path>', 'Grader file (JSON array) or a directory of grader files')
  .option('--grade <verdict>', 'Store an external verdict: pass or fail (needs --source and --ref)')
  .option('--source <name>', 'Who gave the verdict, e.g. ci')
  .option('--ref <url>', 'Link to the check the verdict came from')
  .option('--reason <text>', 'Why the verdict was given')
  .option('--all', 'Grade every project transcript changed within --since')
  .option('--since <duration|date>', 'With --all: transcripts changed since a duration (e.g. 24h) or a date')
  .option('--active-window <seconds>', 'Skip a transcript changed within this many seconds', integerOption(0), 120)
  .option('--json', 'Output the result as JSON')
  .option('--out <file>', 'Also write the JSON result to a file')
  .addHelpText('after', `\nExamples:\n  $ omc session grade <id> --graders graders.json\n  $ omc session grade --all --since 24h --graders graders/\n  $ omc session grade <id> --grade pass --source ci --ref <url>`)
  .action(async (target: string | undefined, options) => {
    const code = await sessionGradeCommand(target, {
      graders: options.graders,
      grade: options.grade,
      source: options.source,
      ref: options.ref,
      reason: options.reason,
      all: options.all,
      since: options.since,
      activeWindow: options.activeWindow,
      json: options.json,
      out: options.out,
      workingDirectory: process.cwd(),
    });
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('archive [ids...]')
  .description('Copy session transcripts into the OMC archive (gzip and metadata); the original stays unless --move')
  .option('--older-than <duration>', 'Archive transcripts of every project idle for longer than a duration (e.g. 23d, 12h)')
  .option('--all-closed', 'Archive transcripts of every project idle for at least one hour')
  .option('--move', 'Remove each original transcript once its archive is complete')
  .action((ids: string[], options) => {
    const code = sessionArchiveCommand(ids, options);
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('grades <id>')
  .description('Show the grades stored for one session')
  .option('--json', 'Output the stored grades as JSON')
  .action(async (id: string, options) => {
    const code = await sessionGradesCommand(id, { json: options.json, workingDirectory: process.cwd() });
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('stuck [target]')
  .description('Diagnose stuck Claude Code sessions (read-only: never signals a process)')
  .action(async (target: string | undefined) => {
    const exitCode = await sessionStuckCommand(target);
    if (exitCode !== 0) process.exit(exitCode);
  });

/**
 * Recover command - list and resume sessions a restart interrupted (OMC_RECOVER=1 writes the records).
 */
const recoverCmd = program
  .command('recover')
  .description('List, resume and dismiss sessions with an active mode that a restart or a crash interrupted');

recoverCmd
  .command('list')
  .description('List sessions with an active mode, and teams, that a restart or a crash interrupted')
  .option('--json', 'Output as JSON: the interrupted sessions, or the teams with --teams')
  .option('--teams', 'With --json, print the interrupted teams instead of the sessions')
  .action(async (options) => {
    process.exitCode = await recoverListCommand({ json: options.json, teams: options.teams });
  });

recoverCmd
  .command('resume <sessionIds...>')
  .description('Resume sessions in detached tmux sessions (claude --resume)')
  .option('--max <number>', 'Maximum sessions to resume in one call', integerOption(1), 10)
  .option('--prompt <text>', 'Prompt sent with the resume')
  .option('--allow-bypass', 'Pass --dangerously-skip-permissions when the session ran in bypassPermissions mode')
  .option('--dry-run', 'Print the commands without starting them')
  .action(async (sessionIds: string[], options) => {
    process.exitCode = await recoverResumeCommand(sessionIds, {
      max: options.max,
      prompt: options.prompt,
      allowBypass: options.allowBypass,
      dryRun: options.dryRun,
    });
  });

recoverCmd
  .command('dismiss [sessionIds...]')
  .description('Drop sessions from list and auto until their record changes (resume <session-id> still works); dismissing a team leader dismisses its team')
  .option('--all', 'Dismiss every interrupted session')
  .action(async (sessionIds: string[] = [], options: { all?: boolean }) => {
    if (sessionIds.length === 0 && !options.all) {
      console.error(chalk.red('Error: give session ids to dismiss, or --all'));
      process.exitCode = 2;
      return;
    }
    process.exitCode = await recoverDismissCommand(sessionIds, { all: options.all });
  });

recoverCmd
  .command('auto')
  .description('Resume the sessions and teams a boot change interrupted; asleep teams, teams too old, and sessions too old or stopped before the restart are skipped (needs OMC_RECOVER=1)')
  .action(async () => {
    process.exitCode = await recoverAutoCommand({});
  });

/** The project memory root of this working directory without OMC_MEMORY=1. */
const memoryProjectRoot = (): string => resolveProjectMemoryRoot(resolveSessionStateAnchor(process.cwd()));

/**
 * Runs an auto-memory command in the current directory. Under OMC_MEMORY=1 a directory whose memory location is refused prints the
 * reason and exits with code 1 before the script runs, so nothing is read there. The script keeps addressing process.cwd().
 */
const runAutoMemoryGated = (args: string[]): void => {
  if (commandMemoryRoot(() => process.cwd()) === null) process.exit(1);
  process.exit(runAutoMemoryCommand(args));
};

/**
 * Queue command - the shared pool of check slots; `queue run -- <command...>` waits for a free slot
 */
const queueCmd = program
  .command('queue')
  .description('Show the shared pool of check slots and the runs waiting for one');

queueCmd.action(() => {
  process.exitCode = queueStatusCommand();
});

queueCmd
  .command('run [command...]')
  .description('Wait for a check slot, then run a command without a shell and return its exit status')
  .allowUnknownOption()
  // Commander drops a `--` after the first operand unless options pass through: the wrapped command's own options must stay.
  .passThroughOptions()
  .action(async (command: string[] = []) => {
    process.exitCode = await queueRunCommand(command);
  });

/**
 * Memory command - inspect and remove project memory directives
 */
const memoryCmd = program
  .command('memory')
  .description('Inspect and edit project memory');
// Commander runs this parent preAction hook before every memory subcommand, so OMC_MEMORY from settings.json applies to all of them.
memoryCmd.hook('preAction', applySettingsMemorySwitch);

const memoryDirectivesCmd = memoryCmd
  .command('directives')
  .description('List and remove project memory directives');

memoryDirectivesCmd
  .command('list')
  .description('List directives with their ids and whether they are active')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    await memoryDirectivesListCommand({ json: options.json, workingDirectory: process.cwd() });
  });

/**
 * Memory index commands. The index is read only when OMC_MEMORY_INDEX=1;
 * the commands themselves work without it.
 */
memoryCmd
  .command('status')
  .description('Show the memory index switch, the index file and the vector state')
  .action(async () => {
    const root = commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    await memoryStatusCommand(root);
  });

memoryCmd
  .command('index')
  .description('Build or refresh the memory index')
  .option('--force', 'Rebuild from nothing, which also re-embeds after a model change')
  .option('--dry-run', 'Print the documents each index would hold; write nothing and send no embedding request')
  .action(async (options) => {
    const root = commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    const exitCode = await memoryIndexCommand(root, { force: options.force, dryRun: options.dryRun });
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryCmd
  .command('reset')
  .description('Delete the memory index; wiki pages and notes are kept')
  .action(async () => {
    const root = commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    await memoryResetCommand(root);
  });

memoryCmd
  .command('search <query>')
  .description('Search wiki pages, notes, directives and the notepad')
  .option('--kind <kinds>', 'Comma-separated kinds: wiki, note, directive, notepad')
  .option('--limit <n>', 'Maximum number of hits', integerOption(1), 10)
  .option('--json', 'Output as JSON')
  .action(async (query: string, options) => {
    const kinds = typeof options.kind === 'string' ? options.kind.split(',') : undefined;
    const root = commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    const exitCode = await memorySearchCommand(
      root,
      query,
      { kinds, limit: options.limit, json: options.json },
    );
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryCmd
  .command('forget')
  .description('Delete the wiki pages whose sources are only this session')
  .requiredOption('--session <id>', 'Session id to forget')
  .option('--dry-run', 'List the pages without deleting them')
  .action(async (options) => {
    const root = commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    const exitCode = await memoryForgetCommand(
      root,
      { session: options.session, dryRun: options.dryRun },
    );
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryCmd
  .command('diagnose')
  .description('Check whether the memory index can run (better-sqlite3, FTS5, vectors)')
  .action(async () => {
    const root = commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    const exitCode = await memoryDiagnoseCommand(root);
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryCmd
  .command('history <slug>')
  .description('Show the stored versions of a wiki page, or the version that answers a time (needs OMC_WIKI_HISTORY=1)')
  .option('--as-of <time>', 'World time (ISO): whether the version selected by --known-as-of (or the current one) holds then, by its valid_from and valid_until')
  .option('--known-as-of <time>', 'Record time (ISO): the version recorded at or before this instant selects the version to read')
  .option('--global', 'Read the page of the global library that every project reads, instead of this project')
  .action(async (slug: string, options: { asOf?: string; knownAsOf?: string; global?: boolean }) => {
    const root = options.global === true ? commandGlobalWiki() : commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    const exitCode = await memoryHistoryCommand(
      root,
      slug,
      { asOf: options.asOf, knownAsOf: options.knownAsOf },
    );
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryCmd
  .command('report')
  .description('Write the wiki lint report, with the claim checks, to .omc/wiki/reports/lint.md (needs OMC_WIKI_CLAIMS=1)')
  .action(async () => {
    const root = commandMemoryRoot(() => resolveReportRoot(process.cwd()));
    if (root === null) process.exit(1);
    const exitCode = await memoryReportCommand(root);
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryCmd
  .command('recall-log')
  .description('Show the last shadow rows of the recall hook: what OMC_MEMORY_RECALL=on would have injected')
  .option('--tail [count]', 'Rows to show, the last 20 by default')
  .action((options: { tail?: string | boolean }) => {
    const root = commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    process.exit(memoryRecallLogCommand(root, options));
  });

memoryCmd
  .command('utility')
  .description('List the memory utility conclusions: what the owner feedback and the recall outcomes count as helpful or harmful (needs OMC_MEMORY_UTILITY=1)')
  .option('--json', 'Print the projection as JSON')
  .action((options: { json?: boolean }) => {
    const root = commandMemoryRoot(() => resolveMemoryUtilityRoot(process.cwd()));
    if (root === null) process.exit(1);
    process.exit(memoryUtilityCommand(root, options));
  });

memoryCmd
  .command('palace')
  .description('Write the memory as one local HTML page: pages, claims, conflicts, history (needs OMC_MEMORY_PALACE=1)')
  .option('--out <file>', 'Where to write the page; by default under .omc/memory/palace/')
  .option('--people', 'Add the people view: git author names and files changed together')
  .action(async (options: { out?: string; people?: boolean }) => {
    const root = commandMemoryRoot(memoryProjectRoot);
    if (root === null) process.exit(1);
    const exitCode = await memoryPalaceCommand(root, options);
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryDirectivesCmd
  .command('remove <id>')
  .description('Remove a directive by the id shown in `omc memory directives list`')
  .action(async (id: string) => {
    const exitCode = await memoryDirectivesRemoveCommand(id, { workingDirectory: process.cwd() });
    if (exitCode !== 0) process.exit(exitCode);
  });

const memoryInboxCmd = memoryCmd
  .command('inbox')
  .description('Review the memory candidates captured from your messages (needs OMC_MEMORY_CAPTURE=1)');

memoryInboxCmd
  .command('list')
  .description('List the pending candidates with their ids')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    await memoryInboxListCommand({ json: options.json, workingDirectory: process.cwd() });
  });

memoryInboxCmd
  .command('accept <id>')
  .description('Move a candidate into project memory as a note or directive, or into the wiki')
  .addOption(new Option('--as <kind>', 'Where the candidate goes (default: a wiki page with OMC_MEMORY=1, else a note)').choices(['note', 'directive', 'wiki']))
  .action(async (id: string, options: { as?: InboxKind }) => {
    const exitCode = await memoryInboxAcceptCommand(id, { as: options.as, workingDirectory: process.cwd() });
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryInboxCmd
  .command('reject <id>')
  .description('Remove a candidate from the inbox without writing it anywhere')
  .action(async (id: string) => {
    const exitCode = await memoryInboxRejectCommand(id, { workingDirectory: process.cwd() });
    if (exitCode !== 0) process.exit(exitCode);
  });

memoryCmd
  .command('rebuild')
  .description('Read the earlier sessions of this project into the autonomous memory now (needs the switch: omc-setup or OMC_AUTO_MEMORY=1)')
  .option('--limit <n>', 'Sessions to read in this run, 1 to 8')
  .action((options: { limit?: string }) => {
    const args = ['--rebuild'];
    if (options.limit) args.push('--limit', options.limit);
    runAutoMemoryGated(args);
  });

memoryCmd
  .command('view')
  .description('Print the autonomous memory summary of this project')
  .action(() => {
    runAutoMemoryGated(['view']);
  });

memoryCmd
  .command('clear')
  .description('Delete the autonomous memory of this project only')
  .action(() => {
    runAutoMemoryGated(['clear']);
  });

memoryCmd
  .command('gaps')
  .description('List the earlier sessions of this project that have no autonomous memory extract yet')
  .action(() => {
    runAutoMemoryGated(['gaps']);
  });

const memorySkillsCmd = memoryCmd
  .command('skills')
  .description('List and promote the skill drafts of the autonomous memory');

memorySkillsCmd
  .command('list')
  .description('List the skill drafts of this project')
  .action(() => {
    runAutoMemoryGated(['skills', 'list']);
  });

registerMemoryCorpusCommand(memoryCmd);
registerMemoryBundleCommands(memoryCmd);
registerMemoryPublishCommands(memoryCmd);
registerMemoryBackupCommands(memoryCmd);
registerMemoryChangesCommand(memoryCmd);
registerMemoryRelocateCommand(memoryCmd);
registerMemoryConsolidateCommand(memoryCmd);
registerMemoryModeCommand(memoryCmd);
registerMemoryEntryCommands(memoryCmd);
registerMemoryProjectsCommands(memoryCmd);
registerMemoryDeleteCommand(memoryCmd);
registerMemoryShareCommand(memoryCmd);
registerMemorySemanticCommands(memoryCmd);

memorySkillsCmd
  .command('promote <name>')
  .description('Move a skill draft into .omc/skills of this project')
  .option('--force', 'Replace an existing skill of the same name')
  .action((name: string, options: { force?: boolean }) => {
    const args = ['skills', 'promote', name];
    if (options.force) args.push('--force');
    runAutoMemoryGated(args);
  });

/**
 * Offline tuners (off by default): switch, run, review of the corrections and revert.
 */
program
  .command('tune [words...]')
  .description('Offline tuners of learned skills and user preferences (off until `omc tune on`)')
  .action(async (words: string[]) => {
    process.exit(await runTuneCommand(words));
  });
/**
 * Capture-terminal command - save a pane or saved ANSI text as UI and TUI review evidence
 */
const collectOption = (value: string, previous: string[]): string[] => [...previous, value];

program
  .command('capture-terminal')
  .description('Save a terminal pane or saved ANSI text as review evidence (text, ANSI, HTML, metadata)')
  .option('--pane <id>', 'Pane to capture: tmux %N, cmux surface, or herdr wN:pM')
  .option('--from-file <file>', 'Read ANSI text from this file instead of a pane')
  .option('--run <command>', 'Run this shell command in a private tmux pane and capture it (adds terminal-raw.ansi and terminal.png)')
  .option('--input <step>', '--run step: {Enter}, {WaitFor:text}, or literal text typed into the pane (repeatable)', collectOption, [])
  .option('--dwell-ms <ms>', '--run pause before the capture (default 500)', integerOption(0))
  .option('--wait-for-timeout-ms <ms>', '--run longest wait for one {WaitFor:text} step (default 10000)', integerOption(1))
  .option('--source-label <text>', '--run label written to metadata.json as source_label')
  .option('--no-browser', '--run: skip the terminal.png screenshot (metadata png: false)')
  .option('--redact <text>', 'Replace this literal text with *** in every evidence file (repeatable)', collectOption, [])
  .option('--redact-regex <pattern>', 'Replace every match of this regex with *** in every evidence file (repeatable)', collectOption, [])
  .requiredOption('--out <dir>', 'Directory to write the evidence files into')
  .option('--cols <n>', 'Width recorded for --from-file in metadata.json (default 80)', integerOption(1))
  .option('--rows <n>', 'Height recorded for --from-file in metadata.json (default 24)', integerOption(1))
  .option('--no-mask', 'Write the captured text unmasked. Masking is on by default: it also masks 32+ character mixed ids (UUIDs, hashes) and, when it changes the text, drops the colour of the ANSI file and the HTML')
  .action(async (options) => {
    process.exitCode = await captureTerminalCommand(options);
  });

/**
 * Migrate command - preview importing MCP servers and instructions from Codex or Cursor
 */
program
  .command('migrate')
  .description('Preview or apply importing MCP servers, commands, skills and instructions from Codex or Cursor')
  .addOption(
    new Option('--from <source>', 'Source tool to import from').choices(['codex', 'cursor']),
  )
  .addOption(
    new Option('--scope <scope>', 'Target scope for imported MCP servers')
      .choices(['project', 'user'])
      .default('project'),
  )
  .option('--apply', 'Write the planned items (without it, only the plan is printed)')
  .option('--overwrite', 'With --apply, replace servers that conflict with the source')
  .option('--rollback <id>', 'Undo an earlier --apply by its id')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc migrate --from codex
  $ omc migrate --from cursor --scope user --apply
  $ omc migrate --rollback <id>`)
  .action((options) => {
    process.exitCode = migrateCommand(options);
  });

sessionCmd
  .command('archived')
  .description('List archived session transcripts of every project, newest first')
  .option('--json', 'Output as JSON')
  .option('--query <text>', 'Only sessions whose id, project or title contains the text')
  .option('--sort <key>', 'Sort key: archivedAt (newest first)', 'archivedAt')
  .action((options) => {
    const code = sessionArchivedCommand(options);
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('restore <id>')
  .description('Restore an archived transcript to its original place after checking its SHA-256')
  .option('--force', 'Overwrite the transcript when it already exists')
  .action((id: string, options) => {
    const code = sessionRestoreCommand(id, options);
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('open <id>')
  .description('Unpack an archived transcript and print the claude --resume command for it')
  .action((id: string) => {
    const code = sessionOpenCommand(id);
    if (code !== 0) process.exit(code);
  });

sessionCmd
  .command('prune')
  .description('Delete archives of every project older than --keep-days or beyond --max-entries (the newest are kept)')
  .requiredOption('--keep-days <days>', 'Keep archives made within this many days', integerOption(0))
  .requiredOption('--max-entries <count>', 'Keep at most this many of the newest archives', integerOption(0))
  .option('--dry-run', 'Print the plan without deleting')
  .option('--yes', 'Confirm the deletion')
  .action((options) => {
    const code = sessionPruneCommand({ keepDays: options.keepDays, maxEntries: options.maxEntries, dryRun: options.dryRun, yes: options.yes });
    if (code !== 0) process.exit(code);
  });

/**
 * Skill curator command - status, curation, locks, archive and restore of learned skills
 */
program
  .command('skill-curator')
  .description('Inspect and curate learned skills (see omc skill-curator help)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'skill-curator subcommand arguments')
  .action((args: string[]) => {
    process.exitCode = skillCuratorCommand(args ?? []);
  });

/**
 * Quality gates command - show normalized gate configuration and skill resolution.
 */
const qualityGatesCmd = program
  .command('quality-gates')
  .description('Inspect configured custom quality gates');

qualityGatesCmd
  .command('list')
  .description('List normalized gates and report unavailable skills or configuration errors')
  .addOption(
    new Option('--stage <stage>', 'Workflow stage')
      .choices(['deep-interview', 'ralplan', 'omc-review'])
      .makeOptionMandatory(),
  )
  .option('--json', 'Output as JSON')
  .action((options) => {
    console.log(qualityGatesListCommand(options.stage, options.json));
  });

/**
 * `omc finalize` — completion gate with receipts.
 */
const finalizeCmd = program
  .command('finalize')
  .description('Completion gate: run the configured finalize commands and keep their receipts');

finalizeCmd
  .command('init')
  .description('Propose finalize commands from package.json; --yes saves them to .claude/omc.jsonc')
  .option('--yes', 'save the proposal to .claude/omc.jsonc')
  .action((options) => {
    process.exitCode = finalizeInit({ cwd: process.cwd(), yes: options.yes === true });
  });

finalizeCmd
  .command('check')
  .description('Print the completion verdict for HEAD; exit 0 only when COMPLETE')
  .option('--lanes <lanes>', 'comma-separated validation lanes; only commands in these lanes count')
  .option('--json', 'print the verdict as JSON')
  .action((options) => {
    const lanes = typeof options.lanes === 'string' ? options.lanes.split(',').map((lane: string) => lane.trim()).filter(Boolean) : undefined;
    process.exitCode = finalizeCheck({ cwd: process.cwd(), lanes, json: options.json === true });
  });

finalizeCmd
  .command('require')
  .description('Arm the completion gate for a session (default: CLAUDE_CODE_SESSION_ID)')
  .option('--session <id>', 'session id to arm')
  .option('--json', 'print the armed session as one JSON line')
  .action((options) => {
    process.exitCode = finalizeRequire({ cwd: process.cwd(), session: options.session, json: options.json });
  });

finalizeCmd
  .command('record-review')
  .description('Record a review verdict for HEAD (set by hand)')
  .requiredOption('--verdict <verdict>', 'APPROVE, REQUEST_CHANGES, COMMENT or OWNER_CONFIRMATION_REQUIRED')
  .requiredOption('--evidence <text>', 'what was reviewed')
  .action((options) => {
    process.exitCode = finalizeRecordReview({ cwd: process.cwd(), verdict: options.verdict, evidence: options.evidence });
  });

finalizeCmd
  .command('run')
  .description('Run every configured finalize command and write its receipt')
  .option('--ci-evidence <path>', 'signed CI evidence record for HEAD; needs OMC_CI_EVIDENCE=1, --ci-bundle and --ci-public-key')
  .option('--ci-bundle <path>', 'evidence bundle that the record signs (with --ci-evidence)')
  .option('--ci-public-key <path>', 'Ed25519 public key that verifies the record (with --ci-evidence)')
  .action(async (options) => {
    if (options.ciEvidence === undefined && (options.ciBundle !== undefined || options.ciPublicKey !== undefined)) {
      console.log('omc finalize run: --ci-bundle and --ci-public-key need --ci-evidence');
      process.exitCode = 1;
      return;
    }
    process.exitCode = await finalizeRun({
      cwd: process.cwd(),
      ciEvidence: options.ciEvidence === undefined
        ? undefined
        : { signedPath: options.ciEvidence, bundlePath: options.ciBundle, publicKeyPath: options.ciPublicKey },
    });
  });

/**
 * `omc tool-policy` — named policies that allow, ask, deny or instruct one tool call, enabled by switch files.
 */
const toolPolicyCmd = program
  .command('tool-policy')
  .description('Tool policy catalog: named policies that decide one tool call, enabled in .omc/tool-policies*.json or ~/.omc/tool-policies.json');

toolPolicyCmd
  .command('list')
  .description('List the policies, marked on or off as the switch files enable them')
  .action(() => {
    process.exitCode = toolPolicyList({ cwd: process.cwd() });
  });

toolPolicyCmd
  .command('show <name-or-source>')
  .description('Describe one catalog policy, or print the manifest of a pack and whether its checksums hold; no policy file is loaded')
  .action(async (target: string) => {
    process.exitCode = await toolPolicyShowTarget(target, { cwd: process.cwd() });
  });

toolPolicyCmd
  .command('enable <name>')
  .description('Enable a policy in a switch file')
  .option('--scope <scope>', 'switch file: project, local or user', 'project')
  .action((name: string, options: { scope: string }) => {
    process.exitCode = toolPolicySetEnabled(name, options.scope, true, { cwd: process.cwd() });
  });

toolPolicyCmd
  .command('disable <name>')
  .description('Remove a policy from a switch file')
  .option('--scope <scope>', 'switch file: project, local or user', 'project')
  .action((name: string, options: { scope: string }) => {
    process.exitCode = toolPolicySetEnabled(name, options.scope, false, { cwd: process.cwd() });
  });

toolPolicyCmd
  .command('guard-set <action>')
  .description('Enable or disable the guard set (curl or wget piped into an interpreter or shell, terraform destroy, kubectl and cloud deletes, .env reads) in ~/.omc/tool-policies.json; enable starts in observe mode')
  .action((action: string) => {
    process.exitCode = toolPolicyGuardSet(action, { cwd: process.cwd() });
  });

toolPolicyCmd
  .command('mode <mode>')
  .description('Set the mode of ~/.omc/tool-policies.json: observe (log each hit, let the call through) or enforce (refuse or ask)')
  .action((mode: string) => {
    process.exitCode = toolPolicyMode(mode, { cwd: process.cwd() });
  });

toolPolicyCmd
  .command('trust <file>')
  .description('Record the SHA-256 of a custom policy file in ~/.omc/tool-policy-trust.json, so the hook runs it until it changes')
  .action((file: string) => {
    process.exitCode = toolPolicyTrust(file, { cwd: process.cwd() });
  });

toolPolicyCmd
  .command('add <source>')
  .description('Install a pack from a directory, a .tar.gz archive or an https URL, after an integrity check against its own SHA256SUMS')
  .option('--all', 'enable every policy of the pack')
  .option('--policy <names>', 'enable these policies, comma-separated, instead of the safeUnattended ones')
  .option('--category <names>', 'enable the policies of these categories, comma-separated')
  .option('--sha256 <hex>', 'refuse the download unless the archive has this SHA-256; https URLs only')
  .action(async (source: string, options: { all?: boolean; policy?: string; category?: string; sha256?: string }) => {
    process.exitCode = await toolPolicyPackAdd(
      source,
      {
        all: options.all,
        policies: options.policy?.split(',').filter(Boolean),
        categories: options.category?.split(',').filter(Boolean),
        sha256: options.sha256,
      },
      { cwd: process.cwd() },
    );
  });

toolPolicyCmd
  .command('remove <name>')
  .description('Delete an installed pack and disable its policies')
  .action((name: string) => {
    process.exitCode = toolPolicyPackRemove(name, { cwd: process.cwd() });
  });

toolPolicyCmd
  .command('test')
  .description('Run one call through the switch, or through one policy file, and exit 1 unless the decision is the expected one (2 when the file fails)')
  .option('--event <event>', 'hook event; only PreToolUse is tested', 'PreToolUse')
  .requiredOption('--tool <name>', 'tool name, for example Bash')
  .option('--command <text>', 'the Bash command of the call')
  .option('--path <path>', 'the file path of a file tool call')
  .option('--file <policy.mjs>', 'test only this policy file; it is run without trust')
  .requiredOption('--expect <decision>', 'the expected decision: allow, ask, deny or instruct')
  .action(async (options: { event: string; tool: string; command?: string; path?: string; file?: string; expect: string }) => {
    process.exitCode = await toolPolicyTest({
      cwd: process.cwd(),
      event: options.event,
      tool: options.tool,
      command: options.command,
      path: options.path,
      file: options.file,
      expect: options.expect,
    });
  });

toolPolicyCmd
  .command('backtest <policy>')
  .description('Replay one catalog policy on the Bash calls of the local transcripts and list the calls it would refuse or ask about')
  .option('--days <n>', 'the transcripts of the last n days', (value: string) => Number.parseInt(value, 10), 7)
  .option('--session <id>', 'only this session')
  .action(async (policy: string, options: { days: number; session?: string }) => {
    process.exitCode = await toolPolicyBacktest(policy, { cwd: process.cwd(), days: options.days, session: options.session });
  });

toolPolicyCmd
  .command('status')
  .description('Print the switch files, the mode, the enabled policies and the number of logged hits')
  .action(async () => {
    process.exitCode = await toolPolicyStatus({ cwd: process.cwd() });
  });

toolPolicyCmd
  .command('review')
  .description('Summarise the hit log: the decisions per policy')
  .action(async () => {
    process.exitCode = await toolPolicyReview({ cwd: process.cwd() });
  });

/**
 * `omc discipline` - switch the discipline gates (OMC_DISCIPLINE or ~/.omc/discipline.json).
 */
const disciplineCmd = program
  .command('discipline')
  .description('Discipline mode: plan, verify, review and root-cause gates, with a Stop gate on unverified edits');

disciplineCmd
  .command('on')
  .description('Turn discipline mode on for this user (writes ~/.omc/discipline.json)')
  .action(() => {
    process.exitCode = disciplineCommand('on');
  });

disciplineCmd
  .command('off')
  .description('Turn discipline mode off for this user')
  .action(() => {
    process.exitCode = disciplineCommand('off');
  });

disciplineCmd
  .command('status')
  .description('Show whether discipline mode is on')
  .action(() => {
    process.exitCode = disciplineCommand('status');
  });

/**
 * Capabilities command - deterministic tool/skill/capability lockfile preflight
 */
const capabilitiesCmd = program
  .command('capabilities')
  .description('Create or verify deterministic tool/skill/capability lockfiles')
  .addHelpText('after', `
Examples:
  $ omc capabilities lock
  $ omc capabilities lock --json --lockfile .omc/capabilities.lock.json
  $ omc capabilities check --json`);

capabilitiesCmd
  .command('lock')
  .description('Write the current deterministic tool/skill/capability lockfile')
  .option('--json', 'Output as JSON')
  .option('--lockfile <path>', 'Lockfile path (default: omc-capabilities.lock.json)')
  .action(async (options) => {
    const exitCode = await capabilitiesLockCommand(options);
    process.exit(exitCode);
  });

capabilitiesCmd
  .command('check')
  .description('Check current deterministic tool/skill/capability surface against a lockfile')
  .option('--json', 'Output as JSON')
  .option('--lockfile <path>', 'Lockfile path (default: omc-capabilities.lock.json)')
  .action(async (options) => {
    const exitCode = await capabilitiesCheckCommand(options);
    process.exit(exitCode);
  });

/**
 * GitHub account of this clone: set, show and clear the account gh and git push over HTTPS use (commands/github-account.ts)
 */
const githubAccountCmd = program
  .command('github-account')
  .description('Assign this git clone to one GitHub account for gh and git push over HTTPS');

githubAccountCmd
  .command('set <login>')
  .description('Assign the account to this clone and every worktree of it; exit 1 and nothing changed when a check fails')
  .option('--host <host>', 'GitHub host of the account', 'github.com')
  .addHelpText('after', `
Examples:
  $ omc github-account set work
  $ omc github-account set work --host github.example.com`)
  .action(async (login: string, options: { host: string }) => {
    process.exitCode = await githubAccountSetCommand(login, options.host);
  });

githubAccountCmd
  .command('show')
  .description('Check the assigned account: its gh login and the push URLs of the remotes')
  .option('--json', 'Output as JSON')
  .action(async (options: { json?: boolean }) => {
    process.exitCode = await githubAccountShowCommand({ json: options.json === true });
  });

githubAccountCmd
  .command('clear')
  .description('Remove the account and the entries omc wrote for it; other config is kept')
  .action(async () => {
    process.exitCode = await githubAccountClearCommand();
  });

/**
 * Temp file command - tracked temp files under OMC_TEMP_CLEANUP
 */
const tmpCmd = program
  .command('tmp')
  .description('Inspect and clean temp files tracked under OMC_TEMP_CLEANUP');

function printTmpResult(result: TmpResult): void {
  console.log(result.output);
  process.exitCode = result.exitCode;
}

const tmpActions: TmpAction[] = ['status', 'dry-run', 'clean'];
for (const action of tmpActions) {
  tmpCmd
    .command(action)
    .description(`${action} tracked temp files`)
    .action(() => {
      printTmpResult(runTmpCommand(action, { cwd: process.cwd() }));
    });
}

tmpCmd
  .command('forget <path>')
  .description('Stop tracking a file without deleting it')
  .action((filePath: string) => {
    printTmpResult(runTmpCommand('forget', { cwd: process.cwd(), filePath }));
  });

tmpCmd
  .command('track <path> <category>')
  .description('Track a file under the OS temp dir as test or temp (refused outside it, exit 1); clean never collects a test row, only forget or deep does')
  .action((filePath: string, category: string) => {
    printTmpResult(runTmpCommand('track', { cwd: process.cwd(), filePath, category }));
  });

tmpCmd
  .command('deep')
  .description('Delete stale OMC temp dirs and tracked files over 500 MB; lists them only (exit 1) without --yes')
  .option('--yes', 'delete the listed items')
  .action((options: { yes?: boolean }) => {
    printTmpResult(runTmpCommand('deep', { cwd: process.cwd(), yes: options.yes }));
  });

program
  .command('public-check')
  .description('Report private text (credentials, local paths, organization markers) in tracked, staged or ranged content')
  .addHelpText('after', `
Exit codes: 0 clean, 1 findings, 2 error.

Examples:
  $ omc public-check
  $ omc public-check --staged --json
  $ omc public-check --range origin/main
  $ omc public-check --root ./draft
  $ omc public-check --file ./draft.md
  $ omc public-check --accept-rules`)
  .option('--tracked', 'Scan tracked files (default)')
  .option('--staged', 'Scan the added lines of the staged diff')
  .option('--range <rev>', 'Scan the added lines of the diff against a revision')
  .option('--root <dir>', 'Scan every file under a directory')
  .option('--file <path>', 'Scan one file')
  .option('--accept-rules', 'Take the current public boundary rules into every session snapshot (no scan)')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    const exitCode = options.acceptRules === true ? await acceptPublicBoundaryRulesCommand() : publicCheckCommand(options);
    process.exit(exitCode);
  });

const secretsCmd = program
  .command('secrets')
  .description('Notification secrets: check for plain-text tokens in the config file, and audit 1Password item decisions');

secretsCmd
  .command('check')
  .description('Report plain-text notification tokens in the config file (values are not printed)')
  .option('--json', 'Output as JSON')
  .option('--helper', 'Also run the secrets helper once and list each secrets.op name with its status (needs OMC_SECRETS_HELPER=1 or OMC_SECRETS_OP=1)')
  .addHelpText('after', `
Exit codes: 0 clean, 1 plain text found, 2 error or helper failure.

Examples:
  $ omc secrets check
  $ omc secrets check --json --helper`)
  .action((options) => {
    process.exit(secretsCheckCommand(options));
  });

secretsCmd
  .command('audit')
  .description('List the decisions taken for 1Password items (values and references are never recorded)')
  .option('--op', 'the 1Password item decisions (the only kind audited)')
  .action((options) => {
    process.exit(secretsAuditCommand(options));
  });

/**
 * Consent command - standing consents, granted by the user in a terminal
 */
const consentCmd = program
  .command('consent')
  .description('Grant, list and revoke standing consents for exact Bash commands')
  .addHelpText('after', `
Examples:
  $ omc consent grant --bash "git push origin dev" --max-uses 2 --ttl 2h
  $ omc consent list
  $ omc consent revoke <id>`);

consentCmd
  .command('grant')
  .description('Grant a standing consent after typing yes in a terminal')
  .option('--bash <command>', 'The exact Bash command to allow')
  .option('--edit <path>', 'One file to allow an edit of')
  .option('--webfetch <host>', 'One host to allow WebFetch of')
  .option('--max-uses <n>', 'How many times the command may run (default: 1)')
  .option('--ttl <duration>', 'How long the consent lasts, for example 2h, 30m or 1d')
  .option('--global', 'Allow the command in every project, not only this one')
  .action(async (options) => {
    process.exit(await consentGrantCommand(options));
  });

consentCmd
  .command('list')
  .description('List the standing consents and their status')
  .action(async () => {
    process.exit(await consentListCommand());
  });

consentCmd
  .command('revoke <id>')
  .description('Revoke a standing consent by id')
  .action(async (id: string) => {
    process.exit(await consentRevokeCommand(id));
  });

/**
 * Review-notify command - a Lark/Feishu mention of the reviewer GitHub has just been asked (OMC_REVIEW_NOTIFY=1)
 */
const reviewNotifyCmd = program
  .command('review-notify')
  .description('Send a verified Lark/Feishu mention to the reviewer that GitHub has just been asked')
  .addHelpText('after', `\nConfig: review-notify.json in the OMC state dir, mode 0600, not tracked by git (not run on Windows). Enable with OMC_REVIEW_NOTIFY=1.\n\nExamples:\n  $ omc review-notify send --request-result result.json --reviewer-summary "Checks the parser"\n  $ omc review-notify drain\n  $ omc review-notify status`);

reviewNotifyCmd
  .command('send')
  .description('Send the notification for a reviewer-plan request result ("-" reads stdin)')
  .requiredOption('--request-result <file>', 'Result of reviewer-plan.mjs request --execute')
  .option('--reviewer-summary <text>', 'Short summary of the change for the reviewer')
  .action(async (options) => {
    process.exit(await reviewNotifySendCommand(options));
  });

reviewNotifyCmd
  .command('drain')
  .description('Send the queued notifications whose delivery window is open')
  .action(async () => {
    process.exit(await reviewNotifyDrainCommand());
  });

reviewNotifyCmd
  .command('status')
  .description('Show the latest status of every recorded notification')
  .action(() => {
    process.exit(reviewNotifyStatusCommand());
  });

/**
 * Lark command - the owner's Lark provider (OMC_FEISHU_PROVIDER=1): inbox of captured events
 */
const larkCmd = program
  .command('lark')
  .description('Lark/Feishu provider: owner inbox of captured events (OMC_FEISHU_PROVIDER=1)');

const larkInboxCmd = larkCmd
  .command('inbox')
  .description('Captured Lark events of one route: list, reply and acknowledge');

larkInboxCmd
  .command('list')
  .description('List the items of one route as JSON')
  .requiredOption('--route <name>', 'Inbox route name')
  .action(async (options) => {
    process.exitCode = await larkInboxListCommand(options.route);
  });

larkInboxCmd
  .command('reply')
  .description('Reply to a processing item and mark it acked once the reply reads back')
  .requiredOption('--route <name>', 'Inbox route name')
  .requiredOption('--message <id>', 'Lark message id of the item')
  .requiredOption('--text <text>', 'Reply text')
  .action(async (options) => {
    process.exitCode = await larkInboxReplyCommand(options);
  });

larkInboxCmd
  .command('catch-up')
  .description('Read the messages of one chat into the inbox of route <appId>-<chat> (appId = OMC_FEISHU_APP_ID); without --execute only preview')
  .requiredOption('--chat <id>', 'Lark chat id; the route is <appId>-<chat>')
  .requiredOption('--start <time>', 'Start of the page, for example 2026-08-01T00:00:00Z')
  .option('--execute', 'Write the kept messages into the inbox and read each one back')
  .action(async (options) => {
    process.exitCode = await larkInboxCatchUpCommand(options);
  });

larkInboxCmd
  .command('ack')
  .description('Acknowledge a replied item once its reply reads back')
  .requiredOption('--route <name>', 'Inbox route name')
  .requiredOption('--message <id>', 'Lark message id of the item')
  .action(async (options) => {
    process.exitCode = await larkInboxAckCommand(options);
  });

const larkDocsCmd = larkCmd
  .command('docs')
  .description('Cloud document comments: replies by authorized open_ids as inbox events');

larkDocsCmd
  .command('sync')
  .description('Read the replies of one document into the inbox route')
  .requiredOption('--route <name>', 'Inbox route name')
  .requiredOption('--file-token <token>', 'Drive token of the document')
  .option('--file-type <type>', 'Drive file type', 'docx')
  .action(async (options) => {
    process.exitCode = await larkDocsSyncCommand(options);
  });

const larkKanbanCmd = larkCmd
  .command('kanban')
  .description('Team tasks projected into a Lark Base table');

larkKanbanCmd
  .command('sync')
  .description('Write new and changed tasks to the Base table (public fields only)')
  .requiredOption('--team <name>', 'Team name')
  .requiredOption('--app-token <token>', 'Base app token')
  .requiredOption('--table-id <id>', 'Base table id')
  .action(async (options) => {
    process.exitCode = await larkKanbanSyncCommand(options);
  });

larkDocsCmd
  .command('reply')
  .description('Reply to a document comment and read the reply back')
  .requiredOption('--route <name>', 'Inbox route of the comment item')
  .requiredOption('--message <id>', 'Inbox id of the comment item: doc-<reply id>, as inbox list shows it')
  .requiredOption('--text <text>', 'Reply text')
  .option('--file-type <type>', 'Drive file type', 'docx')
  .action(async (options) => {
    process.exitCode = await larkDocsReplyCommand(options);
  });

/**
 * TDD guard command: writes the defaults of its rules and instructions files under the state root of the project (tdd-guard/)
 */
const tddGuardCmd = program
  .command('tdd-guard')
  .description('Manage the TDD guard rules of the project');

tddGuardCmd
  .command('init')
  .description('Write the default rules.json and instructions.md under the state root tdd-guard/ (existing files are kept)')
  .addHelpText('after', `
Examples:
  $ omc tdd-guard init
`)
  .action(async () => {
    const exitCode = await tddGuardInitCommand();
    process.exit(exitCode);
  });

/**
 * Factcheck command: checks the claims file of a run and reads the readiness of the sentinel log
 */
const factcheckCmd = program
  .command('factcheck')
  .description('Check the claims file of a run (--claims), or read the readiness of the sentinel log (readiness)')
  .option('--claims <path>', 'Claims JSON file to check (exit 1 on FAIL)')
  .addHelpText('after', `
Examples:
  $ omc factcheck --claims .omc/state/factcheck/claims.json
  $ omc factcheck readiness`)
  .action((options: { claims?: string }) => {
    if (!options.claims) {
      console.error('omc factcheck: pass --claims <path>, or use the readiness subcommand');
      process.exitCode = 1;
      return;
    }
    process.exitCode = factcheckClaimsCommand(options.claims);
  });

factcheckCmd
  .command('readiness')
  .description('Exit 1 unless the sentinel log passes its readiness thresholds (exit 0 when the guard is off)')
  .addHelpText('after', `
Examples:
  $ omc factcheck readiness`)
  .action(() => {
    if (factcheckCmd.opts().claims) {
      console.error('omc factcheck: --claims does not go with readiness');
      process.exitCode = 1;
      return;
    }
    process.exitCode = factcheckReadinessCommand();
  });

/**
 * Hook integrity command: verify or store the SHA-256 baseline of the plugin hook scripts
 */
const hookIntegrityCmd = program
  .command('hook-integrity')
  .description('Verify or store the baseline of the hook scripts (OMC_HOOK_INTEGRITY)');

hookIntegrityCmd
  .command('verify')
  .description('Compare every hook script with its baseline (exit 1 when one is tampered)')
  .option('--json', 'Output as JSON')
  .option('--root <path>', 'Hook directory to check, e.g. ~/.claude/hooks for a standalone install (default: the plugin root)')
  .addHelpText('after', `
Examples:
  $ omc hook-integrity verify
  $ omc hook-integrity verify --json
  $ omc hook-integrity verify --root ~/.claude/hooks`)
  .action(async (options) => {
    const exitCode = await hookIntegrityVerifyCommand({ json: options.json === true, root: options.root });
    process.exit(exitCode);
  });

hookIntegrityCmd
  .command('store')
  .description('Write the baseline of the hook scripts, replacing an existing one')
  .option('--root <path>', 'Hook directory to store, e.g. ~/.claude/hooks for a standalone install (default: the plugin root)')
  .action(async (options) => {
    const exitCode = await hookIntegrityStoreCommand({ root: options.root });
    process.exit(exitCode);
  });

/**
 * CI evidence command - signed evidence of a passing push run (see omc ci-evidence --help)
 */
const ciEvidenceCmd = program
  .command('ci-evidence')
  .description('Collect, challenge, sign and verify the evidence of a passing CI run');

ciEvidenceCmd
  .command('collect')
  .description('Read one push run from GitHub with gh and write its evidence bundle')
  .requiredOption('--policy <path>', 'CI evidence policy file (ci-policy.json)')
  .requiredOption('--run <id>', 'workflow run id')
  .requiredOption('--attempt <n>', 'run attempt number')
  .requiredOption('--out <path>', 'bundle file to write (mode 0600)')
  .action((options) => {
    process.exitCode = ciEvidenceCollect({
      policyPath: options.policy,
      run: options.run,
      attempt: options.attempt,
      outPath: options.out,
    });
  });

ciEvidenceCmd
  .command('challenge')
  .description('Issue the challenge for an evidence bundle and journal its nonce')
  .requiredOption('--bundle <path>', 'evidence bundle from ci-evidence collect')
  .requiredOption('--out <path>', 'challenge file to write (mode 0600)')
  .action((options) => {
    process.exitCode = ciEvidenceChallenge({ bundlePath: options.bundle, outPath: options.out });
  });

ciEvidenceCmd
  .command('sign')
  .description('Sign a challenged bundle with an Ed25519 key after collecting the run again')
  .requiredOption('--bundle <path>', 'evidence bundle')
  .requiredOption('--challenge <path>', 'challenge from ci-evidence challenge')
  .requiredOption('--key <path>', 'Ed25519 private key, PEM, mode 0600')
  .requiredOption('--policy <path>', 'CI evidence policy the bundle was collected with')
  .requiredOption('--out <path>', 'signed evidence file to write (mode 0600)')
  .action((options) => {
    process.exitCode = ciEvidenceSign({
      bundlePath: options.bundle,
      challengePath: options.challenge,
      keyPath: options.key,
      policyPath: options.policy,
      outPath: options.out,
    });
  });

ciEvidenceCmd
  .command('verify')
  .description('Verify a signed evidence record against its bundle and the public key; exit 0 only when it matches')
  .requiredOption('--bundle <path>', 'evidence bundle')
  .requiredOption('--signature <path>', 'signed evidence record from ci-evidence sign')
  .requiredOption('--public-key <path>', 'Ed25519 public key, PEM')
  .action((options) => {
    process.exitCode = ciEvidenceVerify({
      bundlePath: options.bundle,
      signedPath: options.signature,
      publicKeyPath: options.publicKey,
    });
  });

/**
 * Ledger command - notification event ledger (records only when OMC_EVENT_LEDGER=1)
 */
const ledgerCmd = program
  .command('ledger')
  .description('Log of sent notifications: status, query, verify');

ledgerCmd
  .command('status')
  .description('Show ledger segment and record counts')
  .action(() => {
    process.exitCode = ledgerStatusCommand();
  });

ledgerCmd
  .command('query')
  .description('Query ledger records (at most 200)')
  .option('--project <name>', 'Project name')
  .option('--session-id <id>', 'Session identifier')
  .option('--event <event>', 'Notification event name')
  .option('--since <iso>', 'Earliest timestamp, inclusive')
  .option('--until <iso>', 'Latest timestamp, inclusive')
  .option('--keywords <list>', 'Comma-separated keywords; all must match')
  .option('--limit <n>', 'Maximum rows (default 50, cap 200)')
  .action((options) => {
    process.exitCode = ledgerQueryCommand(options);
  });

ledgerCmd
  .command('verify')
  .description('Check ledger segments; exit 1 on any failure')
  .action(() => {
    process.exitCode = ledgerVerifyCommand();
  });

/**
 * Doctor command - Diagnostic tools
 */
const doctorCmd = program
  .command('doctor')
  .description('Diagnostic tools for troubleshooting OMC installation')
  .option('--plugin-dir <path>', 'Override OMC plugin root directory (sets OMC_PLUGIN_ROOT)')
  .option('--team-routing', 'Check configured provider CLI paths against team startup requirements')
  .option('--json', 'Output as JSON (used with --team-routing)')
  .addHelpText('after', `
Examples:
  $ omc doctor conflicts                        Check for plugin conflicts
  $ omc doctor team-routing                     Probe /team role-routing provider CLIs
  $ omc doctor providers                        Show the health of every provider: login, model, cost, version
  $ omc doctor push                             Check that the branch can be pushed (--pr: gh can open a pull request)
  $ omc doctor jev                              Check the Jev key, endpoint and model
  $ omc doctor binary                           Check Ghidra, the JDK and pyghidra for the binary tools
  $ omc doctor mcp                              List this project's MCP servers and their status
  $ omc doctor processes                        List the child processes OMC recorded and their state
  $ omc doctor --team-routing                   Same as above (flag form)
  $ omc doctor --plugin-dir /path/to/plugin     Run diagnostics against a specific plugin dir`)
  .hook('preAction', (thisCommand) => {
    applyPluginDirOption(thisCommand.opts().pluginDir as string | undefined);
  })
  .action(async (options) => {
    if (options.teamRouting) {
      const exitCode = await doctorTeamRoutingCommand({ json: options.json ?? false });
      process.exit(exitCode);
    }
    // Without --team-routing, show help text for the parent command.
    doctorCmd.help();
  });

doctorCmd
  .command('providers')
  .description('Show one table of provider health (CLI login, version floor, model, cost) and the fixes, in order')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc doctor providers                        Show the provider health table
  $ omc doctor providers --json                 Output the table and the fixes as JSON`)
  .action(async (_options, command) => {
    const exitCode = await doctorProvidersCommand({ json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

doctorCmd
  .command('push')
  .description('Check that this project can push its branch; with --pr, that gh can open a pull request. Pushes nothing; exit 0 only when ok')
  .option('--pr', 'Also check gh, for a pull request')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc doctor push                              Check that the branch can be pushed
  $ omc doctor push --pr --json                  Also check gh for a pull request, output as JSON`)
  .action(async (options, command) => {
    const exitCode = await doctorPushCommand({ pr: options.pr ?? false, json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

doctorCmd
  .command('team-routing')
  .description('Check configured provider CLI paths against team startup requirements')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc doctor team-routing                     Probe configured providers
  $ omc doctor team-routing --json              Output results as JSON`)
  .action(async (_options, command) => {
    const exitCode = await doctorTeamRoutingCommand({ json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

doctorCmd
  .command('processes')
  .description('List the child processes OMC recorded, or stop one orphan record by pid')
  .option('--json', 'Output as JSON')
  .option('--stop <pid>', 'Stop one orphan record by pid; refused unless its start identity still matches')
  .addHelpText('after', `
Examples:
  $ omc doctor processes                        List recorded processes and their state
  $ omc doctor processes --stop 4242            Stop the orphan record with pid 4242
  $ omc doctor processes --json                 Output the list as JSON`)
  .action(async (_options, command) => {
    const opts = command.optsWithGlobals();
    const exitCode = await doctorProcessesCommand({ json: opts.json ?? false, stop: opts.stop as string | undefined });
    process.exit(exitCode);
  });

doctorCmd
  .command('conflicts')
  .description('Check for plugin coexistence issues and configuration conflicts')
  .option('--json', 'Output as JSON')
  .option('--plugin-dir <path>', 'Override OMC plugin root directory (sets OMC_PLUGIN_ROOT)')
  .addHelpText('after', `
Examples:
  $ omc doctor conflicts                        Check for configuration issues
  $ omc doctor conflicts --json                 Output results as JSON
  $ omc doctor conflicts --plugin-dir /tmp/foo  Check against a specific plugin dir`)
  .action(async (options, command) => {
    applyPluginDirOption(options.pluginDir);
    const exitCode = await doctorConflictsCommand({ ...options, json: command.optsWithGlobals().json });
    process.exit(exitCode);
  });

doctorCmd
  .command('binary')
  .description('Check the Ghidra install, the JDK and pyghidra that the binary tools need (runs no analysis)')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc doctor binary                           Check Ghidra, the JDK and pyghidra
  $ omc doctor binary --json                    Output the checks as JSON`)
  .action(async (_options, command) => {
    const exitCode = await doctorBinaryCommand({ json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

doctorCmd
  .command('mcp')
  .description('List the MCP servers of this project as claude mcp list reports them (exit 1 when a server in mcp.required is not connected)')
  .addHelpText('after', `
Examples:
  $ omc doctor mcp                              Show each server's status

Servers named in mcp.required of .omc-config.json are marked (required). The exit code is 1 when one of them is not connected or the list cannot be read.`)
  .action(() => {
    process.exit(doctorMcpCommand());
  });

doctorCmd
  .command('policy')
  .description('Report where the configuration departs from .omc/policy.jsonc (exit 0 also with findings)')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc doctor policy                           Report the findings of the policy file
  $ omc doctor policy --json                    Output the report as JSON`)
  .action((_options, command) => {
    const exitCode = doctorPolicyCommand({ json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

doctorCmd
  .command('jev')
  .description('Diagnose the Jev configuration: API key, endpoint and model (sends one probe request when Jev is enabled)')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc doctor jev                              Check the Jev key, endpoint and model
  $ omc doctor jev --json                       Output the checks as JSON`)
  .action(async (_options, command) => {
    const exitCode = await doctorJevCommand({ json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

doctorCmd
  .command('grep-context')
  .description('Show the state of the grep context hook: switches, ast-grep, CodeGraph binary and index, last search status')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc doctor grep-context                     Show the state of the grep context hook
  $ omc doctor grep-context --json              Output the state as JSON`)
  .action(async (_options, command) => {
    const exitCode = await doctorGrepContextCommand({ json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

doctorCmd
  .command('headroom')
  .description('Warn about settings that collide with the Headroom proxy (omc --headroom)')
  .addHelpText('after', `
Examples:
  $ omc doctor headroom                         Check the Headroom mode and its collisions`)
  .action(() => {
    process.exit(doctorHeadroomCommand());
  });

doctorCmd
  .command('claude-md')
  .description('Check whether the OMC block in CLAUDE.md and CLAUDE-omc.md was edited by hand since OMC last wrote it (reads only)')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc doctor claude-md                        Show the state of the OMC block in each CLAUDE file
  $ omc doctor claude-md --json                 Output the states as JSON`)
  .action((_options, command) => {
    process.exit(doctorClaudeMdCommand({ json: command.optsWithGlobals().json ?? false }));
  });

doctorCmd
  .command('cache')
  .description('Start context fingerprint: which sections change between runs, and the first-turn prompt cache read share')
  .option('--json', 'Output as JSON')
  .option('--runs <n>', 'How many of the last start runs to cover', '10')
  .option('--sessions <n>', 'How many of the last sessions of this project to cover', '10')
  .addHelpText('after', `
Examples:
  $ omc doctor cache                            Show the section table and the first-turn cache share
  $ omc doctor cache --runs 20 --json          Cover 20 start runs, output as JSON`)
  .action(async (options, command) => {
    const exitCode = await doctorCacheCommand({
      json: command.optsWithGlobals().json ?? false,
      runs: Number(options.runs),
      sessions: Number(options.sessions),
    });
    process.exit(exitCode);
  });

// Jev judgment points: the state of this machine, read from files only (no request is sent).
const jevCmd = program
  .command('jev')
  .description('Jev judgment points: state of this machine');

jevCmd
  .command('status')
  .description('Show the state of the Jev points, breaker, request count and last log row (reads files only)')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc jev status                              Show the Jev state of this machine
  $ omc jev status --json                       Output the state as JSON`)
  .action(async (_options, command) => {
    const exitCode = await jevStatusCommand({ json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

// Copy of the OMC state and configuration: export, verify, restore, compare (no switch).
const backupCmd = program
  .command('backup')
  .description('Export, verify, restore and compare a copy of the OMC state and configuration');

backupCmd
  .command('export')
  .description('Write an archive of the OMC state and configuration (secrets masked by default)')
  .requiredOption('--out <file>', 'Archive file to create (an existing file is not overwritten)')
  .option('--include-logs', 'Include the logs directory')
  .option('--include-secrets', 'Keep notification tokens, webhook URLs and API keys unmasked')
  .addHelpText('after', `
Examples:
  $ omc backup export --out ~/omc-backup.ndjson
  $ omc backup export --out ~/omc-backup.ndjson --include-logs`)
  .action(async (options) => {
    process.exit(await backupExportCommand({
      out: options.out,
      includeLogs: options.includeLogs,
      includeSecrets: options.includeSecrets,
    }));
  });

backupCmd
  .command('verify <file>')
  .description('Check an archive: its chain, its seal and every record hash (exit 1 on any failure)')
  .option('--expected-sha256 <hex>', 'Also require this archive_sha256')
  .action(async (file, options) => {
    process.exit(await backupVerifyCommand(file, { expectedSha256: options.expectedSha256 }));
  });

backupCmd
  .command('restore <file>')
  .description('Restore an archive into a new empty directory (a dry run unless --execute is given)')
  .requiredOption('--destination <dir>', 'Directory to restore into: absent or empty, never the active state root')
  .option('--execute', 'Write the files; without it only the plan is printed')
  .action(async (file, options) => {
    process.exit(await backupRestoreCommand(file, { destination: options.destination, execute: options.execute }));
  });

backupCmd
  .command('receipt <dir>')
  .description('Print whether a restore into a directory is verified, incomplete or absent (exit 0 only when verified)')
  .action(async (dir) => {
    process.exit(await backupReceiptCommand(dir));
  });

backupCmd
  .command('compare <a> <b>')
  .description('Compare two archives or restored directories by SHA-256 and print added, removed and changed paths as JSON')
  .action(async (a, b) => {
    process.exit(await backupCompareCommand(a, b));
  });

// Local decision server for the Jev judgment points: models and their files (nothing is fetched except by download).
const jevOnnxCmd = program
  .command('jev-onnx')
  .description('Local ONNX decision models for the Jev judgment points');

jevOnnxCmd
  .command('models')
  .description('List the ONNX models, their sources and whether each is present')
  .addHelpText('after', `
Examples:
  $ omc jev-onnx models                         List the models and their state`)
  .action(() => {
    process.exit(jevOnnxModelsCommand());
  });

jevOnnxCmd
  .command('download <model>')
  .description('Download a model from its pinned revision, or create a local export with --source')
  .option('--source <checkpoint>', 'Official GLiClass Instruct checkpoint directory (local export models only)')
  .addHelpText('after', `
Examples:
  $ omc jev-onnx download gliclass-edge-v3.0    Download the default model
  $ omc jev-onnx download gliclass-instruct-edge-v1.0 --source ./checkpoint`)
  .action(async (model: string, options: { source?: string }) => {
    process.exit(await jevOnnxDownloadCommand(model, { source: options.source }));
  });

jevOnnxCmd
  .command('verify <model>')
  .description('Check the size and SHA-256 of every file of a model against its pins')
  .addHelpText('after', `
Examples:
  $ omc jev-onnx verify gliclass-edge-v3.0      Verify the default model`)
  .action(async (model: string) => {
    process.exit(await jevOnnxVerifyCommand(model));
  });

jevOnnxCmd
  .command('probe <model>')
  .description('Measure a model on examples (JSONL: text, labels, expected): accuracy and top-probability spread')
  .requiredOption('--examples <file>', 'JSONL file of examples')
  .addHelpText('after', `
Examples:
  $ omc jev-onnx probe gliclass-edge-v3.0 --examples ./examples.jsonl`)
  .action(async (model: string, options: { examples: string }) => {
    process.exit(await jevOnnxProbeCommand(model, { examples: options.examples }));
  });

jevOnnxCmd
  .command('install-runtime')
  .description('Install the ONNX runtime packages (onnxruntime-node, tokenizers) into the OMC models directory')
  .addHelpText('after', `
Examples:
  $ omc jev-onnx install-runtime                Install the pinned runtime packages`)
  .action(() => {
    process.exit(jevOnnxInstallRuntimeCommand());
  });

jevOnnxCmd
  .command('serve')
  .description('Serve the Jev API on a loopback address (needs OMC_JEV_ONNX=1)')
  .option('--host <address>', 'Loopback address to listen on (127.0.0.1 or ::1)', '127.0.0.1')
  .option('--port <port>', 'Port to listen on', '8768')
  .option('--model <id>', 'Model to serve; repeat for several (the first is the default)', (value: string, previous: string[]) => [...previous, value], [] as string[])
  .addHelpText('after', `
Examples:
  $ OMC_JEV_ONNX=1 omc jev-onnx serve           Serve the default model on 127.0.0.1:8768
  $ OMC_JEV_ONNX=1 omc jev-onnx serve --port 9000 --model gliclass-base-v3.0`)
  .action(async (options: { host: string; port: string; model: string[] }) => {
    process.exit(await jevOnnxServeCommand({ host: options.host, port: Number(options.port), models: options.model }));
  });

const planCmd = program
  .command('plan')
  .description('Plan attestation: record the approved text of a plan file');

planCmd
  .command('attest [file]')
  .description('Attest the current text of a plan file (a local record, not a human approval)')
  .option('--checkbox-only', 'Accept a change that only ticks checkboxes of the attested version')
  .option('--show', 'Print the attested hash and the status of the plan (default plan when no file)')
  .option('--clear', 'Remove the attested version of the plan')
  .option('--target <selector>', 'Plan selector: root (legacy brief) or a plan id; default is the only PRD')
  .action((file: string | undefined, options: { checkboxOnly?: boolean; show?: boolean; clear?: boolean; target?: string }) => {
    planAttestCommand({ ...options, file });
  });

// Delivery check: runs OMC_DELIVERY_CHECK_COMMAND for a review, merge or push stage (reads the repository only).
const deliveryCmd = program
  .command('delivery')
  .description('Delivery checks run before review, merge or push');

deliveryCmd
  .command('check')
  .description('Run the configured delivery check for a stage (exit 0 only when accepted)')
  .requiredOption('--stage <stage>', 'Stage to check: review, merge or push')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc delivery check --stage review           Check the review stage
  $ omc delivery check --stage push --json      Output the verdict as JSON`)
  .action((options, command) => {
    const exitCode = deliveryCheckCommand({ stage: options.stage, json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

program
  .command('presence')
  .description('Show the user presence (active, away or unknown) and the source it was read from')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc presence                                 Show the presence of this machine
  $ omc presence --json                         Output the presence as JSON`)
  .action(async (_options, command) => {
    const exitCode = await presenceCommand({ json: command.optsWithGlobals().json ?? false });
    process.exit(exitCode);
  });

// Tool-result compression: the savings log of OMC_COMPRESS_OUTPUT, a dry run of the cut on a file, and the rules file with its trust gate.
const compressCmd = program
  .command('compress')
  .description('Tool-result compression: savings log, dry run of the cut and the rules file');

compressCmd
  .command('stats')
  .description('Show the bytes saved by the tool-result compression (reads the savings log only)')
  .option('--since <window>', 'today, or a number of days from 1d to 30d (default 7d)')
  .option('--by <field>', 'group the totals by tool, kind, rule, agent, or by day, week or month')
  .option('--csv', 'Output the totals as CSV (the group field, before, after, saved, pct)')
  .option('--discover', 'List the Bash commands of this project\'s session transcripts that no rule or filter cuts (takes only --json)')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc compress stats                          Savings of the last 7 days
  $ omc compress stats --since today --by tool  Today's savings per tool
  $ omc compress stats --since 30d --json       Savings of the last 30 days as JSON
  $ omc compress stats --by day --csv          Daily savings as CSV
  $ omc compress stats --discover --json       Bash commands worth a rule, as JSON`)
  .action(async (options) => {
    process.exit(options.discover
      ? await compressDiscoverCommand({ json: options.json, since: options.since, by: options.by, csv: options.csv })
      : compressStatsCommand(options));
  });

compressCmd
  .command('simulate <file>')
  .description('Show what the generic cut would save on a file (writes nothing; command filters are not simulated)')
  .option('--tool <name>', 'tool whose result the file is (default Bash)')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc compress simulate build.log             Kind and sizes of the generic cut of a Bash result
  $ omc compress simulate page.html --tool WebFetch --json

Command filters (git, cargo, go test, ...) run before the generic cut in the hook; simulate does not run them.`)
  .action((file, options) => {
    process.exit(compressSimulateCommand(file, options));
  });

const compressRulesCmd = compressCmd
  .command('rules')
  .description('Check the compression rules files or explain the rule of a command');

compressRulesCmd
  .command('validate')
  .description('Check the user and project rules files (exit 1 when one does not check)')
  .addHelpText('after', `
Examples:
  $ omc compress rules validate                 Check the rules files of this project and of the user`)
  .action(() => {
    process.exit(compressRulesValidateCommand());
  });

compressRulesCmd
  .command('explain <command>')
  .description('Show the rule that a Bash command matches, as the hook applies it')
  .addHelpText('after', `
Examples:
  $ omc compress rules explain "make test"       Show the rule for make test`)
  .action((command: string) => {
    process.exit(compressRulesExplainCommand(command));
  });

compressRulesCmd
  .command('test')
  .description('Run the tests of the built-in, user and trusted project rules (exit 1 when one fails)')
  .option('--rule <id>', 'run the tests of this rule only')
  .addHelpText('after', `
Examples:
  $ omc compress rules test                     Run every rule test
  $ omc compress rules test --rule uv-sync      Run the tests of uv-sync`)
  .action((options) => {
    process.exit(compressRulesTestCommand(options));
  });

compressCmd
  .command('trust')
  .description('Trust the project compression rules file as it is now (by its sha256)')
  .addHelpText('after', `
Examples:
  $ omc compress trust                          Trust the rules file of this project`)
  .action(async () => {
    process.exit(await compressTrustCommand());
  });

// Cost per model from CodexBar's cost report (off unless OMC_MODEL_COST=1).
program
  .command('model-cost')
  .description('Cost per model from CodexBar cost reports (needs OMC_MODEL_COST=1)')
  .option('--provider <name>', 'codex or claude (default: codex)')
  .option('--mode <mode>', 'current (the latest model) or all (default: current)')
  .option('--model <name>', 'report this model instead of the current one')
  .option('--days <n>', 'limit to the last N days of rows', integerOption(1))
  .option('--format <format>', 'text or json (default: text)')
  .option('--pretty', 'pretty-print the JSON output')
  .option('--input <path>', "read the codexbar cost JSON from a file, or '-' for stdin")
  .addHelpText('after', `
Examples:
  $ OMC_MODEL_COST=1 omc model-cost                          Cost of the current Codex model
  $ OMC_MODEL_COST=1 omc model-cost --mode all --format json Cost per model as JSON`)
  .action(async (options) => {
    const exitCode = await modelCostCommand(options);
    process.exit(exitCode);
  });

// Authority-surface precheck of a pull request, read through gh (exit 3: a maintainer decides before review).
program
  .command('pr-precheck <pr>')
  .description('Assess a pull request for changes to the authority surface before it is reviewed (reads through gh)')
  .option('--repo <owner/repo>', 'Repository of the pull request (default: the one in its URL)')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Exit codes: 0 allow_triage, 3 manual_required, 2 the precheck could not run.

Examples:
  $ omc pr-precheck 7 --repo owner/repo        Assess PR #7 of owner/repo
  $ omc pr-precheck 7 --json                   Output the assessment as JSON`)
  .action(async (pr: string, options: { repo?: string; json?: boolean }) => {
    process.exit(await prPrecheckCommand({ pr, repo: options.repo, json: options.json }));
  });

// Deep PR verification in a container (switch: OMC_ENABLE_VERIFY_PR=1).
verifyPrCommand(program);

// Checks of the change since its base (lint, types, tests), reusing passes of an unchanged tree.
registerCheckCommand(program);

// Knowledge Work context mode: dev, knowledge or auto (the keyword hook's note needs OMC_KNOWLEDGE_MODE=1).
const kmCmd = program
  .command('km')
  .description('Knowledge Work context mode of this project: dev, knowledge or auto');

kmCmd
  .command('on')
  .description('Use the knowledge context for this project')
  .addHelpText('after', `
Examples:
  $ omc km on                                   Store the knowledge mode`)
  .action(() => {
    process.exit(kmCommand('on'));
  });

kmCmd
  .command('off')
  .description('Use the dev context for this project')
  .addHelpText('after', `
Examples:
  $ omc km off                                  Store the dev mode`)
  .action(() => {
    process.exit(kmCommand('off'));
  });

kmCmd
  .command('auto')
  .description('Decide the context from each prompt and the project files')
  .addHelpText('after', `
Examples:
  $ omc km auto                                 Store the auto mode`)
  .action(() => {
    process.exit(kmCommand('auto'));
  });

kmCmd
  .command('status')
  .description('Show the stored mode and whether OMC_KNOWLEDGE_MODE is on')
  .addHelpText('after', `
Examples:
  $ omc km status                               Show the mode and the switch`)
  .action(() => {
    process.exit(kmCommand('status'));
  });

// Switches that wait for a decision (features/whats-new): list them, or record the answer.
const whatsNewCmd = program
  .command('whats-new')
  .description('List switches that wait for your decision, or record on|off|later for one')
  .option('--json', 'Output as JSON')
  .addHelpText('after', `
Examples:
  $ omc whats-new                         List the switches that wait for a decision
  $ omc whats-new --json                  Output the list as JSON
  $ omc whats-new record OMC_REPLY_ENABLED on       Write the switch to settings.json and stop asking`)
  .action(async (_options, command) => {
    const result = whatsNewList({ json: command.optsWithGlobals().json ?? false });
    (result.exitCode === 0 ? console.log : console.error)(result.output);
    process.exit(result.exitCode);
  });

whatsNewCmd
  .command('record <id> <decision>')
  .description('Record your answer for one switch: on (writes it to settings.json), off, or later')
  .option('--force', 'With on: overwrite the value the switch already has in settings.json')
  .action(async (id: string, decision: string, options: { force?: boolean }) => {
    const result = whatsNewRecord({ id, decision, force: options.force === true });
    (result.exitCode === 0 ? console.log : console.error)(result.output);
    process.exit(result.exitCode);
  });

// OMC features from the registry: list them, or switch one on or off in settings.json.
program.addCommand(featuresCommand());

// Named Claude Code sessions driven from the shell (omc term run, init, info).
registerTermCommand(program);

// Headless AFK ralph launcher (factory AFK profile + declared verify commands).
ralphCommand(program);
budgetCommand(program);

// `omc usage`: token usage and cost at list prices by day, project, worktree, agent or model. Off unless OMC_USAGE_REPORT=1.
if (process.env.OMC_USAGE_REPORT === '1') {
  program
    .command('usage')
    .description('Token usage and cost at list prices by day, project, worktree, agent or model (not a bill)')
    .option('--since <duration|date>', 'Only include usage since a duration (e.g. 7d, 24h) or absolute date', '7d')
    .option('--by <fields>', 'Group by these fields, comma-separated: day, project, worktree, agent, model', 'day,project,agent')
    .option('--project <path>', 'Only count the project of this directory')
    .option('--json', 'Output the report as JSON')
    .action(async (options) => {
      const code = await usageReportCommand(options);
      if (code !== 0) process.exit(code);
    });
}

// Refinement controller: frozen rubric, two blind judges, acceptance on conservative gain. Off by default: the command spends judge calls and writes run state.
if (process.env.OMC_REFINE === '1') refineCommand(program);

/**
 * Setup command - Official CLI entry point for omc-setup
 *
 * User-friendly command that syncs all OMC components:
 * - Installs/updates hooks, agents, and skills
 * - Reconciles runtime state after updates
 * - Shows clear summary of what was installed/updated
 */
program
  .command('setup [platform]')
  .description('Run OMC setup to sync all components (hooks, agents, skills), or set up one platform (whatsapp)')
  .option('-f, --force', 'Force reinstall even if already up to date')
  .option('-q, --quiet', 'Suppress output except for errors')
  .option('--no-plugin', 'Install bundled skills from the current package instead of relying on plugin-provided skills')
  .option('--plugin-dir-mode', 'Treat OMC as launched via --plugin-dir at runtime (skip agent/skill copy; HUD + hooks + CLAUDE.md still installed)')
  .option('--skip-hooks', 'Skip hook installation')
  .option('--force-hooks', 'Force reinstall hooks even if unchanged')
  .option('--accept-ban-risk', 'With whatsapp: accept that WhatsApp can restrict the account (Baileys is unofficial)')
  .addHelpText('after', `
Examples:
  $ omc setup                     Sync all OMC components
  $ omc setup --force             Force reinstall everything
  $ omc setup --no-plugin         Force local bundled skill installation
  $ omc setup --plugin-dir-mode   Skip agent/skill copy (used with claude --plugin-dir)
  $ omc setup --quiet             Silent setup for scripts
  $ omc setup --skip-hooks        Install without hooks
  $ omc setup --force-hooks       Force reinstall hooks
  $ omc setup whatsapp --accept-ban-risk   Accept the WhatsApp (Baileys) ban risk`)
  .action(async (platform: string | undefined, options) => {
    if (platform !== undefined) {
      const outcome = platform === 'whatsapp'
        ? setupWhatsApp({ acceptBanRisk: !!options.acceptBanRisk })
        : { code: 2, message: `Unknown setup target: ${platform}` };
      if (outcome.code === 0) {
        console.log(chalk.green(outcome.message));
        return;
      }
      console.error(chalk.yellow(outcome.message));
      process.exit(outcome.code);
    }

    if (!options.quiet) {
      console.log(chalk.blue('Oh-My-ClaudeCode Setup\n'));
    }

    // Step 1: Run installation (which handles hooks, agents, skills)
    if (!options.quiet) {
      console.log(chalk.gray('Syncing OMC components...'));
    }

    // Commander exposes negated flags like `--no-plugin` as `options.plugin === false`
    // rather than `options.noPlugin`. Keep the installer API explicit.
    const useLocalBundledSkills = options.plugin === false;

    // Dev plugin-dir mode: skip agent/skill copy because the plugin already
    // provides them at runtime via `claude --plugin-dir <path>` (or `omc --plugin-dir`).
    // Auto-detected from OMC_PLUGIN_ROOT (set by `omc --plugin-dir` in src/cli/launch.ts).
    let pluginDirMode = !!options.pluginDirMode;
    if (!pluginDirMode && process.env[OMC_PLUGIN_ROOT_ENV]) {
      pluginDirMode = true;
      if (!options.quiet) {
        console.log(chalk.gray(`Detected ${OMC_PLUGIN_ROOT_ENV} — entering dev plugin-dir mode`));
      }
    }
    if (pluginDirMode && useLocalBundledSkills) {
      if (!options.quiet) {
        console.log(chalk.yellow('Warning: --plugin-dir-mode and --no-plugin conflict; --no-plugin takes precedence'));
      }
      pluginDirMode = false;
    }
    if (pluginDirMode && !options.quiet) {
      console.log(chalk.gray('Dev plugin-dir mode: skipping agent/skill sync (plugin provides them via --plugin-dir)'));
    }

    const result = installOmc({
      force: !!options.force,
      verbose: !options.quiet,
      skipClaudeCheck: true,
      forceHooks: !!options.forceHooks,
      skipHooks: !!options.skipHooks,
      noPlugin: useLocalBundledSkills,
      pluginDirMode,
    });

    if (!result.success) {
      console.error(chalk.red(`Setup failed: ${result.message}`));
      if (result.errors.length > 0) {
        result.errors.forEach(err => console.error(chalk.red(`  - ${err}`)));
      }
      process.exit(1);
    }

    ensureContainedFsAddon(getPackageDir(), (message) => console.log(chalk.yellow(message)));

    // Step 2: Show summary
    if (!options.quiet) {
      console.log('');
      console.log(chalk.green('Setup complete!'));
      console.log('');

      if (result.installedAgents.length > 0) {
        console.log(chalk.gray(`  Agents:   ${result.installedAgents.length} synced`));
      }
      if (result.installedCommands.length > 0) {
        console.log(chalk.gray(`  Commands: ${result.installedCommands.length} synced`));
      }
      if (result.installedSkills.length > 0) {
        console.log(chalk.gray(`  Skills:   ${result.installedSkills.length} synced`));
      }
      if (result.hooksConfigured) {
        console.log(chalk.gray('  Hooks:    configured'));
      }
      if (result.hookConflicts.length > 0) {
        console.log('');
        console.log(chalk.yellow('  Hook conflicts detected:'));
        result.hookConflicts.forEach(c => {
          console.log(chalk.yellow(`    - ${c.eventType}: ${c.existingCommand}`));
        });
      }

      const installed = getInstalledVersion();
      const reportedVersion = installed?.version ?? version;

      console.log('');
      console.log(chalk.gray(`Version: ${reportedVersion}`));
      if (reportedVersion !== version) {
        console.log(chalk.gray(`CLI package version: ${version}`));
      }
      console.log(chalk.gray('Start Claude Code and use /oh-my-claudecode:omc-setup for interactive setup.'));
    }
  });

/**
 * HUD command - Run the OMC HUD statusline renderer
 * In --watch mode, loops continuously for use in a tmux pane.
 */
program
  .command('hud')
  .description('Run the OMC HUD statusline renderer')
  .option('--watch', 'Run in watch mode (continuous polling for tmux pane)')
  .option('--interval <ms>', 'Poll interval in milliseconds', parseHudWatchInterval, 1000)
  .action(async (options) => {
    const { main: hudMain } = await import('../hud/index.js');
    if (options.watch) {
      await runHudWatchLoop({ intervalMs: options.interval, hudMain });
    } else {
      await hudMain();
    }
  });

const prCmd = program
  .command('pr')
  .description('Bind pull requests to sessions by hand (needs OMC_SESSION_PR=1)');

prCmd
  .command('bind <reference>')
  .description('Bind a pull request (number, #number or URL) to a session')
  .option('-s, --session <id>', 'Session id (default: the current Claude Code session)')
  .action((reference: string, options) => {
    const exitCode = prBindCommand(reference, { session: options.session });
    if (exitCode !== 0) process.exit(exitCode);
  });

prCmd
  .command('list')
  .description('List pull request bindings, optionally for one session or pull request')
  .option('-s, --session <id>', 'Only bindings of this session id')
  .option('--pr <number>', 'Only bindings of this pull request number')
  .action((options) => {
    const exitCode = prListCommand({ session: options.session, pr: options.pr });
    if (exitCode !== 0) process.exit(exitCode);
  });

prCmd
  .command('unbind <number>')
  .description('Remove a pull request binding from a session')
  .option('-s, --session <id>', 'Session id (default: the current Claude Code session)')
  .action((reference: string, options) => {
    const exitCode = prUnbindCommand(reference, { session: options.session });
    if (exitCode !== 0) process.exit(exitCode);
  });

program
  .command('refs [number]')
  .description('Show who works on an issue or pull request number, and who only mentions it')
  .option('--all', 'Every repository, not only the one of this directory; bindings made by hand still come only from the current project')
  .option('--json', 'Output as JSON')
  .action((number: string | undefined, options) => {
    const exitCode = refsCommand(number, { all: options.all, json: options.json });
    if (exitCode !== 0) process.exit(exitCode);
  });

const attention = program
  .command('attention')
  .description('List the sessions and OMC items that wait for you (replies need OMC_ATTENTION=1)')
  .option('--json', 'Print the queue as JSON')
  .option('--all', 'Keep the host sessions of every directory (OMC items stay those of this one)')
  .option('--agents', 'Show every Claude session and team worker by directory, with its state')
  .option(
    '--hosts [names]',
    'Also list the agents of other computers of the ssh registry: comma-separated names, or every one with no value (implies --agents)',
  )
  .addOption(new Option('--exclude-off-record', 'With --agents: leave out the sessions switched off-record and count them').hideHelp())
  .addOption(new Option('--refresh-cache', 'Write the HUD cache and print nothing').hideHelp())
  .action(async (options) => {
    const { attentionCommand } = await import('./commands/attention.js');
    const result = await attentionCommand({
      json: options.json ?? false,
      all: options.all ?? false,
      agents: options.agents ?? false,
      hosts: options.hosts === undefined ? undefined : options.hosts === true ? null : String(options.hosts).split(','),
      excludeOffRecord: options.excludeOffRecord ?? false,
      refreshCache: options.refreshCache ?? false,
    });
    console.log(result.stdout);
    process.exitCode = result.code;
  });

program
  .command('answer [askId] [text...]')
  .description('List the open questions the agents asked, or answer one (opt-in: OMC_WISHLIST=1). Text that starts with "-" goes after "--"; "-" reads the answer from stdin')
  .option('--drop <askId>', 'reject an open question: no answer will be handed over for it')
  .option('--from-script', 'a script the user runs: skips the terminal and agent checks of a write (see TOOLS.md)')
  .action(async (askId: string | undefined, words: string[], opts: { drop?: string; fromScript?: boolean }) => {
    const { answerCommand } = await import('./commands/answer.js');
    const result = await answerCommand({
      askId,
      text: words.length > 0 ? words.join(' ') : undefined,
      drop: opts.drop,
      fromScript: opts.fromScript,
    });
    console.log(result.stdout);
    process.exitCode = result.code;
  });

const wish = program
  .command('wish')
  .description('List and close the wishes kept for a person (opt-in: OMC_WISHLIST=1)');

wish
  .command('list')
  .description('List the open wishes of this project')
  .option('--json', 'Print the open wishes as JSON')
  .action(async (options) => {
    const { wishListCommand } = await import('./commands/wish.js');
    const result = wishListCommand({ json: options.json ?? false });
    console.log(result.stdout);
    process.exitCode = result.code;
  });

wish
  .command('done <wishKey>')
  .description('Mark an open wish done')
  .action(async (wishKey: string) => {
    const { wishStatusCommand } = await import('./commands/wish.js');
    const result = wishStatusCommand(wishKey, 'done');
    console.log(result.stdout);
    process.exitCode = result.code;
  });

wish
  .command('drop <wishKey>')
  .description('Drop a wish that no longer applies')
  .action(async (wishKey: string) => {
    const { wishStatusCommand } = await import('./commands/wish.js');
    const result = wishStatusCommand(wishKey, 'dropped');
    console.log(result.stdout);
    process.exitCode = result.code;
  });

const dream = program
  .command('dream')
  .description('Advisory exploration of git history and .omc state (opt-in: OMC_DREAM=1)');

dream
  .command('dry-run')
  .description('Print dreaming proposals; writes nothing')
  .option('--limit <n>', 'Number of recent commits to read (1-200)', integerOption(1, 200), 20)
  .option('--json', 'Print the preview as JSON')
  .action(async (options) => {
    const { dreamDryRunCommand } = await import('./dream.js');
    const result = dreamDryRunCommand({ json: options.json ?? false, limit: options.limit });
    console.log(result.stdout);
    process.exitCode = result.code;
  });

dream
  .command('submit <id>')
  .description('Keep a dry-run proposal as an idea wish (needs OMC_WISHLIST=1); it runs nothing')
  .option('--limit <n>', 'Commit window the proposal was read from (1-200)', integerOption(1, 200), 20)
  .action(async (id: string, options) => {
    const { dreamDecisionCommand } = await import('./dream.js');
    const result = dreamDecisionCommand('submit', id, { limit: options.limit });
    console.log(result.stdout);
    process.exitCode = result.code;
  });

dream
  .command('promote <id>')
  .description('Mark a submitted proposal promoted and print it for you to act on; runs nothing')
  .action(async (id: string) => {
    const { dreamDecisionCommand } = await import('./dream.js');
    const result = dreamDecisionCommand('promote', id);
    console.log(result.stdout);
    process.exitCode = result.code;
  });

dream
  .command('reject <id>')
  .description('Drop a submitted proposal')
  .action(async (id: string) => {
    const { dreamDecisionCommand } = await import('./dream.js');
    const result = dreamDecisionCommand('reject', id);
    console.log(result.stdout);
    process.exitCode = result.code;
  });

dream
  .command('defer <id>')
  .description('Keep a submitted proposal open for later')
  .action(async (id: string) => {
    const { dreamDecisionCommand } = await import('./dream.js');
    const result = dreamDecisionCommand('defer', id);
    console.log(result.stdout);
    process.exitCode = result.code;
  });

dream
  .command('loop-template')
  .description('Print the body of .claude/loop.md: the dry run, run only when the task list is empty')
  .action(async () => {
    const { dreamLoopTemplateCommand } = await import('./dream.js');
    const result = dreamLoopTemplateCommand();
    console.log(result.stdout);
    process.exitCode = result.code;
  });

attention
  .command('reply <sessionId> <text...>')
  .description('Send a reply into the panel of a session that waits for you')
  .action(async (sessionId: string, words: string[]) => {
    const { attentionReply } = await import('./commands/attention.js');
    const result = await attentionReply(sessionId, words.join(' '));
    console.log(result.stdout);
    process.exitCode = result.code;
  });

program
  .command('mission-board')
  .description('Render the opt-in mission board snapshot for the current workspace')
  .option('--json', 'Print raw mission-board JSON')
  .option('-s, --session <id>', 'Restrict the snapshot to a single session id')
  .option('--serve', 'Serve the live mission board over HTTP (needs OMC_MISSION_BOARD_SERVE=1)')
  .option('--port <port>', 'Port for --serve; 0 picks a free port', integerOption(0, 65535), 0)
  .option('--host <host>', 'Address for --serve; a non-loopback address needs --token', '127.0.0.1')
  .option('--token <token>', 'Token every --serve request must present (Bearer header or token query parameter)')
  .action(async (options) => {
    const cwd = process.cwd();

    if (options.serve) {
      if (process.env.OMC_MISSION_BOARD_SERVE !== '1') {
        console.error(chalk.red('Error: --serve needs OMC_MISSION_BOARD_SERVE=1'));
        process.exitCode = 1;
        return;
      }
      const { startMissionBoardServer } = await import('../hud/mission-board-serve.js');
      try {
        const board = await startMissionBoardServer(cwd, {
          host: options.host,
          port: options.port,
          token: options.token,
          session: options.session,
          onError: (error) => console.error(chalk.yellow(`mission board: ${error instanceof Error ? error.message : String(error)}`)),
        });
        console.log(`Mission board: ${board.url}`);
      } catch (error) {
        console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
        process.exitCode = 1;
      }
      return;
    }

    const { renderMissionBoard } = await import('../hud/mission-board.js');
    const {
      collectMissionBoardSnapshot,
      listSnapshotSessionIds,
      MISSION_BOARD_SNAPSHOT_CONFIG,
    } = await import('../hud/mission-board-serve.js');

    // This command has no [CC] stdin, so session ids must come from persisted
    // snapshots. With none, discover teams in memory rather than using a
    // process-scoped session id that would create disposable state on every read.
    const sessionIds = options.session ? [options.session] : listSnapshotSessionIds(cwd);

    let state;
    try {
      state = collectMissionBoardSnapshot(cwd, sessionIds);
    } catch (error) {
      console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
      process.exitCode = 1;
      return;
    }

    if (options.json) {
      console.log(JSON.stringify(state, null, 2));
      return;
    }

    const lines = renderMissionBoard(state, MISSION_BOARD_SNAPSHOT_CONFIG);

    console.log(lines.length > 0 ? lines.join('\n') : '(no active missions)');
  });

program
  .command('tasks [words...]')
  .description('Show the task lists of the agents of a session, or edit the main list: done|drop|start|rm <n|text>, append <text>, export [file], import [file], events tail|export|prune|serve (opt-in: OMC_TASK_LIST=1; the event journal: OMC_TASK_JOURNAL=1), ado status|projects|push|pull|sync (opt-in: OMC_TASK_ADO=1)')
  .option('-s, --session <id>', 'The session (default: CLAUDE_CODE_SESSION_ID, which the host sets in Bash)')
  .option('--agent <key>', 'Show the list of one agent only (main or an agent id); an edit refuses it')
  .option('--force', 'With export: overwrite a TODO.md that is not in OMC list format')
  .option('--json', 'Print the lists as JSON')
  .option('--since <n>', 'events tail and export: the checkpoint to read after (default 0)')
  .option('--limit <n>', 'events tail: at most this many records per read (1 to 10000, default 1000)')
  .option('--follow', 'events tail: keep printing new records every second')
  .option('--exit-on-stdin-eof', 'events tail with --follow: stop when stdin closes')
  .option('--port <n>', 'events serve: the loopback port (0 picks a free one, default 0)')
  .option('--dry-run', 'ado push, pull and sync: print what would be sent or saved, and write nothing')
  .option('--pull-only', 'ado sync: only pull from Azure DevOps')
  .option('--push-only', 'ado sync: only push to Azure DevOps')
  .option('--reconcile', 'ado sync: run the reconciliation scan now (not with --pull-only or --push-only)')
  .option('--prefer-ado', 'ado pull and sync: on a conflict the Azure DevOps version wins')
  .option('--prefer-local', 'ado pull and sync: on a conflict the local version wins')
  .option('--prefer-newer', 'ado pull and sync: on a conflict the newer version wins (default)')
  .option('--area-path <path>', 'ado pull and sync: pull only work items under this area path')
  .option('--iteration-path <path>', 'ado pull and sync: pull only work items under this iteration path')
  .option('--types <list>', 'ado pull and sync: pull only these work item types (comma-separated)')
  .option('--states <list>', 'ado pull and sync: pull only these states (comma-separated)')
  .action(async (words: string[], options) => {
    const { tasksCommand } = await import('./commands/tasks.js');
    const result = await tasksCommand(words, {
      force: options.force,
      session: options.session,
      agent: options.agent,
      json: options.json ?? false,
      since: options.since,
      limit: options.limit,
      follow: options.follow ?? false,
      exitOnStdinEof: options.exitOnStdinEof ?? false,
      port: options.port,
      ado: {
        dryRun: options.dryRun === true,
        pullOnly: options.pullOnly === true,
        pushOnly: options.pushOnly === true,
        reconcile: options.reconcile === true,
        prefer: [options.preferAdo && 'ado', options.preferLocal && 'local', options.preferNewer && 'newer'].filter(Boolean) as string[],
        areaPath: options.areaPath,
        iterationPath: options.iterationPath,
        types: options.types,
        states: options.states,
      },
    });
    if (result.stdout !== '') console.log(result.stdout);
    if (result.stderr) console.error(result.stderr);
    process.exitCode = result.code;
  });

const computerCmd = program
  .command('computer')
  .description('Computer use over the qwen-cua-driver server (opt-in: OMC_COMPUTER=1)');

computerCmd
  .command('doctor')
  .description('Check that this host can run computer use (on Linux: that DISPLAY is set)')
  .action(async () => {
    const { computerDoctorCommand } = await import('./commands/computer.js');
    const result = computerDoctorCommand();
    console.log(result.stdout);
    process.exitCode = result.code;
  });

/**
 * Team command - CLI API for team worker lifecycle operations
 * Exposes OMC's `omc team api` interface.
 *
 * helpOption(false) prevents commander from intercepting --help;
 * our teamCommand handler provides its own help output.
 */
program
  .command('team')
  .description('Team CLI API for worker lifecycle operations')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'team subcommand arguments')
  .action(async (args: string[]) => {
    await teamCommand(args);
  });

/**
 * Session coordinator command - an MCP server that drives background sessions for an external controller
 */
program
  .command('session-coordinator [subcommand] [args...]')
  .description('Session coordinator: serve | status (see docs/COORDINATOR.md)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (subcommand: string | undefined, args: string[] | undefined) => {
    const { sessionCoordinatorCommand } = await import('./commands/session-coordinator.js');
    process.exitCode = await sessionCoordinatorCommand(subcommand, args ?? []);
  });

/**
 * Browser hub for the session coordinator - serves a page for sessions, questions and permissions (docs/COORDINATOR.md)
 */
program
  .command('hub [subcommand] [args...]')
  .description('Browser hub: serve (needs OMC_HUB=1)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (subcommand: string | undefined, args: string[] | undefined) => {
    const { hubCommand } = await import('./commands/hub.js');
    process.exitCode = await hubCommand(subcommand, args ?? []);
  });

/**
 * Stream Deck control of interactive cmux sessions: status | reply (see docs/STREAMDECK.md)
 */
program
  .command('deck [subcommand] [args...]')
  .description('Stream Deck control: status | reply (see docs/STREAMDECK.md)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (subcommand: string | undefined, args: string[] | undefined) => {
    const { deckCommand } = await import('./commands/deck.js');
    process.exitCode = await deckCommand(subcommand, args ?? []);
  });

/**
 * Stack command - read-only classification of a dependent PR-stack layer (OMC_TEAM_STACK_BASE=1)
 */
program
  .command('stack')
  .description('Inspect a dependent PR-stack layer')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'stack subcommand arguments')
  .action(async (args: string[]) => {
    await stackCommand(args);
  });

/**
 * Autoresearch command - hard-deprecated shim preserved only for migration messaging
 */
program
  .command('autoresearch')
  .description('Hard-deprecated shim that redirects users to deep-interview + autoresearch skill')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'autoresearch subcommand arguments')
  .action(async (args: string[]) => {
    await autoresearchCommand(args);
  });

/**
 * `omc operate` — drives a Claude session in a tmux pane toward a goal, with a repair budget and the finalize gate.
 */
const operateCmd = program
  .command('operate')
  .description('Drive a Claude session in a tmux pane toward a goal (observe, start, status, resume, stop)');

operateCmd
  .command('observe')
  .description('Print the pane state, rate-limit analysis and the session linked to a pane; sends nothing')
  .requiredOption('--pane <id>', 'tmux pane id, for example %7')
  .option('--json', 'print the observation as JSON')
  .action((options) => {
    process.exitCode = operateObserve({ cwd: process.cwd(), pane: options.pane, json: options.json === true });
  });

operateCmd
  .command('start')
  .description('Send a goal to a Claude session and drive it until the finalize gate passes or the budget is spent')
  .requiredOption('--goal <text>', 'the goal the session must reach')
  .option('--pane <id>', 'tmux pane of a running session; without it claude starts in a new pane')
  .option('--max-iterations <n>', 'observations before the window closes', (value: string) => Number(value), OPERATE_DEFAULTS.maxIterations)
  .option('--no-finalize', 'end a completed session as completed_unverified instead of requiring the finalize gate')
  .option('--restart', 'restart a pane that exited, after a receipt of the session is written')
  .option('--detach', 'run the loop in a detached process')
  .action(async (options) => {
    process.exitCode = await operateStart({
      cwd: process.cwd(),
      goal: options.goal,
      pane: options.pane,
      maxIterations: options.maxIterations,
      noFinalize: options.finalize === false,
      restart: options.restart === true,
      detach: options.detach === true,
    });
  });

operateCmd
  .command('status [id]')
  .description('Show one operate run, or every saved run')
  .option('--json', 'print JSON')
  .action((id: string | undefined, options) => {
    process.exitCode = operateStatus({ cwd: process.cwd(), id, json: options.json === true });
  });

operateCmd
  .command('resume <id>')
  .description('Continue a run that stopped in a state that can be resumed')
  .action(async (id: string) => {
    process.exitCode = await operateResume({ cwd: process.cwd(), id });
  });

operateCmd
  .command('stop <id>')
  .description('Ask a running loop to end at its next observation')
  .action((id: string) => {
    process.exitCode = operateStop({ cwd: process.cwd(), id });
  });

/**
 * Ralphthon command - Autonomous hackathon lifecycle
 *
 * Deep-interview generates PRD, ralph loop executes tasks,
 * auto-hardening phase, terminates after clean waves.
 */
const crashCmd = program
  .command('crash')
  .description('Log of OMC failures of hooks, the MCP server and the CLI (written with OMC_CRASH_LOG=1)');

crashCmd
  .command('list')
  .description('Group recorded crashes by signature')
  .option('--json', 'Output as JSON')
  .action((options) => {
    crashListCommand({ json: Boolean(options.json) });
  });

crashCmd
  .command('report <signature>')
  .description('Show the sanitized text of one crash; with --confirm, file a GitHub issue')
  .option('--confirm <hash>', 'First 12 characters of the sha256 that the preview prints')
  .action((signature: string, options) => {
    process.exitCode = printCrashReport(crashReportCommand(signature, { confirm: options.confirm as string | undefined }));
  });

crashCmd
  .command('show <signature>')
  .description('Show every recorded row of one signature')
  .option('--json', 'Output as JSON')
  .action((signature: string, options) => {
    process.exitCode = crashShowCommand(signature, { json: Boolean(options.json) });
  });

program
  .command('ralphthon')
  .description('Autonomous hackathon lifecycle: interview -> execute -> harden -> done')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'ralphthon arguments')
  .action(async (args: string[]) => {
    await ralphthonCommand(args);
  });

/**
 * Ultragoal command - Durable repo-native multi-goal workflow with Claude /goal handoff
 *
 * Writes plan/ledger artifacts under .omc/ultragoal/ and prints model-facing
 * handoff text that tells the active Claude agent when to invoke /goal,
 * checkpoint progress, and gate final completion behind ai-slop-cleaner +
 * verification + final review evidence. The shell cannot mutate the Claude
 * session /goal directive; this command only persists durable state.
 */
program
  .command('ultragoal')
  .description('Durable repo-native multi-goal workflow with Claude Code /goal handoff (see omc ultragoal help)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'ultragoal subcommand arguments')
  .addHelpText('after', `\n${ULTRAGOAL_HELP}`)
  .action(async (args: string[]) => {
    await ultragoalCommand(args);
  });

/**
 * `omc change-window` — local schedule that blocks commits and pushes in its blocked periods (opt-in per clone).
 */
const collectWindow = (value: string, previous: string[]) => [...previous, value];
const changeWindowCmd = program
  .command('change-window')
  .description('Repository change window: block commits and pushes in a local schedule');

changeWindowCmd
  .command('install')
  .description('Install the git hooks of the window; --window and --tz write its config')
  .option('--window <spec>', 'blocked period such as "mon-fri 10:00-21:00" (repeatable)', collectWindow, [])
  .option('--tz <zone>', 'IANA timezone of the windows')
  .option('--mode <mode>', 'hooks (commit and push hooks) or strict (also reference-transaction and the SSH route)')
  .action((options) => {
    process.exitCode = changeWindowInstall({ cwd: process.cwd(), windows: options.window, tz: options.tz, mode: options.mode });
  });

changeWindowCmd
  .command('uninstall')
  .description('Remove the window and restore the previous git hook settings')
  .action(() => {
    process.exitCode = changeWindowUninstall({ cwd: process.cwd() });
  });

changeWindowCmd
  .command('verify')
  .description('Check the installed wrappers, core.hooksPath, the config and the locator; exit 1 on any problem')
  .action(() => {
    process.exitCode = changeWindowVerify({ cwd: process.cwd() });
  });

changeWindowCmd
  .command('status')
  .description('Show the schedule, whether it blocks now, and the number of pending changes')
  .action(() => {
    process.exitCode = changeWindowStatus({ cwd: process.cwd() });
  });

changeWindowCmd
  .command('list')
  .description('List the ledger of changes')
  .option('--state <state>', 'pending, landed, dropped or all', 'all')
  .action((options) => {
    process.exitCode = changeWindowList({ cwd: process.cwd(), state: options.state });
  });

changeWindowCmd
  .command('record')
  .description('Record the current commit as a pending change')
  .action(() => {
    process.exitCode = changeWindowRecord({ cwd: process.cwd() });
  });

changeWindowCmd
  .command('reconcile')
  .description('Mark pending changes landed when a local branch holds their tree')
  .action(() => {
    process.exitCode = changeWindowReconcile({ cwd: process.cwd() });
  });

changeWindowCmd
  .command('resolve')
  .description('Close a pending change as landed or dropped')
  .requiredOption('--id <change-id>', 'the change id from omc change-window list')
  .requiredOption('--as <outcome>', 'landed or dropped')
  .action((options) => {
    process.exitCode = changeWindowResolve({ cwd: process.cwd(), id: options.id, as: options.as });
  });

/**
 * Review command - Show a code review saved by the report_findings tool
 */
program
  .command('review')
  .description('Show a code review saved by the report_findings tool (see omc review help)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'review subcommand arguments')
  .addHelpText('after', `\n${reviewHelp()}`)
  .action(async (args: string[]) => {
    await reviewCommand(args);
  });

/**
 * Extragoal command - External review gate: a reviewer from another model family judges the branch diff
 */
program
  .command('extragoal')
  .description('External review gate for a finished branch (see omc extragoal help)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'extragoal subcommand arguments')
  .addHelpText('after', `\n${EXTRAGOAL_HELP}`)
  .action(async (args: string[]) => {
    await extragoalCommand(args);
  });

/**
 * Skills command - list and switch bundled skill states (OMC_SKILL_STATES=1 enforces them)
 */
program
  .command('skills')
  .description('List and switch bundled skill states (enforced with OMC_SKILL_STATES=1)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'skills subcommand arguments')
  .addHelpText('after', `\n${SKILLS_HELP}`)
  .action(async (args: string[]) => {
    await skillStatesCommand(args);
  });

/**
 * Replanning hints from explicit feedback: `omc hint add|list|retire|edit`. A hint reorders candidates; it never gates them.
 */
program
  .command('hint')
  .description('Replanning hints from explicit feedback (see omc hint help)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'hint subcommand arguments')
  .addHelpText('after', `\n${HINT_HELP}`)
  .action(async (args: string[]) => {
    try {
      await hintCommand(args);
    } catch (error) {
      console.error(`[hint] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

/**
 * Alias retirement verifier — Issue #3711
 * Read-only eligibility check + generated closure inventory. Never deletes files.
 */
program
  .command('alias-retirement', { hidden: true })
  .description('Alias retirement verifier and generated-closure inventory (issue #3711)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'alias-retirement subcommand arguments')
  .addHelpText('after', `\n${ALIAS_RETIREMENT_HELP}`)
  .action(async (args: string[]) => {
    await aliasRetirementCommand(args ?? []);
  });

program
  .command('toolprune')
  .description('Propose and apply deny rules for tools this project never uses (OMC_TOOLPRUNE)')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'toolprune subcommand arguments')
  .addHelpText('after', `\n${TOOLPRUNE_HELP}`)
  .action((args: string[]) => {
    process.exitCode = toolpruneCommand(args ?? []);
  });

/**
 * Mixture-of-agents presets of the provider proxy (claude-moa-<preset>)
 */
program
  .command('moa')
  .description('Mixture-of-agents presets of the provider proxy')
  .helpOption(false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'moa subcommand arguments')
  .addHelpText('after', `\n${MOA_HELP}`)
  .action((args: string[]) => {
    moaCommand(args ?? []);
  });

/**
 * Graph command - Execute sealed graph descriptors (graph runtime v2)
 */
program.addCommand(graphCommand());
program.addCommand(locksCommand());
program.addCommand(semanticIndexCommand());
program.addCommand(checkpointCommand());
program.addCommand(worktreeCommand());
program.addCommand(undoCommand());
program.addCommand(rollbackPacketCommand());
program.addCommand(sandboxCommand());
program.addCommand(lookoutCommand());
program.addCommand(mcpFilterCommand());
program.addCommand(intakeCommand());
program.addCommand(rtkCheckCommand());
program.addCommand(fleetCommand());
program.addCommand(goalCommand());
if (process.env.OMC_CRON === '1') program.addCommand(cronCommand());
if (process.env.OMC_BOARD === '1') program.addCommand(boardCommand());
if (process.env.OMC_TEAM_REPORT === '1') program.addCommand(teamReportCommand());
if (process.env.OMC_GRAPH_WAITS === '1') program.addCommand(gateCommand());
if (trackerSwitchOn(process.env)) program.addCommand(trackerCommand());
program.addCommand(toolsCommand());
program.addCommand(voiceCommand());
program.addCommand(phoneCommand({ driver: createClaudeDriver({ starter: 'claude', access: bridgeAccess }) }));
program.addCommand(repoRecapCommand());
program.addCommand(factoryCommand());
program.addCommand(buildPolicyCommand());
program.addCommand(secretCommand());
program.addCommand(webchatCommand());
program.addCommand(watchCommand());
program.addCommand(eventWatchCommand());
program.addCommand(eventRulesCommand());
program.addCommand(channelCommand());
program.addCommand(commitmentsCommand());
program.addCommand(prWatchCommand());
program.addCommand(sshCommand());
program.addCommand(egressTunnelCommand());
const mcp = mcpCommand().description('Find, add, list and call MCP servers');
addMcpCallCommands(mcp);
addMcpStaleCommand(mcp);
addMcpShareCommand(mcp);
program.addCommand(mcp);
program.addCommand(instructionsCommand());
program.addCommand(councilCommand());
program.addCommand(guiCommand());
program.addCommand(acpCommand());
if (plansCommandEnabled()) program.addCommand(plansCommand());
if (resourcesCommandEnabled()) program.addCommand(resourcesCommand());
if (process.env.OMC_MOBILE === '1') program.addCommand(mobileCommand());
program.addCommand(a2aCommand());
program.addCommand(referencesCommand());
program.addCommand(remoteCommand());
program.addCommand(profileCommand());
program.addCommand(notifyCommand());
program.addCommand(advisorCommand());
program.addCommand(verifyTreeCommand());
program.addCommand(channelsCommand());
program.addCommand(serveCommand());
program.addCommand(observeCommand());
program.addCommand(msgraphCommand());
program.addCommand(buildDelegateCommand());
program.addCommand(headroomCommand());
program.addCommand(relayCommand());

/**
 * Returns the fully-configured commander program.
 *
 * Exported so tests can drive the real CLI pipeline (e.g.
 * `await buildProgram().parseAsync(['node','omc','setup','--plugin-dir-mode'], { from: 'user' })`)
 * without spawning a subprocess. The program is built once at module load
 * (commander does not support re-registration), so this just returns the
 * singleton.
 */
export function buildProgram(): Command {
  return program;
}

// `--hook=<type>` goes to the hook bridge before Commander runs, so it works
// without OMC_CLI_SKIP_PARSE, also inside a Claude Code session (where launch
// refuses to run). The symbol tells the bridge not to auto-start main() again.
const hookArg = process.argv[2]?.startsWith('--hook=') ? process.argv[2] : undefined;
if (hookArg) {
  (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('omc.hookViaCli')] = true;
  import('../hooks/bridge.js').then((m) => m.main()).catch((e) => {
    console.error('[hook-bridge] Fatal error:', e);
    process.exit(1);
  });
} else if (!process.env.OMC_CLI_SKIP_PARSE) {
  // Parse arguments — skipped only when an importing test explicitly opts out
  // via OMC_CLI_SKIP_PARSE. We do NOT key off process.env.VITEST because the
  // CLI is also spawned as a child process from tests (e.g. cli-boot.test.ts),
  // and child processes inherit VITEST from the parent vitest worker, which
  // would cause the CLI to silently exit with no output.
  // `omc acp` actions are async and reject with AcpError: a one-line report instead of a stack. Any other rejection stays fatal.
  process.on('unhandledRejection', (error) => {
    if (!reportAcpError(error)) throw error;
  });
  try {
    program.parse();
  } catch (error) {
    // Commands with an exitOverride (e.g. lookout remaps usage errors to 2)
    // surface parse failures as CommanderError. Commander has already
    // printed the message; honor the remapped exit code without a stack.
    // Other commands keep commander's default process.exit behavior, and
    // non-Commander errors stay fatal.
    if (error instanceof CommanderError) {
      process.exitCode = error.exitCode;
    } else {
      throw error;
    }
  }
}
