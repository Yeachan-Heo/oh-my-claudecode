/**
 * Builds the voice call runtime from the calls file and the environment: the provider, the store, the manager, the report
 * writer and the local receiver that the providers call back. The receiver starts on the first call that needs it and
 * lives as long as the MCP server process. Provider secrets are read from the environment by name and never logged.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startIngress } from '../../ingress/http.js';
import { getCurrentHerdrPaneId } from '../../notifications/tmux.js';
import { herdrSendPrompt } from '../../team/herdr-session.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { CallManager, CallStore, MockProvider, formatCallReport } from './core.js';
import { PlivoProvider, handlePlivoWebhook } from './plivo.js';
import { mediaUpgradeHandler } from './realtime.js';
import { TelnyxProvider, handleTelnyxWebhook } from './telnyx.js';
import { consultTurn } from './turn.js';
import { TwilioProvider, handleTwilioWebhook } from './twilio.js';
export function defaultVoiceStateDir() {
    return join(getClaudeConfigDir(), '.omc', 'voice');
}
export function createVoiceRuntime(options) {
    const { config, env } = options;
    const stateDir = options.stateDir ?? defaultVoiceStateDir();
    const provider = options.provider ?? buildProvider(config, env);
    const manager = new CallManager({
        provider,
        store: new CallStore(join(stateDir, 'calls.jsonl')),
        from: config.from,
        defaultPolicy: config.defaultPolicy,
        staleCallReaperSeconds: config.staleCallReaperSeconds,
        consult: options.consult ?? ((input) => consultTurn(input)),
        now: options.now,
    });
    const deliver = options.deliver ?? herdrDeliver;
    let receiver;
    return {
        config,
        manager,
        ensureReceiver() {
            if (provider.name === 'mock')
                return Promise.resolve();
            if (receiver === undefined) {
                receiver = startIngress({
                    port: config.port,
                    routes: webhookRoutes(config, env, manager, provider),
                    upgrade: config.provider === 'twilio'
                        ? mediaUpgradeHandler({ manager, settings: realtimeSettings(config, env, options.connect) })
                        : undefined,
                }).catch((error) => {
                    receiver = undefined;
                    throw error;
                });
            }
            return receiver.then(() => undefined);
        },
        async report(record, pane) {
            const text = formatCallReport(record);
            mkdirSync(stateDir, { recursive: true, mode: 0o700 });
            writeFileSync(join(stateDir, `${record.callId}.report.md`), `${text}\n`, { mode: 0o600 });
            const target = pane ?? getCurrentHerdrPaneId() ?? undefined;
            if (target === undefined)
                return [];
            try {
                await deliver(target, text);
                return [];
            }
            catch (error) {
                return [`report not given to the pane: ${error instanceof Error ? error.message : String(error)}`];
            }
        },
        async close() {
            if (receiver === undefined)
                return;
            const server = await receiver.catch(() => undefined);
            receiver = undefined;
            await server?.close();
        },
    };
}
async function herdrDeliver(pane, text) {
    await herdrSendPrompt(pane, text);
}
function requiredSecret(env, name, provider) {
    const value = env[name];
    if (value === undefined || value === '')
        throw new Error(`${provider} is not configured: set ${name} in the environment`);
    return value;
}
function requiredAccount(config, provider) {
    if (config.accountId === undefined)
        throw new Error(`calls.json accountId is required for provider ${provider}`);
    return config.accountId;
}
function requiredFrom(config, provider) {
    if (config.from === undefined)
        throw new Error(`calls.json from is required for provider ${provider}`);
    return config.from;
}
function buildProvider(config, env) {
    const publicBaseUrl = config.publicBaseUrl ?? '';
    switch (config.provider) {
        case 'mock':
            return new MockProvider();
        case 'twilio':
            return new TwilioProvider({
                accountSid: requiredAccount(config, 'twilio'),
                authToken: requiredSecret(env, 'OMC_TWILIO_AUTH_TOKEN', 'twilio'),
                from: requiredFrom(config, 'twilio'),
                publicBaseUrl,
                language: config.language,
            });
        case 'telnyx':
            return new TelnyxProvider({
                apiKey: requiredSecret(env, 'OMC_TELNYX_API_KEY', 'telnyx'),
                connectionId: requiredAccount(config, 'telnyx'),
                from: requiredFrom(config, 'telnyx'),
                publicBaseUrl,
                language: config.language,
            });
        case 'plivo':
            return new PlivoProvider({
                authId: requiredAccount(config, 'plivo'),
                authToken: requiredSecret(env, 'OMC_PLIVO_AUTH_TOKEN', 'plivo'),
                from: requiredFrom(config, 'plivo'),
                publicBaseUrl,
                language: config.language,
            });
    }
}
function realtimeSettings(config, env, connect) {
    return {
        apiKey: env.OMC_VOICE_REALTIME_API_KEY ?? '',
        model: config.realtimeModel,
        consultModel: config.consultModel,
        connect,
    };
}
/** The provider webhooks of the configured provider. Each one checks its own signature, so none needs the bearer token. */
function webhookRoutes(config, env, manager, provider) {
    const publicBaseUrl = config.publicBaseUrl ?? '';
    switch (config.provider) {
        case 'mock':
            return [];
        case 'twilio': {
            const authToken = requiredSecret(env, 'OMC_TWILIO_AUTH_TOKEN', 'twilio');
            return [
                {
                    method: 'POST',
                    path: '/voice/twilio',
                    auth: 'signature',
                    body: 'form',
                    handle: (body, request) => handleTwilioWebhook({ manager, authToken, publicBaseUrl, language: config.language }, request, body),
                },
            ];
        }
        case 'telnyx': {
            const publicKey = config.telnyxPublicKey;
            if (publicKey === undefined)
                throw new Error('calls.json telnyxPublicKey is required for provider telnyx');
            return [
                {
                    method: 'POST',
                    path: '/voice/telnyx',
                    auth: 'signature',
                    body: 'raw',
                    handle: (body, request) => handleTelnyxWebhook({ manager, provider, publicKey, language: config.language }, request, body),
                },
            ];
        }
        case 'plivo': {
            const authToken = requiredSecret(env, 'OMC_PLIVO_AUTH_TOKEN', 'plivo');
            return [
                {
                    method: 'POST',
                    path: '/voice/plivo',
                    auth: 'signature',
                    body: 'form',
                    handle: (body, request) => handlePlivoWebhook({ manager, authToken, publicBaseUrl, language: config.language }, request, body),
                },
            ];
        }
    }
}
/** Whether the realtime voice key is set. A realtime call is refused without it. */
export function realtimeKeyConfigured(env) {
    return (env.OMC_VOICE_REALTIME_API_KEY ?? '') !== '';
}
