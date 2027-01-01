/**
 * `omc instructions`: rules from this machine's project memory, proposed for AGENTS.md or CLAUDE.md
 * as a reviewed pull request. Off unless OMC_INSTRUCTIONS=1.
 *
 * Exit codes: 0 done (nothing to change included), 2 wrong request or configuration, 3 the instruction
 * file cannot be edited safely, 1 anything else.
 *
 * The flow, the exit codes and the closed-PR decline follow ClickHouse/loom integrations/instructions-ci/README.md
 * (Apache-2.0). No code was copied from it.
 */

import { Command } from 'commander';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { getRuntimePackageRoot } from '../../utils/package-dir.js';
import { getMemoryPath, loadProjectMemory } from '../../hooks/project-memory/storage.js';
import { resolveSessionMemoryRoot } from '../../hooks/project-memory/root.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { getGitTopLevel } from '../../lib/worktree-paths.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { checkInstructionBytes, chooseInstructionTarget, InstructionsError, refuseClearingBlock } from '../../lib/instructions/file.js';
import { planInstructionFile } from '../../lib/instructions/plan.js';
import { proposeInstructions } from '../../lib/instructions/propose.js';
import { syncInstructionDecisions } from '../../lib/instructions/sync.js';
import { collectRules, maskRuleSecrets, memoryHoldsRuleSource, type InstructionRule } from '../../lib/instructions/rules.js';

export interface InstructionsOptions {
  /** Directory inside the repository to work in. */
  cwd: string;
  /** AGENTS.md or CLAUDE.md. Default: AGENTS.md, or CLAUDE.md when only that one exists. */
  target?: string;
}

interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

function instructionsEnabled(logger: LoggerLike): boolean {
  if (process.env.OMC_INSTRUCTIONS === '1') return true;
  logger.error('omc instructions is off: set OMC_INSTRUCTIONS=1 to use it.');
  return false;
}

function reportError(error: unknown, logger: LoggerLike): number {
  if (error instanceof InstructionsError) {
    logger.error(error.message);
    return error.exitCode;
  }
  logger.error(`omc instructions: ${error instanceof Error ? error.message : String(error)}`);
  return 1;
}

function repositoryRoot(cwd: string): string {
  const root = getGitTopLevel(cwd);
  if (!root) throw new InstructionsError(2, 'not inside a git repository');
  return root;
}

/**
 * The project memory root the rules are read from: under OMC_MEMORY=1 the root the hooks and tools use for `cwd`, where a refused
 * location throws its reason; otherwise the repository root.
 */
function projectMemoryRootFor(cwd: string, root: string): string {
  if (!memorySwitch('memory', process.env)) return root;
  const session = resolveSessionMemoryRoot(cwd);
  if (!session.ok) throw new InstructionsError(1, `Memory location refused: ${session.reason}`);
  return session.root;
}

function readTarget(root: string, target: string): string {
  const path = join(root, target);
  if (!existsSync(path)) return '';
  return checkInstructionBytes(readFileSync(path));
}

/** The project memory of `root`. Without it the rules are empty, and an empty block would delete the rules in the file. */
async function requireMemory(root: string): Promise<ProjectMemory> {
  const memory = await loadProjectMemory(root);
  if (!memory) {
    throw new InstructionsError(2, `project memory is missing or unreadable (${getMemoryPath(root)}); refusing to rewrite the rules block without it`);
  }
  return memory;
}

/** The rules for `target` that no reviewer declined. Syncs the decisions from the PR first. */
function activeRules(root: string, target: string, memory: ProjectMemory): InstructionRule[] {
  const { declined } = syncInstructionDecisions(root, target);
  return collectRules(memory, Date.now()).filter((rule) => !declined.includes(rule.id));
}

/**
 * Print the change the rules would make to the instruction file. Writes no instruction file; it refreshes the
 * repository's decisions file in the omc state from the branch and the closed PRs when a decline changed.
 */
