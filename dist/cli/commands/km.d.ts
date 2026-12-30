/**
 * `omc km` - the Knowledge Work context mode of this project: dev, knowledge or auto.
 *
 * The mode is stored in <omc root>/state/work-context.json (scripts/lib/work-context.mjs). The keyword hook adds its
 * knowledge note only when OMC_KNOWLEDGE_MODE=1 is set; `status` reports that switch next to the stored mode.
 */
export type KmAction = 'on' | 'off' | 'auto' | 'status';
/** Runs one `omc km` action. Returns the exit code: 1 only when the state file cannot be written. */
export declare function kmCommand(action: KmAction, options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}): number;
