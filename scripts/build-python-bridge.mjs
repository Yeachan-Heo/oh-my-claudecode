#!/usr/bin/env node
/**
 * Generate bridge/gyoshu_bridge.py from its hand-written source.
 *
 * `bridge/` is a generated artifact directory (see .gitignore), so the Python
 * bridge source lives under src/ and is copied here during the build. Release
 * and main commits carry the generated copy; dev PRs only change the source.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = join(repoRoot, 'src', 'tools', 'python-repl', 'gyoshu_bridge.py');
const outfile = join(repoRoot, 'bridge', 'gyoshu_bridge.py');

mkdirSync(dirname(outfile), { recursive: true });
const tempFile = join(dirname(outfile), `.gyoshu_bridge.${process.pid}.tmp.py`);
try {
  writeFileSync(tempFile, readFileSync(sourcePath));
  renameSync(tempFile, outfile);
} catch (error) {
  rmSync(tempFile, { force: true });
  throw error;
}
console.log(`Generated ${outfile} from ${sourcePath}`);
