/**
 * `omc jev status` - the state of the Jev judgment points on this machine.
 *
 * Reads the Jev environment (jevEnvironment: the process environment, then the env block of settings.json),
 * the judgment-point registry (scripts/lib/jev-points.mjs), the breaker and request-count files of
 * scripts/lib/jev-breaker.mjs and the last rows of shadow.jsonl and of its rotated archives. It sends no request and never prints the API
 * key, only whether one is set. Every value it returns passes withholdKeyFragments, and every line of its text passes
 * shownLine, and so is the error line as a whole, so a path, a log value or a label that holds part of the key is not
 * shown either. Its JSON prints the literal null in place of the object when a property name holds part of the key (shownJson).
 * A notice that the state
 * directories both exist passes keyCheckedWarning before it is printed.
 */
import { type JevConfig, type JevCoreConfig } from '../../hooks/jev/config.js';
import { type JevPointState, type JevSettingsFile } from '../../hooks/jev/live-state.js';
import type { JevPointStatus as RegistryStatus } from '../../../scripts/lib/jev-points.mjs';
/** The fields of the judgment-point registry this command reads; `JEV_POINTS` has them. */
export type JevRegistry = Readonly<Partial<Record<string, {
    status: RegistryStatus;
    calibrationModel: string;
}>>>;
/** The calibration version the registry records when it has none. */
export declare const NOT_RECORDED = "not recorded";
export interface JevPointStatus {
    name: string;
    /** When the API key equals a state, this holds the withheld placeholder instead (withholdKeyFragments). */
    state: JevPointState;
    /** The point's status in the registry, or null when the registry does not list it. */
    registryStatus: RegistryStatus | null;
    /** The model version the point's thresholds were calibrated on, or NOT_RECORDED. */
    calibrationModel: string;
}
export interface JevStatus {
    /**
     * The most active state of any point; `off` when Jev is disabled. When the API key equals a state, this holds the withheld
     * placeholder instead (withholdKeyFragments).
     */
    state: JevPointState;
    /** Why no point runs, or null when at least one point runs. */
    reason: string | null;
    /**
     * 'set' or 'missing'. When the API key equals 'set', this holds the withheld placeholder instead (withholdKeyFragments).
     */
    apiKey: 'set' | 'missing';
    /** The endpoint without credentials, query or fragment. */
    endpoint: string;
    model: {
        requested: string;
        /** The last row of the shadow log, or of its rotated archives, that names the model which answered. */
        lastServed: {
            ts: string;
            model: string;
        } | null;
    };
    /** The directory of the Jev logs that this status reads (OMC_JEV_LOG_DIR, else state/jev under the OMC root). */
    logDir: string;
    points: JevPointStatus[];
    /** The removed points that OMC_JEV still names (ignoredPointNames); the parser ignores them. */
    ignoredPoints: string[];
    /** The OMC_JEV_PROFILE value, and whether it names a known profile; null when the variable is unset. */
    profile: {
        name: string;
        known: boolean;
    } | null;
    breaker: {
        enabled: boolean;
        /** The open breaker and the time it closes (ISO, UTC). */
        open: {
            until: string;
            reason: string;
        } | null;
    };
    /** Requests the limit granted in the current UTC minute (the fold of its file); null without OMC_JEV_MAX_RPM. */
    requestsThisMinute: {
        count: number | string;
        limit: number | string;
    } | null;
    /** The last row of the shadow log, or of its rotated archives, that is a degraded call (Jev failed and the twin decided). */
    lastError: {
        ts: string;
        point: string;
        detail: string;
    } | null;
    /** The settings file the env block was read from; null when the environment was given without one. */
    settingsFile: JevSettingsFile | null;
}
/** Every judgment point: the declared ones, then the named-only points of OMC_JEV. */
export declare function jevPointNames(): string[];
/** The removed points that OMC_JEV names. Empty when Jev is switched off, since every entry is then ignored. */
export declare function ignoredPointNames(env: NodeJS.ProcessEnv, masterOff: boolean): string[];
export declare function jevPointStates(config: JevCoreConfig, registry?: JevRegistry): JevPointStatus[];
/**
 * The endpoint for display: the URL without user information, query or fragment, or the withheld placeholder when the endpoint as
 * written holds part of the API key. The raw text is checked before the URL is rewritten: the rewrite encodes a space as %20, so a
 * key written with a space would not be found after it. The rewritten text is checked again by the callers (withholdKeyFragments).
 */
