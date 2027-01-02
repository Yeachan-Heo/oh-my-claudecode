/**
 * `omc voice serve`: the voice receiver on its own, so the owner callback answers while no session has voice_call open.
 * It starts the receiver on 127.0.0.1 at the port of calls.json and stays up until SIGINT or SIGTERM. Then it closes the
 * runtime: a waiting owner callback is cancelled, and one being placed is hung up. It refuses to start without
 * OMC_VOICE_CALL=1, with the mock provider, without ownerNumber in calls.json, or when the port is taken. Numbers never go to the output.
 *
 * With OMC_PHONE=1 and phone.missedCall on, the command serves only the phone's missed call: the receiver of the phone's
 * port, which calls the owner back through the phone's session. That receiver needs the Twilio auth token in the environment
 * or the secrets helper, or in the phone's secrets.env when the environment has none. It never prints it.
 */
import { Command } from 'commander';
import { placeCall } from '../../phone/call.js';
import { phoneEnabled, readPhoneConfig, type PhoneConfig } from '../../phone/config.js';
import { bridgeAccess } from '../../phone/drivers/bridge-access.js';
import { createClaudeDriver } from '../../phone/drivers/claude.js';
import { startMissedCallReceiver, type MissedCallServer } from '../../phone/missed-call.js';
import { readSecrets } from '../../phone/secrets.js';
import { secretsEnvironment } from '../../notifications/secrets-helper.js';
import { readCallsConfig, voiceCallEnabled, type CallsConfig } from '../../voice/calls/config.js';
import { createVoiceRuntime, type VoiceRuntime } from '../../voice/calls/runtime.js';

/** The secrets helper has no timeout here, as in the voice_call tool: this process lives until it is stopped. */
const HELPER_BUDGET_MS = Number.POSITIVE_INFINITY;

export interface VoiceServeOptions {
  /** Environment the switch reads; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Reads calls.json; defaults to readCallsConfig(). */
  readConfig?: () => CallsConfig;
  /** Builds the runtime; defaults to createVoiceRuntime with the secrets of the environment. */
  createRuntime?: (config: CallsConfig) => VoiceRuntime;
  /** Reads the phone settings of the missed call; defaults to readPhoneConfig(). */
  readPhoneConfig?: () => PhoneConfig;
  /** The environment of the provider secrets; defaults to the secrets helper's environment. */
  secrets?: () => NodeJS.ProcessEnv;
  /** Reads the phone's secrets.env, the fallback for the Twilio token; defaults to readSecrets(). */
  keysFile?: () => Record<string, string>;
  /** Starts the missed-call receiver; defaults to startMissedCallReceiver with the phone's session. */
  startMissedCall?: (config: PhoneConfig, authToken: string) => Promise<MissedCallServer>;
}

export function voiceCommand(options: VoiceServeOptions = {}): Command {
  const cmd = new Command('voice');
  cmd.description('Voice calls outside a session (serve)');

  cmd
    .command('serve')
    .description('Serve the voice receiver on the port of calls.json until interrupted; needs OMC_VOICE_CALL=1 and ownerNumber')
    .action(async () => {
      process.exitCode = await serveVoice(options);
    });

  return cmd;
}

async function serveVoice(options: VoiceServeOptions): Promise<number> {
  const env = options.env ?? process.env;
  if (voiceCallEnabled(env)) return serveCalls(options);
  if (phoneEnabled(env)) return serveMissedCalls(options);
  console.error('omc voice serve is off: set OMC_VOICE_CALL=1, or OMC_PHONE=1 with the phone missed call on');
  return 1;
}

async function serveCalls(options: VoiceServeOptions): Promise<number> {
  let config: CallsConfig;
  try {
    config = (options.readConfig ?? readCallsConfig)();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (config.provider === 'mock') {
    console.error('omc voice serve: the mock provider does not open a port; set provider to twilio in calls.json');
    return 1;
  }
  const ownerNumber = config.ownerNumber;
  if (ownerNumber === undefined) {
    console.error('omc voice serve needs ownerNumber in calls.json: there is no owner to call back');
    return 1;
  }

  let runtime: VoiceRuntime | undefined;
  try {
    runtime = options.createRuntime?.(config) ?? createVoiceRuntime({ config, env: secretsEnvironment(HELPER_BUDGET_MS) });
    await runtime.ensureReceiver();
  } catch (error) {
    await runtime?.close().catch(() => undefined);
    const code = (error as NodeJS.ErrnoException).code;
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      code === 'EADDRINUSE'
        ? `omc voice serve: port ${config.port} on 127.0.0.1 is already in use`
        : `omc voice serve: cannot start: ${reason.split(ownerNumber).join('[owner number]')}`,
    );
    return 1;
  }

  console.log(`omc voice serve: listening on 127.0.0.1:${config.port}`);
  const stoppable = runtime;
  await waitForStop(() => stoppable.close());
  return 0;
}

async function serveMissedCalls(options: VoiceServeOptions): Promise<number> {
  let config: PhoneConfig;
  try {
    config = (options.readPhoneConfig ?? readPhoneConfig)();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (!config.missedCall) {
    console.error('omc voice serve is off: the phone missed call is off; run omc phone missed-call on');
    return 1;
  }
  let authToken: string;
  try {
    authToken = twilioAuthToken(options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (authToken === '') {
    console.error('omc voice serve needs OMC_TWILIO_AUTH_TOKEN: set it in the environment, in the secrets helper, or in secrets.env');
    return 1;
  }

  let server: MissedCallServer;
  try {
    server = await (options.startMissedCall ?? defaultMissedCall)(config, authToken);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      code === 'EADDRINUSE'
        ? `omc voice serve: port ${config.missedCallPort} on 127.0.0.1 is already in use`
        : `omc voice serve: cannot start: ${reason.split(authToken).join('[token]')}`,
    );
    return 1;
  }

  console.log(`omc voice serve: listening on 127.0.0.1:${server.port}`);
  const stoppable = server;
  await waitForStop(() => stoppable.close());
  return 0;
}

/** The missed-call receiver with the phone's session: each accepted callback starts a call from the session driver. */
function defaultMissedCall(config: PhoneConfig, authToken: string): Promise<MissedCallServer> {
  const driver = createClaudeDriver({ starter: 'claude', access: bridgeAccess });
  return startMissedCallReceiver({ config, authToken, place: () => placeCall(driver, { source: 'missed-call' }) });
}

function defaultSecrets(): NodeJS.ProcessEnv {
  return secretsEnvironment(HELPER_BUDGET_MS);
}

/** The Twilio auth token: the environment first, then secrets.env of the phone. Empty when neither has it. */
function twilioAuthToken(options: VoiceServeOptions): string {
  const fromEnvironment = (options.secrets ?? defaultSecrets)().OMC_TWILIO_AUTH_TOKEN;
  if (fromEnvironment) return fromEnvironment;
  return (options.keysFile ?? readSecrets)().OMC_TWILIO_AUTH_TOKEN ?? '';
}

/** Resolves once SIGINT or SIGTERM arrives and `close` has finished, whether it succeeded or not. */
function waitForStop(close: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolve) => {
    const stop = (): void => {
      close().then(
        () => resolve(),
        () => resolve(),
      );
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
