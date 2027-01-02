/**
 * Builds the voice call runtime from the calls file and the environment: the provider, the store, the manager, the report
 * writer and the local receiver that the providers call back. The receiver starts on the first call that needs it and
 * lives as long as the MCP server process. Provider secrets are read from the environment by name and never logged.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findOnPath } from '../../../scripts/lib/browser-detect.mjs';
import { untrustedEnvelopeAround } from '../../../scripts/lib/context-text-sanitize.mjs';
import { startIngress, type IngressOptions, type IngressRoute, type IngressServer } from '../../ingress/http.js';
import { getCurrentHerdrPaneId } from '../../notifications/tmux.js';
import { herdrSendPrompt } from '../../team/herdr-session.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { CallsConfig } from './config.js';
import { startFastAgent, type StartFastAgent } from './fast-agent.js';
import { CallManager, CallStore, MockProvider, formatCallReport, reason, type CallProvider, type CallRecord, type ConsultInput } from './core.js';
import { openMouth } from './fish-speech.js';
import { openFishSocket } from './fish-wire.js';
import { fluxEars } from './flux-ears.js';
import { PlivoProvider, handlePlivoWebhook } from './plivo.js';
import { createRelay, type Relay } from './relay.js';
import { mediaUpgradeHandler, type RealtimeSettings } from './realtime.js';
import { createStreamCalls, type StreamCalls } from './stream-session.js';
import { TelnyxProvider, handleTelnyxWebhook } from './telnyx.js';
import { consultTurn } from './turn.js';
import {
  OwnerCallback,
  RELAY_PATH_PREFIX,
  STREAM_PATH_PREFIX,
  TwilioProvider,
  handleTwilioWebhook,
  type OwnerCallbackTuning,
} from './twilio.js';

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
  /** The delay, gap, limits and counter file of the owner callback. Unset fields keep the defaults of OwnerCallback. */
  ownerCallback?: OwnerCallbackTuning;
}

/** The WebSocket upgrade handler of the receiver. */
type Upgrade = NonNullable<IngressOptions['upgrade']>;

export function defaultVoiceStateDir(): string {
  return join(getClaudeConfigDir(), '.omc', 'voice');
}

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** The report as the owner's pane gets it: the callee's words are untrusted data inside the envelope, control characters are dropped. */
export function reportDeliveryText(text: string): string {
  return untrustedEnvelopeAround(text.replace(CONTROL_CHARS, ''), 'transcript-text');
}

