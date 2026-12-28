/**
 * `omc pr-watch` command group: watch pull requests in the background and wake the session when one changes.
 * Off unless OMC_PR_WATCH=1; see features/pr-watch/daemon.ts.
 */
import { Command } from 'commander';
export declare function prWatchCommand(): Command;
