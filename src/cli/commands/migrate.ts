import { resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import { applyMigrationPlan, rollbackMigration, type ApplyResult, type RollbackResult } from '../../features/config-migration/apply.js';
import {
  buildMigrationPlan,
  publicMigrationPlan,
  type MigrationPlan,
  type MigrationScope,
  type MigrationSource,
} from '../../features/config-migration/plan.js';

export interface MigrateCommandOptions {
  from?: string;
  scope?: string;
  json?: boolean;
  apply?: boolean;
  overwrite?: boolean;
  rollback?: string;
}

interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

function isSource(value: string): value is MigrationSource {
  return value === 'codex' || value === 'cursor';
}

function isScope(value: string): value is MigrationScope {
  return value === 'project' || value === 'user';
}

function labelOf(name: string | undefined, kind: string): string {
  return name ? `${kind} ${name}` : kind;
}

export function formatMigrationPlan(plan: MigrationPlan): string {
  const lines = [`Migration preview from ${plan.from} to ${plan.scope} scope. Nothing was written.`];
  if (plan.items.length === 0) {
    lines.push('No importable items found.');
  }
  for (const item of plan.items) {
    const reason = item.reason ? `  (${item.reason})` : '';
    lines.push(`  ${item.action.padEnd(15)} ${item.kind.padEnd(11)} ${item.name ?? '-'}  <- ${item.source}${reason}`);
  }
  for (const note of plan.sideEffects) {
    lines.push(`  side effect: ${note}`);
  }
  return lines.join('\n');
}

function formatApplyResult(result: ApplyResult): string {
  const lines = [
    `Applied migration ${result.id}. Roll back with: omc migrate --rollback ${result.id}`,
    `  written: ${result.written.map(item => labelOf(item.name, item.kind)).join(', ') || 'none'}`,
  ];
  for (const item of result.skipped) {
    lines.push(`  skipped: ${labelOf(item.name, item.kind)} (${item.action}${item.reason ? `: ${item.reason}` : ''})`);
  }
  for (const name of result.codexKept) {
    lines.push(`  not synced to Codex: ${name} keeps its manual [mcp_servers.${name}] table; the import does not change it`);
  }
  for (const note of result.sideEffects) {
    lines.push(`  side effect: ${note}`);
  }
  return lines.join('\n');
}

function formatRollbackResult(result: RollbackResult): string {
  const lines = [`Rolled back migration ${result.id}.`];
  if (result.removed.length > 0) lines.push(`  removed: ${result.removed.join(', ')}`);
  if (result.reverted.length > 0) lines.push(`  reverted: ${result.reverted.join(', ')}`);
  for (const path of result.restoredFiles) lines.push(`  restored: ${path}`);
  for (const path of result.removedFiles) lines.push(`  removed file: ${path}`);
  for (const refusal of result.refused) {
    lines.push(`  refused: ${refusal.name ?? refusal.target} (${refusal.reason}); left in place`);
  }
  if (result.userBeforeFile && result.applyUnfinished) {
    lines.push('  user scope: apply did not finish, so the manifest holds no record of what it left; nothing was written to the four MCP targets');
    lines.push(`  the copy from before apply is ${result.userBeforeFile}: registry, registry state and config.toml are base64 there, claudeServers is the mcpServers object`);
    lines.push(`  restore the targets that changed from that copy, then run omc migrate --rollback ${result.id} again`);
  } else if (result.userBeforeFile) {
    lines.push('  user scope: nothing was written to the four MCP targets (~/.claude.json, config.toml, the registry, the managed-server state)');
    lines.push(`  files from this apply are rolled back separately; the copy from before apply is ${result.userBeforeFile}`);
    const reasons = new Set(result.refused.map(refusal => refusal.reason));
    // Each reason names what the user does: a changed target is undone by the user, a second hard link is removed, a read-only file made writable.
    if (reasons.has('changed-since-apply')) lines.push(`  after you undo the change named above, run omc migrate --rollback ${result.id} again`);
    if (reasons.has('hard-links')) lines.push(`  remove the second hard link to the file named above, then run omc migrate --rollback ${result.id} again`);
    if (reasons.has('not-writable')) lines.push(`  make the file named above writable, then run omc migrate --rollback ${result.id} again`);
  }
  return lines.join('\n');
}

function runRollback(id: string, options: MigrateCommandOptions, logger: LoggerLike): number {
  let result: RollbackResult;
  try {
    result = rollbackMigration(id, resolveToWorktreeRoot());
  } catch (error) {
    logger.error((error as Error).message);
    return 1;
  }
  logger.log(options.json ? JSON.stringify(result, null, 2) : formatRollbackResult(result));
  return result.refused.length > 0 ? 1 : 0;
}

/**
 * `omc migrate`. Without --apply it previews. With --apply it writes the plan
 * and prints the rollback id. --rollback <id> undoes an earlier apply.
 * Returns the process exit code.
 */
export function migrateCommand(options: MigrateCommandOptions, logger: LoggerLike = console): number {
  if (options.rollback !== undefined) {
    return runRollback(options.rollback, options, logger);
  }

  const from = options.from ?? '';
  if (!isSource(from)) {
    logger.error(`Unknown or missing source "${from}". Expected --from codex or --from cursor.`);
    return 2;
  }
  const scope = options.scope ?? 'project';
  if (!isScope(scope)) {
    logger.error(`Unknown scope "${scope}". Expected project or user.`);
    return 2;
  }
  if (options.overwrite && !options.apply) {
    logger.error('--overwrite only applies together with --apply.');
    return 2;
  }

  const plan = buildMigrationPlan({ from, scope, projectRoot: resolveToWorktreeRoot() });
  if (!options.apply) {
    logger.log(options.json ? JSON.stringify(publicMigrationPlan(plan), null, 2) : formatMigrationPlan(plan));
    return 0;
  }

  let result: ApplyResult;
  try {
    result = applyMigrationPlan(plan, { overwrite: options.overwrite === true });
  } catch (error) {
    logger.error((error as Error).message);
    return 1;
  }
  logger.log(options.json ? JSON.stringify(result, null, 2) : formatApplyResult(result));
  return 0;
}
