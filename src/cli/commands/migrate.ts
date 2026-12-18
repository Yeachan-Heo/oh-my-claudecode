import { resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import {
  buildMigrationPlan,
  publicMigrationPlan,
  type MigrationPlan,
  type MigrationScope,
  type MigrationSource,
} from '../../features/config-migration/plan.js';

export interface MigrateCommandOptions {
  from: string;
  scope?: string;
  json?: boolean;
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

export function formatMigrationPlan(plan: MigrationPlan): string {
  const lines = [`Migration preview from ${plan.from} to ${plan.scope} scope. Nothing was written.`];
  if (plan.items.length === 0) {
    lines.push('No importable items found.');
  }
  for (const item of plan.items) {
    const label = item.name ?? '-';
    const reason = item.reason ? `  (${item.reason})` : '';
    lines.push(`  ${item.action.padEnd(15)} ${item.kind.padEnd(11)} ${label}  <- ${item.source}${reason}`);
  }
  for (const note of plan.sideEffects) {
    lines.push(`  side effect: ${note}`);
  }
  return lines.join('\n');
}

/**
 * `omc migrate --from codex|cursor`: preview only. Writes come with --apply
 * (added with the apply step). Returns the process exit code.
 */
export function migrateCommand(options: MigrateCommandOptions, logger: LoggerLike = console): number {
  const from = options.from;
  if (!isSource(from)) {
    logger.error(`Unknown source "${from}". Expected codex or cursor.`);
    return 2;
  }
  const scope = options.scope ?? 'project';
  if (!isScope(scope)) {
    logger.error(`Unknown scope "${scope}". Expected project or user.`);
    return 2;
  }

  const plan = buildMigrationPlan({ from, scope, projectRoot: resolveToWorktreeRoot(process.cwd()) });
  if (options.json) {
    logger.log(JSON.stringify(publicMigrationPlan(plan), null, 2));
  } else {
    logger.log(formatMigrationPlan(plan));
  }
  return 0;
}
