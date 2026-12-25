/**
 * Static guard: registering the same `program.addCommand(<factory>())` or `program.addCommand(<variable>)` twice makes
 * commander throw at module load ("cannot add command ... as already have command"),
 * so every `omc` run crashes. cli-boot.test.ts only covers `.command(` registrations.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_SOURCE = join(__dirname, '../index.ts');

describe('CLI program.addCommand registration — no duplicates', () => {
  it('registers each program.addCommand(<factory>()) or program.addCommand(<variable>) at most once in src/cli/index.ts', () => {
    const source = readFileSync(CLI_SOURCE, 'utf-8');
    const addCommandPattern = /\bprogram\.addCommand\(\s*([A-Za-z_$][\w$]*)(?:\(\))?\s*\)/g;
    const registered: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = addCommandPattern.exec(source)) !== null) {
      registered.push(match[1]);
    }

    // Guard against the pattern silently matching nothing.
    expect(registered.length).toBeGreaterThan(0);

    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const name of registered) {
      if (seen.has(name)) {
        duplicates.push(name);
      }
      seen.add(name);
    }

    expect(duplicates, `Duplicate program.addCommand registrations found: ${duplicates.join(', ')}`).toEqual([]);
  });
});
