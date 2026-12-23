import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hookImportClosure } from '../../scripts/lib/hook-integrity.mjs';

export const PACKAGE_ROOT = process.cwd();
export const HOOKS_JSON_PATH = join(PACKAGE_ROOT, 'hooks', 'hooks.json');
export const PLUGIN_JSON_PATH = join(
  PACKAGE_ROOT,
  '.claude-plugin',
  'plugin.json',
);
export const MCP_JSON_PATH = join(PACKAGE_ROOT, '.mcp.json');

const PLUGIN_SCRIPT_RE = /(?:\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT)\/(scripts\/[A-Za-z0-9_./-]+)/g;

type HookCommandConfig = {
  command?: string;
  args?: string[];
};

type HooksJson = {
  hooks?: Record<
    string,
    Array<{
      hooks?: HookCommandConfig[];
    }>
  >;
};

export type McpServerConfig = {
  command?: unknown;
  args?: unknown;
};

export type McpJson = {
  mcpServers?: Record<string, McpServerConfig>;
};

export type PluginJson = {
  hooks?: unknown;
  mcpServers?: unknown;
};

export function readMcpServersFromPath(
  filePath: string,
): Record<string, McpServerConfig> {
  const mcpJson = JSON.parse(readFileSync(filePath, 'utf-8')) as McpJson;
  return mcpJson.mcpServers ?? {};
}

export function readPluginMcpServers(): Record<string, McpServerConfig> {
  return readMcpServersFromPath(MCP_JSON_PATH);
}

export function referencesStandardHooksManifest(value: unknown): boolean {
  if (typeof value === 'string') {
    const normalized = value.replace(/\\/g, '/');
    return (
      normalized === './hooks/hooks.json' || normalized === 'hooks/hooks.json'
    );
  }

  if (Array.isArray(value)) {
    return value.some(referencesStandardHooksManifest);
  }

  if (value && typeof value === 'object') {
    return Object.values(value).some(referencesStandardHooksManifest);
  }

  return false;
}

export function referencesRootMcpConfig(value: unknown): boolean {
  if (typeof value === 'string') {
    const normalized = value.replace(/\\/g, '/');
    return normalized === './.mcp.json' || normalized === '.mcp.json';
  }

  if (Array.isArray(value)) {
    return value.some(referencesRootMcpConfig);
  }

  if (value && typeof value === 'object') {
    return Object.values(value).some(referencesRootMcpConfig);
  }

  return false;
}

function listHookScriptEntries(): string[] {
  const hooksJson = JSON.parse(
    readFileSync(HOOKS_JSON_PATH, 'utf-8'),
  ) as HooksJson;
  const entries = new Set<string>(['scripts/run.cjs']);

  for (const eventHooks of Object.values(hooksJson.hooks ?? {})) {
    for (const matcherEntry of eventHooks) {
      for (const hook of matcherEntry.hooks ?? []) {
        const texts = [hook.command, ...(hook.args ?? [])];
        for (const text of texts) {
          if (typeof text !== 'string') continue;
          for (const match of text.matchAll(PLUGIN_SCRIPT_RE)) {
            entries.add(match[1]);
          }
        }
      }
    }
  }

  return [...entries].sort();
}

function listTemplateHookLibFiles(): string[] {
  const templatesLibDir = join(PACKAGE_ROOT, 'templates', 'hooks', 'lib');
  return readdirSync(templatesLibDir)
    .filter((filename) => statSync(join(templatesLibDir, filename)).isFile())
    .map((filename) => `templates/hooks/lib/${filename}`)
    .sort();
}

export function listSourceControlledPackageFiles(): string[] {
  const requiredFiles = new Set<string>([
    '.claude-plugin/plugin.json',
    '.mcp.json',
    'hooks/hooks.json',
  ]);

  // The same import closure the runtime hashes (scripts/lib/hook-integrity.mjs), so the package ships every module a hook loads.
  const closure = hookImportClosure(PACKAGE_ROOT, listHookScriptEntries());
  for (const { rel, from } of closure.missing) {
    if (from === null) {
      throw new Error(`Required hook file is missing in repo: ${rel}`);
    }
    throw new Error(
      `Required local hook dependency is missing: ${rel} imported from ${from}`,
    );
  }
  for (const file of closure.files) {
    requiredFiles.add(file);
  }

  for (const file of listTemplateHookLibFiles()) {
    requiredFiles.add(file);
  }

  return [...requiredFiles].sort();
}
