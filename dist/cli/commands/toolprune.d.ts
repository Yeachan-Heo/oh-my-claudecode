export declare const TOOLPRUNE_HELP = "omc toolprune - Propose and apply deny rules for tools no recent session of this project used (OMC_TOOLPRUNE)\n\nUsage: omc toolprune status|propose|apply|restore\n\n  status    Show the mode, the thresholds and whether the project is quiet (read only)\n  propose   List the unused tools (needs OMC_TOOLPRUNE=propose or apply)\n  apply     Write their deny rules to .claude/settings.local.json: of the session directory, or of the project root\n            outside a Claude session (needs OMC_TOOLPRUNE=apply;\n            refused while a session of this project was active within OMC_TOOLPRUNE_QUIET_MINUTES)\n  restore   Remove the deny rules apply added; rules you wrote stay. With OMC_TOOLPRUNE=apply still set,\n            the next quiet SessionStart writes them again";
export interface ToolPruneCommandOptions {
    env?: Record<string, string | undefined>;
    cwd?: string;
    /** The session statistics file; defaults to the Claude config directory. */
    statsFile?: string;
}
/** Runs one `omc toolprune` subcommand and returns the exit code. */
export declare function toolpruneCommand(args: string[], options?: ToolPruneCommandOptions): number;
