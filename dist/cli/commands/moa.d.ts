/**
 * `omc moa list`: the mixture-of-agents presets of the selected provider profile.
 * The logic lives in scripts/provider/lib (CommonJS); this file only loads it and prints the result.
 */
export declare const MOA_HELP = "omc moa - mixture-of-agents presets of the provider proxy\n\nUsage:\n  omc moa list [--json]   Show the presets of the selected provider profile\n\nA preset is served as model claude-moa-<preset> when the proxy runs with OMC_MOA=1.\n";
export declare function moaCommand(args: readonly string[]): void;
