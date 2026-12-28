/**
 * Voice calls: the switch and the calls file. The switch is OMC_VOICE_CALL=1 and the voice group must also be named in
 * OMC_ENABLE_TOOLS. Provider settings live in `<claude config dir>/.omc/voice/calls.json`; provider secrets come from
 * the environment (OMC_TWILIO_AUTH_TOKEN, OMC_TELNYX_API_KEY, OMC_PLIVO_AUTH_TOKEN, OMC_VOICE_REALTIME_API_KEY) and are
 * never written to the file. A missing file means the `mock` provider, which places no real calls.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
export const CALL_PROVIDERS = ['mock', 'twilio', 'telnyx', 'plivo'];
/** What the agent may do on a call: `none` speaks only the owner's lines, the others let the agent answer on its own. */
export const CALL_POLICIES = ['none', 'safe-read-only', 'owner'];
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
    staleCallReaperSeconds: 600,
    realtimeModel: 'gpt-live-1.2',
    consultModel: 'gpt-6-luna',
};
/** Reads and checks the calls file. Unknown or malformed values are refused by name. */
export function readCallsConfig(file = callsConfigPath()) {
    if (!existsSync(file))
        return { ...DEFAULTS };
    const raw = JSON.parse(readFileSync(file, 'utf8'));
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
    const stale = raw.staleCallReaperSeconds ?? DEFAULTS.staleCallReaperSeconds;
    if (!Number.isSafeInteger(stale) || stale < 1) {
        throw new Error('calls.json staleCallReaperSeconds must be a whole number of seconds, at least 1');
    }
    return {
        provider: provider,
        publicBaseUrl: publicBaseUrl?.replace(/\/+$/, ''),
        port: port,
        from,
        accountId: optionalString(raw, 'accountId'),
        telnyxPublicKey: optionalString(raw, 'telnyxPublicKey'),
        language: optionalString(raw, 'language') ?? DEFAULTS.language,
        defaultPolicy: defaultPolicy,
        staleCallReaperSeconds: stale,
        realtimeModel: optionalString(raw, 'realtimeModel') ?? DEFAULTS.realtimeModel,
        consultModel: optionalString(raw, 'consultModel') ?? DEFAULTS.consultModel,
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
