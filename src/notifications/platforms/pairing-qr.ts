/**
 * The pairing QR code of an unofficial client, as a file under its auth directory. The listener is a detached process
 * without a terminal, so the code cannot be printed; the log names the file instead. Whoever scans the code pairs the
 * account, so only the owner can read the file, it is never logged, and it is removed once the account is paired.
 */

import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function writePairingQr(file: string, content: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600 });
  // The mode of writeFileSync applies only to a file it creates.
  if (process.platform !== "win32") chmodSync(file, 0o600);
}

export function removePairingQr(file: string): void {
  rmSync(file, { force: true });
}
