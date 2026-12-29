import type { Command } from 'commander';
export interface MemoryPublishObsidianOptions {
    vault?: string;
    source?: string;
    /** Comma-separated wiki filenames; without it every page of the project is published. */
    pages?: string;
    project?: string;
}
/** `omc memory publish obsidian --vault <abs> --source <label> [--pages a.md,b.md]`: prints the created and skipped note names. */
export declare function memoryPublishObsidianCommand(options: MemoryPublishObsidianOptions): Promise<number>;
export interface MemoryPublishDrainOptions {
    project?: string;
}
/** `omc memory publish drain`: drains the queue of the project now, in this process. */
export declare function memoryPublishDrainCommand(options: MemoryPublishDrainOptions): Promise<number>;
/** Registers `omc memory publish obsidian|drain` under the memory command. */
export declare function registerMemoryPublishCommands(memoryCmd: Command): void;
