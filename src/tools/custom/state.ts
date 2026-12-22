/**
 * The custom tools the server currently offers. The server configures the source once at start-up, and loads again
 * on every reload. Tools are read from here by the registry (opt-in-tools.ts).
 */

import type { ToolDef } from '../../mcp/tool-registry.js';
import { loadCustomTools, type CustomToolsEnv } from './loader.js';

export interface CustomToolsConfig {
  env: CustomToolsEnv;
  cwd: string;
  reserved: ReadonlySet<string>;
  log: (line: string) => void;
  /** Called after a reload that the host should hear about (the tool list changed). */
  onChange?: () => void;
}

let config: CustomToolsConfig | null = null;
let loaded: ToolDef[] = [];
// Counts every reload, across configurations, so a module URL (`?v=`) is never imported twice with other content.
let version = 0;
// The version of the loaded tools: a load applies its tools only when it is newer than them.
let applied = 0;
// Counts the configurations: a load started under an older one never applies.
let generation = 0;

/** Sets where the custom tools are read from, and clears the loaded tools. null disables them. */
export function configureCustomTools(next: CustomToolsConfig | null): void {
  config = next;
  loaded = [];
  generation += 1;
}

/** The custom tools loaded by the last reload, without the group tag. */
export function getCustomTools(): ToolDef[] {
  return loaded;
}

/**
 * Loads the custom tools again and returns the names of the tools on offer. Throws when no source is configured. A load applies its
 * tools only when no newer load has applied its own and no new configuration has been set since it started, so a slower load that
 * finishes last does not replace the newer tools. A newer load that fails leaves the tools of the last one that applied.
 */
export async function reloadCustomTools(): Promise<string[]> {
  if (!config) throw new Error('custom tools are not configured');
  const started = config;
  const startedGeneration = generation;
  version += 1;
  const mine = version;
  const tools = await loadCustomTools({ ...started, version: mine });
  if (startedGeneration === generation && mine > applied) {
    loaded = tools;
    applied = mine;
  }
  return loaded.map((tool) => tool.name);
}

/** Tells the host that the custom tool list changed, when a host is listening. */
export function notifyCustomToolsChanged(): void {
  config?.onChange?.();
}
