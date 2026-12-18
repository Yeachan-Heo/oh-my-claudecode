import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Autonomous project memory (OMC_AUTO_MEMORY=1). The commands run scripts/auto-memory.mjs, the same code the session start uses.
const AUTO_MEMORY_SCRIPT = fileURLToPath(new URL('../../../scripts/auto-memory.mjs', import.meta.url));

/**
 * Runs one auto-memory command in the current directory and returns its exit code. A rebuild needs the switch: without
 * OMC_AUTO_MEMORY=1 the command refuses before it starts anything.
 */
export function runAutoMemoryCommand(args: string[], env: NodeJS.ProcessEnv = process.env): number {
  if (args[0] === '--rebuild' && env.OMC_AUTO_MEMORY !== '1') {
    console.error('omc memory rebuild needs OMC_AUTO_MEMORY=1 (the autonomous memory is off by default).');
    return 2;
  }
  const result = spawnSync(process.execPath, [AUTO_MEMORY_SCRIPT, ...args], {
    cwd: process.cwd(),
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  return result.status ?? 1;
}
