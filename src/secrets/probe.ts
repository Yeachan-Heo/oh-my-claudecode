import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as store from '../../scripts/lib/secret-store.mjs';

/** The state file of the owner probe: under the OMC state directory, next to secrets/. */
export function probeFile(): string {
  return join(dirname(store.secretsDir()), 'state', 'secret-probe.json');
}

/**
 * Records the capabilities the client declared at initialize (the standalone server calls this under OMC_SECRETS_PROBE=1).
 * The file is mode 0600 and holds no secret.
 */
export function recordClientCapabilities(capabilities: unknown, now: number = Date.now()): void {
  const file = probeFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ at: new Date(now).toISOString(), capabilities }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}
