import type { Command } from 'commander';
import chalk from 'chalk';

/**
 * Registers a command that OMC no longer ships. It keeps the name so a typed or scripted call gets one sentence
 * with the migration path instead of commander's generic unknown-command error. It exits 1 because the requested
 * work did not run.
 */
export function removedCommand(program: Command, name: string, migration: string): Command {
  return program
    .command(name)
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .argument('[args...]', 'arguments of the removed command, ignored')
    .action(() => {
      console.error(chalk.red(`\`omc ${name}\` was removed. ${migration}`));
      process.exitCode = 1;
    });
}
