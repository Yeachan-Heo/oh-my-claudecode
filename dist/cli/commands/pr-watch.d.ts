/**
 * `omc pr-watch` command group: watch pull requests in the background and wake the session when one changes.
 * `add` and `daemon start` need OMC_PR_WATCH=1 (see features/pr-watch/daemon.ts). The other commands work with the
 * switch off, so a running daemon can still be stopped and its watches listed or removed.
 */
import { Command } from 'commander';
export declare function prWatchCommand(): Command;
