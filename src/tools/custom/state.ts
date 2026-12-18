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
let version = 0;

/** Sets where the custom tools are read from, and clears the loaded tools. null disables them. */
export function configureCustomTools(next: CustomToolsConfig | null): void {
  config = next;
  loaded = [];
  version = 0;
}

/** The custom tools loaded by the last reload, without the group tag. */
export function getCustomTools(): ToolDef[] {
  return loaded;
}

/** Loads the custom tools again and returns their names. Throws when no source is configured. */
export async function reloadCustomTools(): Promise<string[]> {
  if (!config) throw new Error('custom tools are not configured');
  version += 1;
  loaded = await loadCustomTools({ ...config, version });
  return loaded.map((tool) => tool.name);
}

/** Tells the host that the custom tool list changed, when a host is listening. */
export function notifyCustomToolsChanged(): void {
  config?.onChange?.();
}