export declare function displayEndpoint(endpoint: string, apiKey: string | null): string;
/** The text as it may be shown: the text itself, or the placeholder when it holds part of the API key. */
export declare function shownUnlessKey(text: string, apiKey: string | null): string;
/**
 * The check of the values the Jev commands return or print: at any depth of `value`, a string or a number that holds part
 * of the API key becomes the placeholder (a number as its digits). Every value is checked, the fixed ones too: a state, a
 * status, a name, an id and the key's presence. Booleans and null pass unchanged, and `value` is not changed. Property
 * names are not replaced: shownJson prints the literal null in place of the JSON text when a name holds part of the key.
 * A text that is composed from several fields is checked where it is printed (renderJevStatus, renderChecks).
 */
export declare function withholdKeyFragments<T>(value: T, apiKey: string | null): T;
/**
 * The JSON text as it may be shown: the text itself, or the literal `null` when a property name at any depth holds part of the
 * API key. A name is not replaced, since it is the shape of the object; the values are checked by withholdKeyFragments. The
 * exit code of the command does not change, and nothing else is printed.
 */
export declare function shownJson(value: unknown, apiKey: string | null): string;
/**
 * One line of the text output, checked as printed: when it holds part of the API key, the text after its first ': ' is
 * replaced by the placeholder and the label stays, so a value that several fields make up when they are joined is not shown
 * either. The label stays only when it holds no part of the key itself (a key equal to a label word, such as API in
 * `API key: `, is held by the label), and the text after it holds part of the key on its own: a key run that starts in the
 * label and ends in the text would leave its first characters in view. The line that results is checked once more, since the
 * label and the placeholder can make a run of the key between them. Otherwise the whole line is withheld.
 */
export declare function shownLine(line: string, apiKey: string | null): string;
/**
 * The sink of the notices the Jev commands print (getOmcRoot: the legacy and the centralized state directory both exist).
 * Each notice is checked as a whole against the API key of the environment, so a notice that holds part of the key is
 * printed as the withheld placeholder. The key is the one parseJevConfig reads from the same environment.
 */
export declare function keyCheckedWarning(env: NodeJS.ProcessEnv): (message: string) => void;
/**
 * Whether a key is set in this environment: TYPESAFE_API_KEY, or the key of the endpoint profile, taken with the external LLM switch
 * off. The switch withholds the key from a remote request, so it does not make the key unset. Only whether it is set is read.
 */
export declare function apiKeyIsSet(env: NodeJS.ProcessEnv): boolean;
export declare function collectJevStatus(env?: NodeJS.ProcessEnv, now?: number, registry?: JevRegistry, settingsFile?: JevSettingsFile | null): JevStatus;
/** The key the status and the doctor name when TYPESAFE_API_KEY is set to an empty value: the empty value stays, and it hides any key of the settings. */
export declare const EMPTY_KEY_TEXT = "TYPESAFE_API_KEY is set but empty: the empty value hides any key of the settings";
/**
 * What the endpoint refusal is about. A refused profile is named as a profile. With no profile chosen, the refused address is the
 * default one only when it equals JEV_DEFAULT_ENDPOINT; a value of OMC_JEV_ENDPOINT is named as that variable, never as the default.
 * The address itself is not printed here: the status and the doctor print it through displayEndpoint, with the key withheld.
 */
export declare function endpointNotUsed(config: Pick<JevConfig, 'endpoint' | 'endpointProfile' | 'endpointProfileReason'>): string;
/** The status as text. `apiKey` is the key the status was read with; each line is checked against it as printed. */
export declare function renderJevStatus(status: JevStatus, apiKey?: string | null): string;
/** `omc jev status`: prints the state; exit code 1 only when the state cannot be read at all. */
export declare function jevStatusCommand(options: {
    json?: boolean;
}): Promise<number>;
