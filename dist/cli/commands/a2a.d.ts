/**
 * `omc a2a`: remote A2A agents. The logic lives in src/a2a/commands.ts; this file
 * only maps the commander arguments onto it. Every command refuses while
 * OMC_A2A is not 1.
 */
import { Command } from 'commander';
export declare function a2aCommand(): Command;
