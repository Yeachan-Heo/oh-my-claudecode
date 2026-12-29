/**
 * Turns the `needs` of a feature into ready sentences. A need that is met gives no sentence. Nothing here starts a program:
 * a program is looked for on PATH, a browser is looked for by its files, and its version is left to `omc doctor`.
 *
 * Config values are never quoted: a sentence names the key, not what the file holds. A check reads no secret value and
 * writes nothing: a file it reads is read as it is, with no pin or cache written on the way.
 */
import type { ConfigRead } from './config-store.js';
import type { CheckName, ConfigFile, Need } from './types.js';
export interface NeedContext {
    /** The value a variable has in the first layer that sets it; undefined when no layer does. */
    envValue(name: string): string | undefined;
    /** The process environment, used for PATH when a program is looked for. */
    processEnv: NodeJS.ProcessEnv;
    /** The project directory: its project browser profiles are read. Defaults to the process directory. */
    cwd?: string;
    /** Whether another feature is on. */
    featureOn(id: string): boolean;
    /** Reads one config key. */
    config(file: ConfigFile, path: string): ConfigRead;
}
/** The result of one check: `met` is true, false, or null when the panel cannot check it without starting a program or reading a secret. */
export interface CheckResult {
    met: boolean | null;
    /** What is missing, as an action: the sentence a missing check gives. */
    text: string;
}
/** Whether a check holds, and what is missing. */
export declare function checkResult(name: CheckName, context: NeedContext): CheckResult;
/** The names of an env need, with the value each one requires when the registry names one. */
export declare function envNeedNames(need: Extract<Need, {
    kind: 'env';
}>): string[];
/** The leaves of the needs whose conditions hold. An `any` is left out while its own condition does not hold, and each of its members is left out while the member's own condition does not hold. */
export declare function activeLeafNeeds(needs: readonly Need[], context: NeedContext): Need[];
/** The sentences of every need that is not met, in the order of `needs`. */
export declare function missingNeeds(needs: readonly Need[], context: NeedContext): string[];
/**
 * The alternatives of a need on other features: each list holds the ids of one need, and one id on is enough. An `any` gives
 * one list only when all of its members are `feature` needs; a mixed `any` names no alternative.
 */
export declare function featureChoices(need: Need): string[][];
