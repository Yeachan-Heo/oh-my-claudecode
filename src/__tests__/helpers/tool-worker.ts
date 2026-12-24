import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';

const REPO_ROOT = join(import.meta.dirname, '../../..');

/**
 * Builds the tool worker from the current sources; the tracked bridge/tool-worker.cjs is not rewritten. Point
 * OMC_TOOL_WORKER_SCRIPT at `script`. The bundle lies under node_modules because the worker loads @ast-grep/napi from
 * its own location: a bundle in the system temp directory finds none and indexes every file as plain text.
 */
export function buildToolWorker(): { script: string; remove: () => void } {
  const cache = join(REPO_ROOT, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'omc-tool-worker-'));
  const script = join(dir, 'tool-worker.cjs');
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs', script], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
  return { script, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
