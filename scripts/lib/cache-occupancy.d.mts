export interface OccupancyRecord {
  version: 1;
  pid: number;
  processStartIdentity: string;
  pluginRoot: string;
  host: string;
  updatedAt: string;
}

export interface OccupancyOptions {
  /** Pids whose start identity is probed even before their own record exists. */
  includePids?: number[];
  /** Identities already resolved in this process; a Map, or pairs of pid and identity. */
  identities?: Map<number, string> | [number, string][];
  /** Shared budget for the identity probes, in milliseconds. */
  probeTimeoutMs?: number;
}

export interface OccupancyResult {
  roots: Set<string>;
  unavailable: boolean;
  identities: Map<number, string>;
}

export function pathIdentity(path: string): string;
/** Start identity of a live process, or null when unknown. */
export function identity(pid: number, probeTimeoutMs?: number): string | null;
export function isForeignOwner(record: Partial<OccupancyRecord> | null | undefined): boolean;
export function publishCacheOccupancy(
  pluginRoot: string | null | undefined,
  configDir: string,
  pid?: number,
  precomputedIdentity?: string | null,
  probeTimeoutMs?: number,
): boolean;
export function readOccupiedPluginRoots(configDir: string, options?: OccupancyOptions): OccupancyResult;
/** Renews the record of the session that runs this hook; true when such a record exists. */
export function renewCacheOccupancy(pluginRoot: string, configDir: string, pid?: number): boolean;
