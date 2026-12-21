import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import {
  extractClaudeMcpRegistry,
  getCodexConfigPath,
  getUnifiedMcpRegistryPath,
  parseCodexMcpRegistryEntries,
  readUnifiedMcpRegistryStrict,
  stripManagedCodexBlock,
  type UnifiedMcpRegistry,
} from '../../installer/mcp-registry.js';
import { canonicalJson } from './hash.js';
import { isRecord, readJsonObjectStrict } from './files.js';
import type { MigrationItem, MigrationPlanOptions, MigrationScope, MigrationSource } from './types.js';

interface SourceServers {
  path: string;
  exists: boolean;
  entries: UnifiedMcpRegistry;
  unreadableEnv: Set<string>;
  droppedFields: Map<string, string[]>;
}

/** Keys of a Cursor server entry that the unified registry carries. */
const CARRIED_CURSOR_SERVER_KEYS = new Set(['command', 'args', 'env', 'headers', 'url', 'type', 'timeout']);

/**
 * Per Cursor server, the keys the registry does not carry, and the value kinds it would silently lose: a non-string env or
 * header value (its whole table is dropped by the normalizer), and a `${env:...}` reference, which Claude does not expand.
 */
function cursorDroppedFields(doc: Record<string, unknown>): Map<string, string[]> {
  const dropped = new Map<string, string[]>();
  const servers = isRecord(doc.mcpServers) ? doc.mcpServers : {};
  for (const [name, raw] of Object.entries(servers)) {
    if (!isRecord(raw)) continue;
    const fields = Object.keys(raw).filter(key => !CARRIED_CURSOR_SERVER_KEYS.has(key));
    for (const key of ['env', 'headers'] as const) {
      const table = raw[key];
      if (table === undefined) continue;
      if (!isRecord(table)) {
        fields.push(`${key} (not a table)`);
        continue;
      }
      for (const [field, value] of Object.entries(table)) {
        if (typeof value !== 'string') fields.push(`${key}.${field} (not a string)`);
      }
    }
    if (/\$\{env:/.test(JSON.stringify(raw))) fields.push('environment-variable reference');
    if (fields.length > 0) dropped.set(name, fields);
  }
  return dropped;
}

function readSourceServers(from: MigrationSource, projectRoot: string): SourceServers {
  if (from === 'codex') {
    const path = getCodexConfigPath();
    if (!existsSync(path)) {
      return { path, exists: false, entries: {}, unreadableEnv: new Set(), droppedFields: new Map() };
    }
    // The managed block is OMC's own copy of the registry; importing it would loop back.
    const parsed = parseCodexMcpRegistryEntries(stripManagedCodexBlock(readFileSync(path, 'utf-8')));
    return { path, exists: true, entries: parsed.entries, unreadableEnv: parsed.unreadableEnv, droppedFields: parsed.droppedFields };
  }

  const path = join(projectRoot, '.cursor', 'mcp.json');
  if (!existsSync(path)) {
    return { path, exists: false, entries: {}, unreadableEnv: new Set(), droppedFields: new Map() };
  }
  const doc = readJsonObjectStrict(path);
  return {
    path,
    exists: true,
    entries: extractClaudeMcpRegistry(doc),
    unreadableEnv: new Set(),
    droppedFields: cursorDroppedFields(doc),
  };
}

/** Servers the target scope holds now: the user registry, or the project's .mcp.json. */
export function readTargetServers(scope: MigrationScope, projectRoot: string): { path: string; entries: UnifiedMcpRegistry } {
  if (scope === 'user') {
    return { path: getUnifiedMcpRegistryPath(), entries: readUnifiedMcpRegistryStrict() };
  }

  const path = join(projectRoot, '.mcp.json');
  return {
    path,
    entries: existsSync(path) ? extractClaudeMcpRegistry(readJsonObjectStrict(path)) : {},
  };
}

/**
 * MCP server items. Each source server gets one action against the target
 * scope: `add`, `skip-identical`, or `conflict`. Nothing is written here.
 */
export function planMcpItems(options: MigrationPlanOptions): MigrationItem[] {
  const { from, scope, projectRoot } = options;
  const source = readSourceServers(from, projectRoot);
  if (!source.exists) {
    return [{
      kind: 'mcp',
      action: 'source-missing',
      origin: from,
      scope,
      source: source.path,
      reason: 'file not found',
    }];
  }

  const target = readTargetServers(scope, projectRoot);
  return Object.entries(source.entries).map(([name, entry]): MigrationItem => {
    const base = { kind: 'mcp' as const, origin: from, scope, name, source: source.path, target: target.path };
    if (source.unreadableEnv.has(name)) {
      // No entry is attached, so apply never writes this server, even with --overwrite.
      return {
        ...base,
        action: 'conflict',
        reason: 'env table could not be read; the server is not imported',
      };
    }
    const dropped = source.droppedFields.get(name);
    if (dropped) {
      // The registry format cannot carry these keys (auth, enabled, cwd, tool filters). Importing the rest would
      // silently change the server, so it is not imported.
      return {
        ...base,
        action: 'conflict',
        reason: `keys the import does not carry: ${dropped.join(', ')}; the server is not imported`,
      };
    }

    const existing = Object.hasOwn(target.entries, name) ? target.entries[name] : undefined;
    if (!existing) {
      return { ...base, action: 'add', entry };
    }
    if (canonicalJson(existing) === canonicalJson(entry)) {
      return { ...base, action: 'skip-identical', entry };
    }
    return {
      ...base,
      action: 'conflict',
      entry,
      reason: 'existing entry differs from the imported one',
    };
  });
}
