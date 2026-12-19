export const HERDR_BRIDGE_SOURCE: string;
export const HERDR_BRIDGE_AGENT: string;

/** True only inside a Herdr pane with OMC_HERDR_BRIDGE=1 and a well-formed pane id. */
export function herdrBridgeEnabled(env?: Record<string, string | undefined>): boolean;

/** The absolute, existing Herdr binary named by HERDR_BIN_PATH, or null. */
export function resolveTrustedHerdrBin(binPath: string | null | undefined): string | null;

export function herdrSeqPath(stateRoot: string, source?: string): string;

export interface HerdrAuthorityRecord {
  pane_id: string;
  source: string;
  owner_pid: number;
  session_id?: string;
  acquired_at: string;
  updated_at: string;
}

export function readAuthority(stateRoot: string): HerdrAuthorityRecord | null;
