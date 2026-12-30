/**
 * Voice calls: the switch and the calls file. The switch is OMC_VOICE_CALL=1 and the voice group must also be named in
 * OMC_ENABLE_TOOLS. Provider settings live in `<claude config dir>/.omc/voice/calls.json`; provider secrets come from
 * the environment (OMC_TWILIO_AUTH_TOKEN, OMC_TELNYX_API_KEY, OMC_PLIVO_AUTH_TOKEN, OMC_VOICE_REALTIME_API_KEY, OMC_FISH_API_KEY,
 * OMC_DEEPGRAM_API_KEY) and are never written to the file. A missing file means the `mock` provider, which places no real calls.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
export const CALL_PROVIDERS = ['mock', 'twilio', 'telnyx', 'plivo'];
/** What the agent may do on a call: `none` speaks only the owner's lines, the others let the agent answer on its own. */
export const CALL_POLICIES = ['none', 'safe-read-only', 'owner'];
/** How a call talks: `classic` gathers and says lines over REST, `realtime` streams audio to a model, `fast` runs one claude session per call over ConversationRelay, `stream` runs one live voice session per call over a Twilio media stream. */
export const CALL_MODES = ['classic', 'realtime', 'fast', 'stream'];
/** The modes that hold a live session of claude in this process: a fast or a stream call. */
export function isLiveMode(mode) {
    return mode === 'fast' || mode === 'stream';
}
export function voiceCallEnabled(env = process.env) {
    return env.OMC_VOICE_CALL === '1';
}
export function callsConfigPath() {
    return join(getClaudeConfigDir(), '.omc', 'voice', 'calls.json');
}
const DEFAULTS = {
    provider: 'mock',
    port: 8787,
    language: 'en-US',
    defaultPolicy: 'none',
    defaultMode: 'classic',
    fastModel: 'haiku',
    staleCallReaperSeconds: 600,
    realtimeModel: 'gpt-live-1.2',
    consultModel: 'gpt-6-luna',
    fishModel: 's3-pro',
};
/**
 * The Twilio voice of a language when the calls file names none. pl-PL has no Basic voice, and Polly.Ewa is a Standard
 * Polish voice, which Twilio bills. Basic voices are free but are not for production calls.
 */
const DEFAULT_VOICES = new Map([['pl-PL', 'Polly.Ewa']]);
/** Reads and checks the calls file. Unknown or malformed values are refused by name. */
export function readCallsConfig(file = callsConfigPath()) {
    if (!existsSync(file))
        return { ...DEFAULTS };
    const text = readFileSync(file, 'utf8');
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        // The parser's message quotes the file, so it is not passed on.
        throw new Error('calls.json is not valid JSON');
    }
    const provider = raw.provider ?? DEFAULTS.provider;
    if (!CALL_PROVIDERS.includes(provider)) {
        throw new Error(`calls.json provider must be one of ${CALL_PROVIDERS.join(', ')}`);
    }
    const port = raw.port ?? DEFAULTS.port;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new Error('calls.json port must be a port number');
    }
    const publicBaseUrl = optionalString(raw, 'publicBaseUrl');
    if (publicBaseUrl !== undefined)
        assertPublicBaseUrl(publicBaseUrl);
    if (provider !== 'mock' && publicBaseUrl === undefined) {
        throw new Error(`calls.json publicBaseUrl is required for provider ${String(provider)}`);
    }
    const from = optionalString(raw, 'from');
    if (from !== undefined && !/^\+[1-9][0-9]{6,14}$/.test(from))
        throw new Error('calls.json from must be an E.164 number');
    const defaultPolicy = raw.defaultPolicy ?? DEFAULTS.defaultPolicy;
    if (!CALL_POLICIES.includes(defaultPolicy)) {
        throw new Error(`calls.json defaultPolicy must be one of ${CALL_POLICIES.join(', ')}`);
    }
    const defaultMode = raw.defaultMode ?? DEFAULTS.defaultMode;
    if (!CALL_MODES.includes(defaultMode)) {
        throw new Error(`calls.json defaultMode must be one of ${CALL_MODES.join(', ')}`);
    }
    const fishVoiceId = optionalString(raw, 'fishVoiceId');
    if (defaultMode === 'stream' && fishVoiceId === undefined) {
        throw new Error('calls.json fishVoiceId is required when defaultMode is stream');
    }
    const ownerNumber = optionalString(raw, 'ownerNumber');
    if (ownerNumber !== undefined) {
        if (!/^\+[1-9][0-9]{6,14}$/.test(ownerNumber))
            throw new Error('calls.json ownerNumber must be an E.164 number');
        if (provider !== 'twilio')
            throw new Error('calls.json ownerNumber needs provider twilio');
        if (from === undefined)
            throw new Error('calls.json ownerNumber needs from: the callback is placed from that number');
        if (defaultPolicy === 'none') {
            throw new Error('calls.json ownerNumber needs defaultPolicy other than none: a callback with policy none has nobody to talk to');
        }
        if (defaultMode === 'realtime') {
            throw new Error('calls.json ownerNumber does not take defaultMode realtime: a callback does not check its realtime key');
        }
    }
    const stale = raw.staleCallReaperSeconds ?? DEFAULTS.staleCallReaperSeconds;
    if (!Number.isSafeInteger(stale) || stale < 1) {
        throw new Error('calls.json staleCallReaperSeconds must be a whole number of seconds, at least 1');
    }
    const language = optionalString(raw, 'language') ?? DEFAULTS.language;
    return {
        provider: provider,
        publicBaseUrl: publicBaseUrl?.replace(/\/+$/, ''),
        port: port,
        from,
        accountId: optionalString(raw, 'accountId'),
        telnyxPublicKey: optionalString(raw, 'telnyxPublicKey'),
        language,
        voice: optionalString(raw, 'voice') ?? DEFAULT_VOICES.get(language),
        defaultPolicy: defaultPolicy,
        defaultMode: defaultMode,
        fastModel: optionalString(raw, 'fastModel') ?? DEFAULTS.fastModel,
        fastTranscriptionProvider: optionalString(raw, 'fastTranscriptionProvider'),
        fastInstructionsFile: optionalAbsolutePath(raw, 'fastInstructionsFile'),
        staleCallReaperSeconds: stale,
        realtimeModel: optionalString(raw, 'realtimeModel') ?? DEFAULTS.realtimeModel,
        consultModel: optionalString(raw, 'consultModel') ?? DEFAULTS.consultModel,
        fishVoiceId,
        fishModel: optionalString(raw, 'fishModel') ?? DEFAULTS.fishModel,
        ownerNumber,
    };
}
function optionalString(raw, key) {
    const value = raw[key];
    if (value === undefined)
        return undefined;
    if (typeof value !== 'string' || value.length === 0)
        throw new Error(`calls.json ${key} must be a non-empty string`);
    return value;
}
function optionalAbsolutePath(raw, key) {
    const value = optionalString(raw, key);
    if (value !== undefined && !isAbsolute(value))
        throw new Error(`calls.json ${key} must be an absolute path`);
    return value;
}
/** https is required. Plain http is accepted only for the loopback address, for a receiver tested on the same machine. */
function assertPublicBaseUrl(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new Error('calls.json publicBaseUrl must be a URL');
    }
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
        throw new Error('calls.json publicBaseUrl must be https');
    }
    if (url.search !== '' || url.hash !== '')
        throw new Error('calls.json publicBaseUrl must not carry a query or fragment');
}
