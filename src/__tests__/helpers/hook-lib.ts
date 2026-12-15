import { cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SCRIPTS_LIB_DIR = fileURLToPath(new URL('../../../scripts/lib', import.meta.url));

/**
 * Copies the shared hook helpers from scripts/lib into `libDir`, the layout the
 * installer creates under a standalone hooks/ directory.
 */
export function copyHookLibDir(libDir: string): void {
  cpSync(SCRIPTS_LIB_DIR, libDir, { recursive: true });
}
