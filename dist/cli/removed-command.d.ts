import type { Command } from 'commander';
/**
 * Registers a command that OMC no longer ships. It keeps the name so a typed or scripted call gets one sentence
 * with the migration path instead of commander's generic unknown-command error. It exits 1 because the requested
 * work did not run.
 */
export declare function removedCommand(program: Command, name: string, migration: string): Command;