export function createVoiceRuntime(options: VoiceRuntimeOptions): VoiceRuntime {
  const { config, env } = options;
  const stateDir = options.stateDir ?? defaultVoiceStateDir();
  const provider = options.provider ?? buildProvider(config, env);
  const instructionsFile = config.fastInstructionsFile;
  // The relay and the stream calls write their records through the manager, which opens their sessions through them: both are
  // set right after the manager, before any call can be made.
  let relay: Relay | undefined;
  let stream: StreamCalls | undefined;
  const manager = new CallManager({
    provider,
    store: new CallStore(join(stateDir, 'calls.jsonl')),
    from: config.from,
    defaultPolicy: config.defaultPolicy,
    staleCallReaperSeconds: config.staleCallReaperSeconds,
    consult: options.consult ?? ((input) => consultTurn(input)),
    openLive: (record) => {
      if (record.mode === 'stream') {
        if (stream === undefined) throw new Error(`stream: needs the twilio provider, not ${config.provider}`);
        streamSettings(config, env);
        return stream.open(record);
      }
      if (relay === undefined) throw new Error(`fast calls need the twilio provider, not ${config.provider}`);
      return relay.open(record);
    },
    readInstructions: instructionsFile === undefined ? undefined : () => readFastInstructions(instructionsFile),
    now: options.now,
  });
  const startAgent = withFastInstructions(config, options.startFast ?? startFastAgent);
  relay =
    config.provider === 'twilio'
      ? createRelay({
          manager,
          authToken: requiredSecret(env, 'OMC_TWILIO_AUTH_TOKEN', 'twilio'),
          publicBaseUrl: config.publicBaseUrl ?? '',
          model: config.fastModel,
          startAgent,
        })
      : undefined;
  // The keys are read when a stream call opens, so a missing key does not stop the runtime or the other modes.
  stream =
    config.provider === 'twilio'
      ? createStreamCalls({
          manager,
          model: config.fastModel,
          language: config.language,
          startAgent,
          openMouth: () => {
            const { voiceId, fishKey } = streamSettings(config, env);
            return openMouth(openFishSocket(fishKey), { voiceId, model: config.fishModel, latency: 'low' });
          },
          openEars: (language, events) => fluxEars(streamSettings(config, env).deepgramKey)(language, events),
        })
      : undefined;
  const deliver = options.deliver ?? herdrDeliver;
  const ownerCallback =
    config.ownerNumber === undefined
      ? undefined
      : new OwnerCallback(manager, config.ownerNumber, {
          twilioNumber: config.from ?? '',
          policy: config.defaultPolicy,
          mode: config.defaultMode,
          now: options.now,
          ...options.ownerCallback,
        });
  let receiver: Promise<IngressServer> | undefined;

  return {
    config,
    manager,
    ensureReceiver(): Promise<void> {
      if (provider.name === 'mock') return Promise.resolve();
      if (receiver === undefined) {
        receiver = startIngress({
          port: config.port,
          routes: webhookRoutes(config, env, manager, ownerCallback),
          upgrade:
            relay === undefined || stream === undefined
              ? undefined
              : twilioUpgrade(relay, stream, mediaUpgradeHandler({ manager, settings: realtimeSettings(config, env, options.connect) })),
        }).catch((error: unknown) => {
          receiver = undefined;
          throw error;
        });
      }
      return receiver.then(() => undefined);
    },
    async report(record, pane) {
      const text = formatCallReport(record);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const file = join(stateDir, `${record.callId}.report.md`);
      writeFileSync(file, `${text}\n`, { mode: 0o600 });
      const target = pane ?? getCurrentHerdrPaneId() ?? undefined;
      if (target === undefined) {
        return { delivered: false, notes: [`report not given: no pane. The report is in ${file}`] };
      }
      try {
        await deliver(target, reportDeliveryText(text));
        return { delivered: true, notes: [] };
      } catch (error) {
        return {
          delivered: false,
          notes: [`report not given to the pane: ${error instanceof Error ? error.message : String(error)}`],
        };
      }
    },
    async close(): Promise<void> {
      // A waiting owner callback is cancelled here, and one being placed is hung up: nothing is left open after close.
      await ownerCallback?.close();
      // Each live call this process holds keeps a claude session. Failing it closes that session; ending it hangs the call up.
      const held = manager.liveCallIds();
      for (const callId of held) {
        manager.setState(callId, 'failed', { failure: `${manager.get(callId).mode}: the voice runtime closed` });
      }
      for (const callId of held) await manager.end(callId).catch(() => undefined);
      if (receiver === undefined) return;
      const server = await receiver.catch(() => undefined);
      receiver = undefined;
      await server?.close();
    },
  };
}

/** The WebSocket upgrades of the twilio provider: the relay path goes to the relay of the fast calls, the stream path to the stream calls, every other path to the media stream. */
function twilioUpgrade(relay: Relay, stream: StreamCalls, media: Upgrade): Upgrade {
  return (pathname, request, socket, head) => {
    if (pathname.startsWith(RELAY_PATH_PREFIX)) relay.upgrade(pathname, request, socket, head);
    else if (pathname.startsWith(STREAM_PATH_PREFIX)) stream.upgrade(pathname, request, socket, head);
    else media(pathname, request, socket, head);
  };
}

/** The settings of a stream call, read when the call opens. An error names the setting or the variable, never its value. */
function streamSettings(config: CallsConfig, env: NodeJS.ProcessEnv): { voiceId: string; fishKey: string; deepgramKey: string } {
  const voiceId = config.fishVoiceId ?? '';
  if (voiceId === '') throw new Error('stream: calls.json fishVoiceId is not set');
  return { voiceId, fishKey: streamKey(env, 'OMC_FISH_API_KEY'), deepgramKey: streamKey(env, 'OMC_DEEPGRAM_API_KEY') };
}

function streamKey(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name] ?? '';
  if (value === '') throw new Error(`stream: ${name} is not set in the environment`);
  return value;
}

async function herdrDeliver(pane: string, text: string): Promise<void> {
  await herdrSendPrompt(pane, text);
}

