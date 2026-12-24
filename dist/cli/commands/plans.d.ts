import { Command } from 'commander';
/** `omc plans` is registered only when OMC_PLANS=1. */
export declare function plansCommandEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function plansCommand(): Command;
