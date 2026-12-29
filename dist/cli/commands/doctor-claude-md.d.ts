/**
 * `omc doctor claude-md`: whether the OMC block in CLAUDE.md and CLAUDE-omc.md was edited by hand since OMC last wrote it.
 * It reads only. The next update replaces a hand edit and keeps the earlier file as a backup.
 */
export type ClaudeMdBlockState = 'ok' | 'edited' | 'unrecorded' | 'no-block' | 'unreadable';
export interface ClaudeMdBlockCheck {
    file: string;
    state: ClaudeMdBlockState;
}
export declare function diagnoseClaudeMdBlocks(configDir: string): ClaudeMdBlockCheck[];
/** Prints the state of the OMC block in each CLAUDE file and returns the exit code (0: the report was produced). */
export declare function doctorClaudeMdCommand(options: {
    json: boolean;
}, configDir?: string): number;
