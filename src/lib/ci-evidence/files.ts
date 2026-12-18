/** Writes a CI evidence file that only the owner can read: mode 0600. */

import { chmodSync, writeFileSync } from 'node:fs';

export function writeOwnerOnlyFile(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}