/** The longest instructions file that is read. A longer one fails the call start. */
const FAST_INSTRUCTIONS_MAX_BYTES = 16 * 1024;

/**
 * With fastInstructionsFile set, each fast call start reads the file and passes its text to the start. Without the key the start
 * is passed on as it is.
 */
function withFastInstructions(config: CallsConfig, start: StartFastAgent): StartFastAgent {
  const file = config.fastInstructionsFile;
  if (file === undefined) return start;
  return async (options) => {
    let instructions: string;
    try {
      instructions = readFastInstructions(file);
    } catch (error) {
      // Without claude there is no agent, so a call whose instructions cannot be read is refused, as a call without claude is.
      if (findOnPath('claude') === null) {
        throw Object.assign(new Error(`${reason(error)}; claude is not on the PATH`), { code: 'ENOENT', syscall: 'spawn claude' });
      }
      throw error;
    }
    return start({ ...options, instructions });
  };
}

/** Reads the owner's instructions file. Its text is never put in an error: only the key, the path and the reason are. */
function readFastInstructions(file: string): string {
  const named = `calls.json fastInstructionsFile ${file}`;
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(file);
  } catch (error) {
    throw new Error(`${named} cannot be read: ${errorCode(error)}`);
  }
  // A directory cannot be read as text, and a FIFO or a device would block the read.
  if (!stats.isFile()) throw new Error(`${named} is not a regular file`);
  if (stats.size > FAST_INSTRUCTIONS_MAX_BYTES) throw new Error(`${named} is larger than 16 KB`);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`${named} cannot be read: ${errorCode(error)}`);
  }
  if (text.trim() === '') throw new Error(`${named} is empty`);
  return text;
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'read failed';
}

function requiredSecret(env: NodeJS.ProcessEnv, name: string, provider: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new Error(`${provider} is not configured: set ${name} in the environment`);
  return value;
}

function requiredAccount(config: CallsConfig, provider: string): string {
  if (config.accountId === undefined) throw new Error(`calls.json accountId is required for provider ${provider}`);
  return config.accountId;
}

function requiredFrom(config: CallsConfig, provider: string): string {
  if (config.from === undefined) throw new Error(`calls.json from is required for provider ${provider}`);
  return config.from;
}

function buildProvider(config: CallsConfig, env: NodeJS.ProcessEnv): CallProvider {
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
        voice: config.voice,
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

function realtimeSettings(config: CallsConfig, env: NodeJS.ProcessEnv, connect: RealtimeSettings['connect']): RealtimeSettings {
  return {
    apiKey: env.OMC_VOICE_REALTIME_API_KEY ?? '',
    model: config.realtimeModel,
    consultModel: config.consultModel,
    connect,
  };
}

/** The provider webhooks of the configured provider. Each one checks its own signature, so none needs the bearer token. */
function webhookRoutes(
  config: CallsConfig,
  env: NodeJS.ProcessEnv,
  manager: CallManager,
  ownerCallback: OwnerCallback | undefined,
): IngressRoute[] {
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
          handle: (body, request) =>
            handleTwilioWebhook(
              {
                manager,
                authToken,
                publicBaseUrl,
                language: config.language,
                voice: config.voice,
                transcriptionProvider: config.fastTranscriptionProvider,
                ownerCallback,
              },
              request,
              body as Record<string, string>,
            ),
        },
      ];
    }
    case 'telnyx': {
      const publicKey = config.telnyxPublicKey;
      if (publicKey === undefined) throw new Error('calls.json telnyxPublicKey is required for provider telnyx');
      return [
        {
          method: 'POST',
          path: '/voice/telnyx',
          auth: 'signature',
          body: 'raw',
          handle: (body, request) =>
            handleTelnyxWebhook({ manager, publicKey, language: config.language }, request, body as string),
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
          handle: (body, request) =>
            handlePlivoWebhook({ manager, authToken, publicBaseUrl, language: config.language }, request, body as Record<string, string>),
        },
      ];
    }
  }
}

/** Whether the realtime voice key is set. A realtime call is refused without it. */
export function realtimeKeyConfigured(env: NodeJS.ProcessEnv): boolean {
  return (env.OMC_VOICE_REALTIME_API_KEY ?? '') !== '';
}
