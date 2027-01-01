/** The memory switches read by memorySwitch (scripts/lib/memory-switch.cjs). */
export type MemorySwitchName = 'memory' | 'index' | 'recall' | 'recallSearch' | 'history' | 'offRecord' | 'capture';

/** OMC_MEMORY_RECALL: off, shadow (log only) or on (inject). */
export type RecallMode = 'off' | 'shadow' | 'on';

/** The value of a memory switch: a RecallMode for 'recall', a boolean for the others. */
export type MemorySwitchValue<N extends MemorySwitchName> = N extends 'recall' ? RecallMode : boolean;

/**
 * The value of one memory switch. A set variable wins over OMC_MEMORY; an unset one follows OMC_MEMORY where the switch is
 * under it. Throws on an unknown name.
 */
export declare function memorySwitch<N extends MemorySwitchName>(name: N, env?: NodeJS.ProcessEnv): MemorySwitchValue<N>;

/** The environment variable of every memory switch, OMC_MEMORY included. */
export declare const SWITCH_VARIABLES: readonly string[];

/** The memory switches that OMC_MEMORY turns on, in the order of memory-switch.cjs. */
export declare const UMBRELLA_SWITCHES: readonly Exclude<MemorySwitchName, 'memory' | 'capture'>[];
