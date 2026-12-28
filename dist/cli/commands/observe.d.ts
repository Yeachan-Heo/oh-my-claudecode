import { Command } from 'commander';
/** The chat observer is off unless OMC_OBSERVER is exactly 1. */
export declare function observerEnabled(env: NodeJS.ProcessEnv): boolean;
/**
 * `omc observe`: reads chat groups and writes what they decided into the wiki of the project. Every command needs
 * OMC_OBSERVER=1.
 *
 *   omc observe --replay <file.jsonl> [--dry-run] [--include-direct] [--chat <id>]...
 *   omc observe --source imessage [--include-direct] [--chat <id>]...
 *   omc observe setup imessage [--project-id <id>] [--address <address>]
 *
 * Secrets are read from the environment only: PHOTON_PROJECT_SECRET, PHOTON_IMESSAGE_TOKEN.
 */
export declare function observeCommand(): Command;
