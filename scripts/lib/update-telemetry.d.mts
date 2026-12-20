export const TELEMETRY_SCHEMA_VERSION: 1;
export const TELEMETRY_INSTALL_ID_FILE: 'telemetry-install-id';

export type UpdateTelemetryEventName =
  | 'update_check_started'
  | 'update_check_completed'
  | 'update_install_started'
  | 'update_install_completed'
  | 'update_install_failed';

export type UpdateTelemetryResult = 'available' | 'up_to_date' | 'installed' | 'failed' | 'blocked_plugin_session';

export type UpdateTelemetryInstallMethod = 'script' | 'npm' | 'source' | 'plugin';

export interface UpdateTelemetryEventInput {
  event: UpdateTelemetryEventName;
  installId: string;
  result?: UpdateTelemetryResult;
  installMethod?: UpdateTelemetryInstallMethod;
  occurredAt?: string;
}

export interface UpdateTelemetryEvent {
  schemaVersion: 1;
  event: UpdateTelemetryEventName;
  installId: string;
  occurredAt: string;
  result?: UpdateTelemetryResult;
  installMethod?: UpdateTelemetryInstallMethod;
}

/** Allowlisted event, or null when the input is forbidden or outside the OMC value sets. */
export function buildEvent(input: unknown): UpdateTelemetryEvent | null;

/** Random UUID v4 under the global OMC state root, or null when that root is unusable. */
export function getInstallId(): string | null;

/** False unless telemetry.enabled is true in the config file; OMC_DISABLE_TELEMETRY=1 always wins. */
export function isTelemetryEnabled(): boolean;

/** Queue an event for POST to telemetry.endpoint or OMC_TELEMETRY_URL. Only https, or http to loopback. Errors are swallowed. */
export function sendEvent(event: UpdateTelemetryEvent | null): void;

/** Wait for queued and in-flight sends, for at most maxMs in total (default 1500). */
export function flushUpdateTelemetry(maxMs?: number): Promise<void>;

/** Build and send one event with the install ID, only when telemetry is enabled. */
export function emitUpdateTelemetry(input: Omit<UpdateTelemetryEventInput, 'installId'>): void;
