/**
 * `omc voice serve`: the voice receiver on its own, so the owner callback answers while no session has voice_call open.
 * It starts the receiver on 127.0.0.1 at the port of calls.json and stays up until SIGINT or SIGTERM. Then it closes the
 * runtime: a waiting owner callback is cancelled, and one being placed is hung up. It refuses to start without
 * OMC_VOICE_CALL=1, without ownerNumber in calls.json, or when the port is taken. Numbers never go to the output.
 */
import { Command } from 'commander';
import { type CallsConfig } from '../../voice/calls/config.js';
import { type VoiceRuntime } from '../../voice/calls/runtime.js';
export interface VoiceServeOptions {
    /** Environment the switch reads; defaults to process.env. */
    env?: NodeJS.ProcessEnv;
    /** Reads calls.json; defaults to readCallsConfig(). */
    readConfig?: () => CallsConfig;
    /** Builds the runtime; defaults to createVoiceRuntime with the secrets of the environment. */
    createRuntime?: (config: CallsConfig) => VoiceRuntime;
}
export declare function voiceCommand(options?: VoiceServeOptions): Command;
