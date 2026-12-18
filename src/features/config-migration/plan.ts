import { existsSync, readFileSync } from 'fs';

import { getCodexConfigPath, type UnifiedMcpRegistryEntry } from '../../installer/mcp-registry.js';
import { planFileItems } from './plan-files.js';
import { planInstructionItems } from './plan-instructions.js';
import { planMcpItems } from './plan-mcp.js';
import type { MigrationItem, MigrationPlan, MigrationPlanOptions } from './types.js';

export type {
  MigrationAction,
  MigrationFileWrite,
  MigrationItem,
  MigrationKind,
  MigrationPlan,
  MigrationPlanOptions,
  MigrationScope,
  MigrationSource,
} from './types.js';

const MASKED_VALUE = '***';

function maskValues(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(values).map(key => [key, MASKED_VALUE]));
}

/** Env and header values never leave the process in a preview; keys stay visible. */
export function maskEntry(entry: UnifiedMcpRegistryEntry): UnifiedMcpRegistryEntry {
  return {
    ...entry,
    ...(entry.env ? { env: maskValues(entry.env) } : {}),
    ...(entry.headers ? { headers: maskValues(entry.headers) } : {}),
  };
}

/**
 * Codex hook sections are listed, never imported: their format is not confirmed
 * on the Codex side, so applying the plan leaves them alone.
 */
function planHookItems(options: MigrationPlanOptions): MigrationItem[] {
  if (options.from !== 'codex') return [];
  const path = getCodexConfigPath();
  if (!existsSync(path)) return [];
  const hasHooks = readFileSync(path, 'utf-8').split(/\r?\n/).some(line => /^\s*\[\[?\s*hooks\s*[.\]]/.test(line));
  if (!hasHooks) return [];
  return [{
    kind: 'hook',
    action: 'unsupported',
    origin: 'codex',
    scope: options.scope,
    source: path,
    reason: 'Codex hooks are not imported; their format is not confirmed',
  }];
}

export function buildMigrationPlan(options: MigrationPlanOptions): MigrationPlan {
  const items = [
    ...planMcpItems(options),
    ...planFileItems(options),
    ...planInstructionItems(options),
    ...planHookItems(options),
  ];

  const sideEffects: string[] = [];
  if (options.scope === 'user') {
    // Applying to the user registry runs the sync, which rewrites the OMC-managed
    // block in config.toml from the registry, so imported Cursor servers land there too.
    const cursorAdds = items
      .filter(item => item.kind === 'mcp' && item.origin === 'cursor' && item.action === 'add')
      .map(item => item.name);
    if (cursorAdds.length > 0) {
      sideEffects.push(`Codex config.toml managed block will also list: ${cursorAdds.join(', ')}`);
    }
  }

  return {
    from: options.from,
    scope: options.scope,
    projectRoot: options.projectRoot,
    items,
    sideEffects,
  };
}

/** The plan as printed or serialized: no file contents, masked MCP values. */
export function publicMigrationPlan(plan: MigrationPlan): Omit<MigrationPlan, 'items'> & {
  items: Array<Omit<MigrationItem, 'writes'>>;
} {
  return {
    from: plan.from,
    scope: plan.scope,
    projectRoot: plan.projectRoot,
    sideEffects: plan.sideEffects,
    items: plan.items.map(({ writes: _writes, ...item }) => (
      item.entry ? { ...item, entry: maskEntry(item.entry) } : item
    )),
  };
}
