/**
 * `omc ssh`: manages the host registry that the ssh_exec tool reads (src/lib/ssh-hosts.ts). This command is the only
 * writer of the registry. `add --trust-host` fetches a host key with ssh-keyscan, shows its fingerprint, and adds the
 * key to known_hosts only after a confirmation.
 */
import { Command } from 'commander';
export type ConfirmTrust = (question: string) => Promise<boolean>;
export interface SshCommandOptions {
    /** Asks the user to trust a host key. The default reads a yes or no answer from a terminal and says no otherwise. */
    confirm?: ConfirmTrust;
    /** Timeout in milliseconds for ssh-keyscan and ssh-keygen. */
    commandTimeoutMs?: number;
}
export declare function sshCommand(options?: SshCommandOptions): Command;
