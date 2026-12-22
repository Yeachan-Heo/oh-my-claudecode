/**
 * `omc memory mode`: the memory mode of a project and the switch that chooses it (the project file .omc/memory-mode.json, then
 * OMC_MEMORY_MODE). `omc memory mode list` lists the modes. The mode code lives in scripts/lib/memory-modes.mjs.
 */
import { resolve } from 'node:path';
import type { Command } from 'commander';
import { listModes, resolveMode } from '../../../scripts/lib/memory-modes.mjs';

/** Registers `omc memory mode` and `omc memory mode list` under the memory command. */
export function registerMemoryModeCommand(memoryCmd: Command): void {
  const modeCmd = memoryCmd
    .command('mode')
    .description('Show the memory mode of this project; `mode list` lists the modes')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action(async (options: { project?: string }) => {
      try {
        const current = await resolveMode({ cwd: resolve(options.project ?? process.cwd()) });
        console.log(`OMC_MEMORY_MODE: ${process.env.OMC_MEMORY_MODE || '(unset)'}`);
        console.log(`mode: ${current.id} (${current.source})`);
      } catch (error) {
        console.error((error as Error).message);
        process.exitCode = 1;
      }
    });

  modeCmd
    .command('list')
    .description('List the bundled, user and language memory modes')
    .action(() => {
      for (const row of listModes()) console.log(`${row.id}\t${row.source}`);
    });
}
