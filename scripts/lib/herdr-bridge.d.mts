export const HERDR_BRIDGE_SOURCE: string;
export const HERDR_BRIDGE_AGENT: string;

/** True inside a Herdr pane: HERDR_ENV=1 and a well-formed pane id. The switch is not looked at. */
export function herdrInPane(env?: Record<string, string | undefined>): boolean;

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

/** The authority file of one pane under a state root. */
export function herdrAuthorityPath(stateRoot: string, paneId: string): string;

/** The authority records of a state root, one per pane. */
export function readAuthorities(stateRoot: string): HerdrAuthorityRecord[];