export async function instructionsPlanCommand(options: InstructionsOptions, logger: LoggerLike = console): Promise<number> {
  if (!instructionsEnabled(logger)) return 2;
  try {
    const root = repositoryRoot(options.cwd);
    const target = chooseInstructionTarget(root, options.target);
    const memory = await requireMemory(projectMemoryRootFor(options.cwd, root));
    const current = readTarget(root, target);
    refuseClearingBlock(current, memoryHoldsRuleSource(memory));
    const plan = planInstructionFile(current, activeRules(root, target, memory));
    checkInstructionBytes(Buffer.from(plan.after));
    if (plan.after === current) {
      logger.log(`No change to ${target}.`);
      return 0;
    }
    logger.log(`--- ${target}`);
    logger.log(`+++ ${target} (planned)`);
    for (const line of plan.removed) logger.log(`-${maskRuleSecrets(line)}`);
    for (const line of plan.added) logger.log(`+${line}`);
    return 0;
  } catch (error) {
    return reportError(error, logger);
  }
}

/**
 * Push the rules to the instruction branch and open or refresh its PR (see proposeInstructions).
 */
export async function instructionsProposeCommand(options: InstructionsOptions, logger: LoggerLike = console): Promise<number> {
  if (!instructionsEnabled(logger)) return 2;
  try {
    const root = repositoryRoot(options.cwd);
    const target = chooseInstructionTarget(root, options.target);
    const memory = await requireMemory(projectMemoryRootFor(options.cwd, root));
    const rules = activeRules(root, target, memory);
    logger.log(proposeInstructions(root, target, rules, memoryHoldsRuleSource(memory)).message);
    return 0;
  } catch (error) {
    return reportError(error, logger);
  }
}

const WORKFLOW_FILE = 'omc-instructions-closed.yml';

/**
 * Write the closed-PR workflow into .github/workflows. Refuses to replace a file with other content.
 */
export function instructionsInstallWorkflowCommand(options: { cwd: string }, logger: LoggerLike = console): number {
  if (!instructionsEnabled(logger)) return 2;
  try {
    const root = repositoryRoot(options.cwd);
    const template = readFileSync(join(getRuntimePackageRoot(), 'templates', 'github', WORKFLOW_FILE), 'utf8');
    const target = join(root, '.github', 'workflows', WORKFLOW_FILE);
    if (existsSync(target)) {
      if (readFileSync(target, 'utf8').replace(/\r\n/g, '\n') === template.replace(/\r\n/g, '\n')) {
        logger.log(`.github/workflows/${WORKFLOW_FILE} is up to date.`);
        return 0;
      }
      throw new InstructionsError(2, `.github/workflows/${WORKFLOW_FILE} already exists with other content; remove it to install this one.`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, template);
    logger.log(`Wrote .github/workflows/${WORKFLOW_FILE}.`);
    return 0;
  } catch (error) {
    return reportError(error, logger);
  }
}

export function instructionsCommand(): Command {
  const command = new Command('instructions')
    .description('Propose rules from project memory for AGENTS.md or CLAUDE.md as a reviewed PR (needs OMC_INSTRUCTIONS=1)');

  command
    .command('plan')
    .description('Print the change the rules would make to the instruction file; writes no instruction file')
    .option('--target <file>', 'AGENTS.md or CLAUDE.md')
    .action(async (options: { target?: string }) => {
      const code = await instructionsPlanCommand({ cwd: process.cwd(), target: options.target });
      if (code !== 0) process.exit(code);
    });

  command
    .command('install-workflow')
    .description('Write .github/workflows/omc-instructions-closed.yml, which records declines when a rules PR is closed')
    .action(() => {
      const code = instructionsInstallWorkflowCommand({ cwd: process.cwd() });
      if (code !== 0) process.exit(code);
    });

  command
    .command('propose')
    .description('Push the rules to the omc/instructions branch and open or refresh its PR')
    .option('--target <file>', 'AGENTS.md or CLAUDE.md')
    .action(async (options: { target?: string }) => {
      const code = await instructionsProposeCommand({ cwd: process.cwd(), target: options.target });
      if (code !== 0) process.exit(code);
    });

  return command;
}
