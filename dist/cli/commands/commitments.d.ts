import { Command } from "commander";
import { type Inbox } from "../../features/commitments/inbox.js";
import { type FollowThroughPolicy } from "../../features/commitments/store.js";
/** Side effects of the command group, injectable so tests need no config file or real state directory. */
export interface CommitmentsDeps {
    storePath(): string;
    config(): FollowThroughPolicy;
    inbox(): Inbox;
    /** Sends one prompt to the model and returns its answer. */
    runModel(prompt: string): Promise<string>;
    /** Sends one text to a `<channel>:<chat>` reference; false when it was not delivered. */
    sendToChat(chatRef: string, text: string): Promise<boolean>;
    now(): Date;
    out(line: string): void;
    err(line: string): void;
    exit(code: number): void;
}
/**
 * `omc commitments` command group. Every subcommand needs OMC_FOLLOW_THROUGH=1 (exit 1 otherwise). A refused
 * change exits with the code its CommitmentError names and leaves the ledger untouched.
 */
export declare function commitmentsCommand(overrides?: Partial<CommitmentsDeps>): Command;
