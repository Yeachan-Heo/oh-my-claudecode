import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

import {
  extractClaudeMcpRegistry,
  getClaudeMcpConfigPath,
  getCodexConfigPath,
  getUnifiedMcpRegistryPath,
  parseCodexMcpRegistryEntries,
  readUnifiedMcpRegistryStrict,
  stripManagedCodexBlock,
  type UnifiedMcpRegistry,
  type UnifiedMcpRegistryEntry,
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

/** A place that holds servers of the target scope, with the servers it holds. */
export interface TargetHolder {
  path: string;
  entries: UnifiedMcpRegistry;
}

/** Keys of a Cursor server entry that the unified registry carries. */
const CARRIED_CURSOR_SERVER_KEYS = new Set(['command', 'args', 'env', 'headers', 'url', 'type', 'timeout']);

/**
 * A `${NAME}` or `${NAME:-default}` with an upper-case name: the forms Claude Code expands. Cursor's `${env:X}`,
 * `${workspaceFolder}` and `${userHome}` reach Claude unexpanded, so they are not imported.
 */
const CLAUDE_VARIABLE = /^[A-Z_][A-Z0-9_]*(:-.*)?$/;

/**
 * Per Cursor server, the keys the registry does not carry, and the value kinds it would silently lose: a non-string env or
 * header value (its whole table is dropped by the normalizer), and a `${...}` reference Claude does not expand.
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
    const unsupported = new Set<string>();
    for (const match of JSON.stringify(raw).matchAll(/\$\{[^}]*\}/g)) {
      if (!CLAUDE_VARIABLE.test(match[0].slice(2, -1))) unsupported.add(match[0]);
    }
    if (unsupported.size > 0) fields.push(`variable reference ${[...unsupported].join(', ')}`);
    if (fields.length > 0) dropped.set(name, fields);
  }
  return dropped;
}

/**
 * A remote server with a url, no command and no type is an http server. Left without a type, Claude Code reads it as
 * a stdio server, which cannot connect to a url.
 */
function withTransport(entry: UnifiedMcpRegistryEntry): UnifiedMcpRegistryEntry {
  return entry.url && !entry.command && !entry.type ? { ...entry, type: 'http' } : entry;
}

function readSourceServers(from: MigrationSource, projectRoot: string, scope: MigrationScope): SourceServers {
  if (from === 'codex') {
    const path = getCodexConfigPath();
    if (!existsSync(path)) {
      return { path, exists: false, entries: {}, unreadableEnv: new Set(), droppedFields: new Map() };
    }
    // The managed block is OMC's own copy of the registry; importing it would loop back.
    const parsed = parseCodexMcpRegistryEntries(stripManagedCodexBlock(readFileSync(path, 'utf-8')));
    return { path, exists: true, entries: parsed.entries, unreadableEnv: parsed.unreadableEnv, droppedFields: parsed.droppedFields };
  }

  // Cursor keeps user servers in ~/.cursor/mcp.json and project servers in the project's .cursor/mcp.json.
  const path = scope === 'user'
    ? join(homedir(), '.cursor', 'mcp.json')
    : join(projectRoot, '.cursor', 'mcp.json');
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

/**
 * The places the target scope holds servers now. A user server can sit in the unified registry and in the Claude config
 * (~/.claude.json), which Claude Code reads, so both are read. The project scope holds its servers in .mcp.json.
 */
export function readTargetHolders(scope: MigrationScope, projectRoot: string): TargetHolder[] {
  if (scope === 'user') {
    const claudePath = getClaudeMcpConfigPath();
    return [
      { path: getUnifiedMcpRegistryPath(), entries: readUnifiedMcpRegistryStrict() },
      { path: claudePath, entries: existsSync(claudePath) ? extractClaudeMcpRegistry(readJsonObjectStrict(claudePath)) : {} },
    ];
  }

  const path = join(projectRoot, '.mcp.json');
  return [{ path, entries: existsSync(path) ? extractClaudeMcpRegistry(readJsonObjectStrict(path)) : {} }];
}

/**
 * MCP server items. Each source server gets one action against the target
 * scope: `add`, `skip-identical`, or `conflict`. Nothing is written here.
 */
export function planMcpItems(options: MigrationPlanOptions): MigrationItem[] {
  const { from, scope, projectRoot } = options;
  const source = readSourceServers(from, projectRoot, scope);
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

  const holders = readTargetHolders(scope, projectRoot);
  return Object.entries(source.entries).map(([name, sourceEntry]): MigrationItem => {
    const base = { kind: 'mcp' as const, origin: from, scope, name, source: source.path, target: holders[0].path };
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
      // The registry format cannot carry these keys (auth, enabled, cwd, tool filters, variables). Importing the rest would
      // silently change the server, so it is not imported.
      return {
        ...base,
        action: 'conflict',
        reason: `unsupported in the import: ${dropped.join(', ')}; the server is not imported`,
      };
    }

    const entry = withTransport(sourceEntry);
    const held = holders.filter(holder => Object.hasOwn(holder.entries, name));
    if (held.length === 0) {
      return { ...base, action: 'add', entry };
    }
    // A server the target holds in any place with other content is a conflict: apply must not replace the user's own server.
    const differing = held.find(holder => canonicalJson(holder.entries[name]) !== canonicalJson(entry));
    if (differing) {
      return {
        ...base,
        action: 'conflict',
        entry,
        reason: `existing entry in ${differing.path} differs from the imported one`,
      };
    }
    return { ...base, action: 'skip-identical', entry };
  });
}
