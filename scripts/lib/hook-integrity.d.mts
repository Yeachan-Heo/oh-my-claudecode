/** Types of hook-integrity.mjs (the TypeScript sources import the baseline functions). */

export type HookIntegrityState = 'Verified' | 'Tampered' | 'NoBaseline' | 'NotInstalled' | 'OrphanedHash';

/** One hook script of hooks/hooks.json (or the modules key, or scripts/run.cjs): its path relative to the plugin root and its event. */
export interface HookFile {
  rel: string;
  event: string | null;
}

export interface HookBaseline {
  version: string;
  files: Record<string, string>;
}

export interface HookIntegrityEntry {
  rel: string;
  state: HookIntegrityState;
}

export const HOOK_INTEGRITY_STATES: Readonly<Record<'verified' | 'tampered' | 'noBaseline' | 'notInstalled' | 'orphanedHash', HookIntegrityState>>;
export function hookIntegrityMode(env?: NodeJS.ProcessEnv): 'warn' | 'enforce' | null;
export function integrityStateDir(): string;
export function listHookFiles(pluginRoot: string): HookFile[];
export function readBaseline(stateRoot: string, pluginRoot: string): HookBaseline | null;
export function storeBaseline(pluginRoot: string, stateRoot: string, rels?: string[], version?: string): string;
export function ensureBaseline(pluginRoot: string, stateRoot: string): { stored: boolean };
export function checkFile(pluginRoot: string, rel: string, stateRoot: string): HookIntegrityState;
export function verifyHookIntegrity(pluginRoot: string, stateRoot: string): HookIntegrityEntry[];
export function pluginRelativePath(pluginRoot: string, absolutePath: string): string | null;
export function gateHookTarget(pluginRoot: string, targetPath: string): Promise<{ rel: string | null; event: string | null; state: HookIntegrityState | null; tampered: string | null }>;
