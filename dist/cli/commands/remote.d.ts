/**
 * `omc remote`: the grants and the live runs of the remote task runner on this host (scripts/remote-serve.mjs). A grant
 * is an authorized ssh key whose forced command runs the runner under the grant name. `grant` prints that line, `list`
 * shows the live runs, and `revoke` stops the runs of one grant. Removing the line from authorized_keys stops new runs.
 */
import { Command } from 'commander';
export declare function remoteCommand(): Command;
