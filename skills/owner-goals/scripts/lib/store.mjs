// Files of the owner-goals store under .omc/owner-goals/ of the current directory.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const storeDir = () => resolve(process.cwd(), '.omc', 'owner-goals');

// Writes through a temporary file, so a reader never sees half of a file.
export function writeAtomic(file, text) {
  mkdirSync(resolve(file, '..'), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, file);
}

export function readJsonIfExists(file, fallback) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : fallback;
}
