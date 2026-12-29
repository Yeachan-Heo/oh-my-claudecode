import type { CallsConfig } from './config.js';
import { type StartFastAgent } from './fast-agent.js';
import { CallManager, type CallProvider, type CallRecord, type ConsultInput } from './core.js';
import { type RealtimeSettings } from './realtime.js';
export interface VoiceRuntime {
    readonly config: CallsConfig;
    readonly manager: CallManager;
    /** Starts the webhook receiver once. The mock provider needs none. */
    ensureReceiver(): Promise<void>;
    /** Writes the report of a finished call and gives it to the owner's pane. A report not given stays retryable. */
    report(record: CallRecord, pane: string | undefined): Promise<ReportDelivery>;
    close(): Promise<void>;
}
export interface ReportDelivery {
    /** True when the owner's pane got the report. */
    delivered: boolean;
    /** What the reply says about a report that was not given. */
    notes: string[];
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
    /** Starts the claude session of a fast or stream call. Defaults to startFastAgent; the tests pass a stand-in. */
    startFast?: StartFastAgent;
    now?: () => number;
}
export declare function defaultVoiceStateDir(): string;
/** The report as the owner's pane gets it: the callee's words are untrusted data inside the envelope, control characters are dropped. */
export declare function reportDeliveryText(text: string): string;
export declare function createVoiceRuntime(options: VoiceRuntimeOptions): VoiceRuntime;
/** Whether the realtime voice key is set. A realtime call is refused without it. */
export declare function realtimeKeyConfigured(env: NodeJS.ProcessEnv): boolean;
