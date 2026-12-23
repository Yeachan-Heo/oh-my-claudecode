/**
 * `omc tdd-guard init`: writes the rules and the instructions of the TDD guard under the rules root of the project (<root>/tdd-guard, the
 * same root the hooks read: the state root inside git or a workspace, else the .omc of the directory) with their defaults. A file that
 * exists is kept as it is, so the command can run again without changing anything.
 */
import { resolve } from 'path';
import { writeTddGuardDefaults } from '../../../scripts/lib/tdd-guard.mjs';

export interface TddGuardInitOptions {
  /** Project directory; the current directory by default. */
  cwd?: string;
}

/** Runs `omc tdd-guard init`: one line per file, created or kept. Returns the exit code. */
export async function tddGuardInitCommand(options: TddGuardInitOptions = {}): Promise<number> {
  const projectDir = resolve(options.cwd ?? process.cwd());
  const files = await writeTddGuardDefaults(projectDir);
  for (const file of files) {
    console.log(`${file.created ? 'created' : 'kept   '} ${file.path}`);
  }
  return 0;
}
