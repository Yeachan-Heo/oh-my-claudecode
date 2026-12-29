/**
 * `omc voice serve`: the voice receiver on its own, so the owner callback answers while no session has voice_call open.
 * It starts the receiver on 127.0.0.1 at the port of calls.json and stays up until SIGINT or SIGTERM. Then it closes the
 * runtime: a waiting owner callback is cancelled, and one being placed is hung up. It refuses to start without
 * OMC_VOICE_CALL=1, without ownerNumber in calls.json, or when the port is taken. Numbers never go to the output.
 */
import { Command } from 'commander';
import { secretsEnvironment } from '../../notifications/secrets-helper.js';
import { readCallsConfig, voiceCallEnabled } from '../../voice/calls/config.js';
import { createVoiceRuntime } from '../../voice/calls/runtime.js';
/** The secrets helper has no timeout here, as in the voice_call tool: this process lives until it is stopped. */
const HELPER_BUDGET_MS = Number.POSITIVE_INFINITY;
export function voiceCommand(options = {}) {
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
async function serveVoice(options) {
    const env = options.env ?? process.env;
    if (!voiceCallEnabled(env)) {
        console.error('omc voice serve is off: set OMC_VOICE_CALL=1');
        return 1;
    }
    let config;
    try {
        config = (options.readConfig ?? readCallsConfig)();
    }
    catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 1;
    }
    if (config.ownerNumber === undefined) {
        console.error('omc voice serve needs ownerNumber in calls.json: there is no owner to call back');
        return 1;
    }
    let runtime;
    try {
        runtime = options.createRuntime?.(config) ?? createVoiceRuntime({ config, env: secretsEnvironment(HELPER_BUDGET_MS) });
        await runtime.ensureReceiver();
    }
    catch (error) {
        await runtime?.close().catch(() => undefined);
        const code = error.code;
        console.error(code === 'EADDRINUSE'
            ? `omc voice serve: port ${config.port} on 127.0.0.1 is already in use`
            : `omc voice serve: cannot start: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
    }
    console.log(`omc voice serve: listening on 127.0.0.1:${config.port}`);
    const stoppable = runtime;
    await new Promise((resolve) => {
        const stop = () => {
            stoppable.close().then(() => resolve(), () => resolve());
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
    });
    return 0;
}
