/**
 * `omc memory palace [--out <file>] [--people]`: writes the memory palace as one local HTML file and prints its path
 * and counts. Needs OMC_MEMORY_PALACE=1. The page holds the memory, so nothing from it is printed.
 */
interface LoggerLike {
    log: (message?: unknown) => void;
    error: (message?: unknown) => void;
}
/** True when the memory palace is on: OMC_MEMORY_PALACE=1. */
export declare function palaceEnabled(): boolean;
export declare function memoryPalaceCommand(root: string, options: {
    out?: string;
    people?: boolean;
}, logger?: LoggerLike, now?: Date): Promise<number>;
export {};
