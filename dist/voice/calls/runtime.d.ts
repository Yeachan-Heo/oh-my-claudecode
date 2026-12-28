import type { CallsConfig } from './config.js';
import { CallManager, type CallProvider, type CallRecord, type ConsultInput } from './core.js';
import { type RealtimeSettings } from './realtime.js';
export interface VoiceRuntime {
    readonly config: CallsConfig;
    readonly manager: CallManager;
    /** Starts the webhook receiver once. The mock provider needs none. */
    ensureReceiver(): Promise<void>;
    /** Writes the report of a finished call and gives it to the owner's pane when there is one. Returns notes for the reply. */
    report(record: CallRecord, pane: string | undefined): Promise<string[]>;
    close(): Promise<void>;
}
export interface VoiceRuntimeOptions {
    config: CallsConfig;
    env: NodeJS.ProcessEnv;
    /** Replaces the provider built from the config. The tests use it for the mock and for fake HTTP servers. */
    provider?: CallProvider;
    /** Directory of calls.jsonl and the reports. Defaults to `<claude config dir>/.omc/voice`. */
    stateDir?: string;
    consult?: (input: ConsultInput) => Promise<string>;
    deliver?: (pane: string, text: string) => Promise<void>;
    connect?: RealtimeSettings['connect'];
    now?: () => number;
}
export declare function defaultVoiceStateDir(): string;
export declare function createVoiceRuntime(options: VoiceRuntimeOptions): VoiceRuntime;
/** Whether the realtime voice key is set. A realtime call is refused without it. */
export declare function realtimeKeyConfigured(env: NodeJS.ProcessEnv): boolean;
