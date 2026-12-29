/**
 * `omc infer`: one-shot inference from the terminal. Each call prints one JSON envelope with --json and sets the exit
 * code: 0 ok, 1 failed, 2 usage or unavailable, 130 interrupted. The command is off unless OMC_INFER=1. Every capability
 * reuses the module it names: the provider CLIs of scripts/lib/provider-args.mjs (read-only), the media jobs, the image
 * and speech tools and the embedding client. It never talks to a Gateway and never searches the web.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, copyFileSync, createReadStream, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getOmcRoot, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { readSemanticConfig } from '../../features/semantic-index/config.js';
import { embedTexts } from '../../features/semantic-index/embedder.js';
import { loadImageConfig } from '../../tools/image/config.js';
import { generateImageTool } from '../../tools/image/tool.js';
import { TTS_PROVIDERS, ttsChain } from '../../tools/tts/chain.js';
import { openAiSpeechConfig } from '../../tools/tts/config.js';
import { xaiApiKey } from '../../tools/tts/providers/xai.js';
import { lettaSettings } from '../../../scripts/lib/letta-client.mjs';
import { ttsTool } from '../../tools/tts/tool.js';
import { failLostJob, startGeneration } from '../../tools/media/tool.js';
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { TERMINAL_STATES, readJob, updateJob, } from '../../../scripts/lib/media-jobs.mjs';
import { ADAPTERS, PROVIDER_NAMES, readMediaConfig } from '../../../scripts/lib/media-providers.mjs';
import { PROVIDER_BINARIES, buildProviderArgs, buildProviderEnv } from '../../../scripts/lib/provider-args.mjs';
/** A prompt is at most 1 MiB of UTF-8. */
const PROMPT_LIMIT_BYTES = 1024 * 1024;
const MODEL_TIMEOUT_MS = 300_000;
const MEDIA_WAIT_MS = 1_800_000;
const MEDIA_POLL_MS = 500;
const OUTPUT_LIMIT_BYTES = 10 * 1024 * 1024;
const ERROR_EXCERPT_CHARS = 300;
const MAX_DURATION_SECONDS = 7200;
const MAX_RESOLUTION_CHARS = 32;
const MAX_ASPECT_RATIO_CHARS = 16;
/** The provider CLIs that run read-only: claude without its tools, codex in its read-only sandbox, gemini in plan mode. */
const MODEL_PROVIDERS = ['claude', 'codex', 'gemini'];
const MODEL_FLAGS = { claude: '--model', codex: '-m', gemini: '-m' };
const EXIT_CODES = {
    interrupted: 130,
    disabled: 2,
    usage: 2,
    prompt_too_large: 2,
    unavailable: 2,
    not_found: 2,
};
class InferError extends Error {
    code;
    attempts = [];
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
function usage(message) {
    return new InferError('usage', message);
}
function promptTooLarge() {
    return new InferError('prompt_too_large', 'the prompt is over 1 MiB (1048576 bytes of UTF-8)');
}
function excerpt(text) {
    return text.trim().slice(0, ERROR_EXCERPT_CHARS);
}
function textOf(output) {
    if (output.type === 'text')
        return output.text;
    if (output.type === 'json')
        return JSON.stringify(output.value);
    return output.path;
}
/** Runs one capability: the switch, the work, then one envelope on stdout (--json) or the text outputs. */
async function perform(capability, json, work) {
    const started = Date.now();
    let envelope;
    try {
        if (process.env.OMC_INFER !== '1')
            throw new InferError('disabled', 'omc infer is off: set OMC_INFER=1 to enable it');
        const done = await work();
        envelope = {
            ok: true,
            capability,
            transport: 'local',
            provider: done.provider ?? null,
            model: done.model ?? null,
            usage: { bytes: done.bytes ?? null, durationMs: Date.now() - started, tokens: null },
            attempts: done.attempts ?? [],
            outputs: done.outputs,
        };
    }
    catch (error) {
        const failure = error instanceof InferError ? error : new InferError('failed', messageOf(error));
        process.exitCode = EXIT_CODES[failure.code] ?? 1;
        envelope = {
            ok: false,
            capability,
            transport: 'local',
            provider: null,
            model: null,
            usage: { bytes: null, durationMs: Date.now() - started, tokens: null },
            attempts: failure.attempts,
            outputs: [],
            error: { code: failure.code, message: failure.message },
        };
    }
    if (json)
        console.log(JSON.stringify(envelope));
    else if (envelope.ok)
        for (const output of envelope.outputs)
            console.log(textOf(output));
    else
        console.error(`omc infer: ${envelope.error?.message ?? 'failed'}`);
}
/**
 * Runs `work` with a SIGINT listener. The signal rejects `interrupted` with code interrupted, so the work can stop, and
 * the listener is removed when the work settles.
 */
function interruptible(work) {
    let stop = () => undefined;
    const interrupted = new Promise((_, reject) => {
        stop = reject;
    });
    interrupted.catch(() => undefined);
    const onSigint = () => stop(new InferError('interrupted', 'interrupted by SIGINT'));
    process.once('SIGINT', onSigint);
    return work(interrupted).finally(() => {
        process.off('SIGINT', onSigint);
    });
}
function sleep(ms) {
    return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
/** Writes through a temporary file in the target directory, then renames it: a reader never sees half a file. */
function writeAtomic(dest, write) {
    mkdirSync(dirname(dest), { recursive: true });
    const temp = `${dest}.${process.pid}.${randomUUID()}.tmp`;
    try {
        write(temp);
        renameSync(temp, dest);
    }
    catch (error) {
        rmSync(temp, { force: true });
        throw error;
    }
}
function positiveInt(raw, flag, max = Number.MAX_SAFE_INTEGER) {
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
        throw usage(`${flag} must be a whole number from 1 to ${max}`);
    }
    return value;
}
function boundedText(raw, flag, max) {
    if (raw.trim() === '' || raw.length > max)
        throw usage(`${flag} must be 1 to ${max} characters`);
    return raw.trim();
}
/** The prompt from exactly one of --prompt, --prompt-file and --prompt-stdin, within the 1 MiB limit. */
async function readPrompt(options) {
    const given = [options.prompt !== undefined, options.promptFile !== undefined, options.promptStdin === true];
    if (given.filter(Boolean).length !== 1)
        throw usage('give exactly one of --prompt, --prompt-file or --prompt-stdin');
    let text;
    if (options.prompt !== undefined) {
        if (Buffer.byteLength(options.prompt, 'utf8') > PROMPT_LIMIT_BYTES)
            throw promptTooLarge();
        text = options.prompt;
    }
    else if (options.promptFile !== undefined) {
        try {
            statSync(options.promptFile);
        }
        catch {
            throw usage(`--prompt-file cannot be read: ${options.promptFile}`);
        }
        text = await readCapped(createReadStream(options.promptFile));
    }
    else {
        text = await readCapped(process.stdin);
    }
    if (text.trim() === '')
        throw usage('the prompt is empty');
    return text;
}
async function readCapped(stream) {
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > PROMPT_LIMIT_BYTES)
            throw promptTooLarge();
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
}
/** True when `name` is on PATH as an executable file. */
function onPath(name) {
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
        if (dir === '')
            continue;
        try {
            accessSync(join(dir, name), fsConstants.X_OK);
            return true;
        }
        catch {
            // Not in this directory; try the next one.
        }
    }
    return false;
}
function isModelProvider(name) {
    return MODEL_PROVIDERS.includes(name);
}
function modelProviders() {
    return MODEL_PROVIDERS.map((name) => ({
        name,
        binary: PROVIDER_BINARIES[name],
        onPath: onPath(PROVIDER_BINARIES[name]),
        // Only claude may run while the external LLM policy is on, as in omc ask.
        allowed: name === 'claude' || !isExternalLLMDisabled(),
    }));
}
/** The provider and model of a call: --provider, or the provider part of --model provider/model. */
function modelTarget(options) {
    let provider = options.provider;
    let model;
    if (options.model !== undefined) {
        const slash = options.model.indexOf('/');
        if (slash <= 0 || slash === options.model.length - 1) {
            throw usage('--model takes provider/model, for example codex/gpt-5');
        }
        const named = options.model.slice(0, slash);
        model = options.model.slice(slash + 1);
        if (provider !== undefined && provider !== named)
            throw usage(`--provider ${provider} does not match --model ${options.model}`);
        provider = named;
    }
    if (provider === undefined)
        throw usage('give --provider, or --model provider/model');
    if (!isModelProvider(provider)) {
        throw usage(`provider "${provider}" is not supported by model run: use one of ${MODEL_PROVIDERS.join(', ')}`);
    }
    return { provider, model };
}
/** The arguments of one read-only call. The prompt always comes on stdin, so its size is not limited by argv. */
function modelArgs(target) {
    const args = buildProviderArgs(target.provider, '', { pipePromptViaStdin: true, readOnly: target.provider !== 'claude' });
    // Claude runs without tools, MCP servers, settings, hooks, slash commands or session history: the answer comes from the prompt alone.
    if (target.provider === 'claude') {
        args.push('--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--disable-slash-commands');
    }
    if (target.model !== undefined)
        args.push(MODEL_FLAGS[target.provider], target.model);
    return args;
}
/** Starts the provider CLI, sends the prompt and resolves with its stdout. A SIGINT or a timeout kills it. */
function callProvider(target, prompt, timeoutMs, interrupted) {
    const binary = PROVIDER_BINARIES[target.provider];
    return new Promise((resolveCall, rejectCall) => {
        // Claude runs in an empty directory, so the CLAUDE.md files of the caller's project are not read. It is removed when the call ends.
        const cwd = target.provider === 'claude' ? mkdtempSync(join(tmpdir(), 'omc-infer-')) : undefined;
        const child = spawn(binary, modelArgs(target), {
            cwd,
            env: target.provider === 'claude' ? { ...buildProviderEnv('claude'), DISABLE_OMC: '1' } : buildProviderEnv(target.provider),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        // Chunks are kept as bytes and decoded once: a multi-byte character can be split between two chunks.
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        const finish = (action) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            action();
            if (cwd !== undefined) {
                // The directory is empty: when it cannot be removed yet, only an empty temporary directory is left behind.
                try {
                    rmSync(cwd, { recursive: true, force: true });
                }
                catch {
                    // Left for the operating system to clean up.
                }
            }
        };
        // A helper process of the provider can inherit the pipes and outlive it: drop ours so the call does not wait for it.
        const kill = () => {
            child.kill('SIGKILL');
            child.stdout.destroy();
            child.stderr.destroy();
        };
        const timer = setTimeout(() => {
            finish(() => {
                kill();
                rejectCall(new InferError('timeout', `${binary} did not answer within ${timeoutMs} ms`));
            });
        }, timeoutMs);
        interrupted.catch((error) => finish(() => {
            kill();
            rejectCall(error);
        }));
        child.stdout.on('data', (chunk) => {
            stdoutBytes += chunk.length;
            // An answer over the limit is an error, never a cut text reported as success.
            if (stdoutBytes > OUTPUT_LIMIT_BYTES) {
                finish(() => {
                    kill();
                    rejectCall(new InferError('output_too_large', `${binary} printed more than ${OUTPUT_LIMIT_BYTES} bytes`));
                });
                return;
            }
            stdoutChunks.push(chunk);
        });
        child.stderr.on('data', (chunk) => {
            if (stderrBytes < ERROR_EXCERPT_CHARS) {
                stderrChunks.push(chunk);
                stderrBytes += chunk.length;
            }
        });
        child.stdin.on('error', () => undefined);
        child.on('error', (error) => finish(() => rejectCall(error.code === 'ENOENT'
            ? new InferError('unavailable', `${binary} is not on PATH`)
            : new InferError('failed', `${binary} could not start: ${error.message}`))));
        child.on('close', (code) => finish(() => code === 0
            ? resolveCall(Buffer.concat(stdoutChunks).toString('utf8'))
            : rejectCall(new InferError('provider_failed', `${binary} exited with code ${code}: ${excerpt(Buffer.concat(stderrChunks).toString('utf8'))}`))));
        child.stdin.end(prompt);
    });
}
async function runModel(options) {
    const target = modelTarget(options);
    if (target.provider !== 'claude' && isExternalLLMDisabled()) {
        throw new InferError('external_llm_disabled', `External LLM provider "${target.provider}" is blocked by security policy (disableExternalLLM). ` +
            'Only "claude" is allowed in the current security configuration.');
    }
    const prompt = await readPrompt(options);
    const timeoutMs = options.timeoutMs === undefined ? MODEL_TIMEOUT_MS : positiveInt(options.timeoutMs, '--timeout-ms');
    const startedAt = Date.now();
    let text;
    try {
        text = (await interruptible((interrupted) => callProvider(target, prompt, timeoutMs, interrupted))).trim();
        if (text === '')
            throw new InferError('provider_failed', `${target.provider} returned no text`);
    }
    catch (error) {
        const failure = error instanceof InferError ? error : new InferError('failed', messageOf(error));
        failure.attempts = [{ provider: target.provider, status: 'failed', durationMs: Date.now() - startedAt, error: failure.code }];
        throw failure;
    }
    const attempts = [{ provider: target.provider, status: 'succeeded', durationMs: Date.now() - startedAt }];
    const answer = `${text}\n`;
    if (options.output === undefined) {
        return { outputs: [{ type: 'text', text }], provider: target.provider, model: target.model, attempts, bytes: Buffer.byteLength(answer) };
    }
    const path = resolve(options.output);
    writeAtomic(path, (temp) => writeFileSync(temp, answer));
    return {
        outputs: [{ type: 'text', text, path }],
        provider: target.provider,
        model: target.model,
        attempts,
        bytes: Buffer.byteLength(answer),
    };
}
function mediaOptions(flags) {
    const options = {};
    if (flags.duration !== undefined)
        options.duration = positiveInt(flags.duration, '--duration', MAX_DURATION_SECONDS);
    if (flags.resolution !== undefined)
        options.resolution = boundedText(flags.resolution, '--resolution', MAX_RESOLUTION_CHARS);
    if (flags.aspectRatio !== undefined)
        options.aspectRatio = boundedText(flags.aspectRatio, '--aspect-ratio', MAX_ASPECT_RATIO_CHARS);
    return options;
}
/** The result of a finished job is delivered once it is read here, as the media tool does, so no notice repeats it. */
function markDelivered(omcRoot, job) {
    return job.delivered ? job : (updateJob(omcRoot, job.id, { delivered: true }) ?? job);
}
/** A too_large job has a paid output that was not saved: its location and the limit it went over, as the media tool shows it. */
function oversizedNote(job) {
    if (!job.oversized)
        return '';
    return `; the paid output at ${job.oversized.location} is over the ${job.oversized.limitBytes}-byte limit (media.maxMb)`;
}
function mediaView(job) {
    return {
        job_id: job.id,
        kind: job.kind,
        status: job.status,
        provider: job.provider,
        outputPath: job.outputPath,
        error: job.error,
        oversized: job.oversized ?? null,
        attempts: job.attempts.map(({ provider, status, error }) => ({ provider, status, error })),
    };
}
/** Polls the job file until the job is finished. The worker runs detached, so a SIGINT only stops the wait. */
async function waitForJob(omcRoot, kind, id, timeoutMs, interrupted) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const found = readJob(omcRoot, id);
        if (!found)
            throw new InferError('not_found', `the ${kind} job ${id} has disappeared`);
        const job = failLostJob(omcRoot, kind, found);
        if (TERMINAL_STATES.includes(job.status))
            return job;
        if (Date.now() >= deadline) {
            throw new InferError('timeout', `the ${kind} job ${id} is still running; read it with: omc infer ${kind} status --job-id ${id}`);
        }
        await Promise.race([sleep(MEDIA_POLL_MS), interrupted]);
    }
}
async function generateMedia(kind, flags) {
    if (flags.provider !== undefined && !PROVIDER_NAMES.includes(flags.provider)) {
        throw usage(`--provider must be one of ${PROVIDER_NAMES.join(', ')}`);
    }
    const prompt = await readPrompt(flags);
    const options = mediaOptions(flags);
    const timeoutMs = flags.timeoutMs === undefined ? MEDIA_WAIT_MS : positiveInt(flags.timeoutMs, '--timeout-ms');
    const omcRoot = getOmcRoot(validateWorkingDirectory());
    const started = startGeneration(omcRoot, kind, prompt, flags.provider, options);
    if ('error' in started) {
        const code = started.error.code === 'no_provider' ? 'unavailable' : started.error.code === 'config_error' ? 'failed' : started.error.code;
        throw new InferError(code, started.error.message);
    }
    const job = markDelivered(omcRoot, await interruptible((interrupted) => waitForJob(omcRoot, kind, started.job.id, timeoutMs, interrupted)));
    if (job.status !== 'succeeded' || job.outputPath === null) {
        throw new InferError('failed', `the ${kind} job ${job.id} failed: ${job.error ?? 'no output'}${oversizedNote(job)}`);
    }
    const outputs = [{ type: 'json', value: mediaView(job) }];
    const bytes = statSync(job.outputPath).size;
    if (flags.output !== undefined) {
        const path = resolve(flags.output);
        writeAtomic(path, (temp) => copyFileSync(job.outputPath, temp));
        outputs.push({ type: 'file', path });
    }
    return { outputs, provider: job.provider ?? undefined, bytes };
}
function mediaStatus(kind) {
    let config;
    try {
        config = readMediaConfig();
    }
    catch (error) {
        return { available: false, providers: [], error: messageOf(error) };
    }
    const providers = PROVIDER_NAMES.map((name) => ({ name, available: ADAPTERS[name].available(kind, config, process.env) }));
    return { available: providers.some((provider) => provider.available), providers };
}
function imageStatus() {
    try {
        return { available: true, provider: loadImageConfig().provider };
    }
    catch (error) {
        return { available: false, provider: null, error: messageOf(error) };
    }
}
/** True when the speech candidate can be called: its settings are present. */
function speechReady(name) {
    try {
        if (name === 'openai')
            openAiSpeechConfig();
        else if (name === 'letta')
            lettaSettings();
        else
            xaiApiKey();
        return true;
    }
    catch {
        return false;
    }
}
function speechCandidates() {
    return ttsChain().filter(speechReady);
}
function ttsStatus() {
    try {
        const chain = ttsChain();
        const providers = TTS_PROVIDERS.map((name) => ({ name, inChain: chain.includes(name), ready: speechReady(name) }));
        return { available: speechCandidates().length > 0, providers };
    }
    catch (error) {
        return { available: false, providers: [], error: messageOf(error) };
    }
}
function readSemanticOrUndefined() {
    try {
        return readSemanticConfig();
    }
    catch {
        return undefined;
    }
}
function embeddingStatus() {
    try {
        return { available: true, provider: readSemanticConfig().provider };
    }
    catch (error) {
        return { available: false, provider: null, error: messageOf(error) };
    }
}
/** Every capability, with whether its settings are present. Reading it never starts a request. */
function capabilities() {
    const models = modelProviders();
    return {
        model: { available: models.some((entry) => entry.onPath && entry.allowed), providers: models },
        video: mediaStatus('video'),
        music: mediaStatus('music'),
        image: imageStatus(),
        tts: ttsStatus(),
        embedding: embeddingStatus(),
    };
}
async function generateImage(flags) {
    const prompt = await readPrompt(flags);
    let provider;
    let model;
    try {
        ({ provider, model } = loadImageConfig());
    }
    catch (error) {
        throw new InferError('unavailable', messageOf(error));
    }
    if (isExternalLLMDisabled()) {
        throw new InferError('external_llm_disabled', 'image generation is refused: disableExternalLLM is set in the security configuration.');
    }
    const result = await generateImageTool.handler({
        subject: prompt,
        ...(flags.file.length > 0 ? { input_images: flags.file.map((file) => resolve(file)) } : {}),
    });
    const text = result.content.map((part) => part.text).join('\n');
    if (result.isError)
        throw new InferError('failed', text);
    return { outputs: [{ type: 'text', text }], provider, model };
}
async function convertSpeech(flags) {
    const text = await readPrompt(flags);
    if (isExternalLLMDisabled()) {
        throw new InferError('external_llm_disabled', 'speech conversion is refused: disableExternalLLM is set in the security configuration.');
    }
    if (speechCandidates().length === 0) {
        throw new InferError('unavailable', 'no speech provider is ready: set OMC_TTS_API_KEY or XAI_API_KEY, or LETTA_BASE_URL and LETTA_API_KEY for letta');
    }
    const result = await ttsTool.handler({ text, output_path: resolve(flags.output), voice_id: flags.voiceId, persona: flags.persona });
    const message = result.content.map((part) => part.text).join('\n');
    if (result.isError)
        throw new InferError('failed', message);
    return { outputs: [{ type: 'text', text: message }] };
}
async function createEmbedding(flags) {
    const text = await readPrompt(flags);
    let config;
    try {
        config = readSemanticConfig();
    }
    catch (error) {
        throw new InferError('unavailable', messageOf(error));
    }
    if (isExternalLLMDisabled() && !isLoopbackJevEndpoint(config.baseUrl)) {
        throw new InferError('external_llm_disabled', 'embedding is refused: disableExternalLLM is set and the endpoint is not local');
    }
    const [vector] = await embedTexts(config, [text]);
    return {
        outputs: [{ type: 'json', value: { dimensions: vector.length, vector } }],
        provider: config.provider,
        model: config.model,
        bytes: null,
    };
}
function addPromptOptions(command) {
    return command
        .option('--prompt <text>', 'the prompt text')
        .option('--prompt-file <path>', 'read the prompt from a UTF-8 file')
        .option('--prompt-stdin', 'read the prompt from stdin, up to 1 MiB')
        .option('--json', 'print the JSON envelope');
}
function registerMedia(infer, kind) {
    const media = infer.command(kind).description(`${kind} generation as background jobs, with status and provider listing`);
    const generate = media
        .command('generate')
        .description(`Start a ${kind} job and wait until it finishes`)
        .option('--provider <name>', `provider to try first: ${PROVIDER_NAMES.join(' or ')}`)
        .option('--timeout-ms <ms>', 'how long to wait for the job')
        .option('--output <path>', 'copy the finished file to this path');
    if (kind === 'video') {
        generate
            .option('--duration <seconds>', `video length in seconds, up to ${MAX_DURATION_SECONDS}`)
            .option('--resolution <value>', 'output resolution, for example 720p')
            .option('--aspect-ratio <value>', 'aspect ratio, for example 16:9');
    }
    else {
        generate.option('--duration <seconds>', `music length in seconds, up to ${MAX_DURATION_SECONDS}`);
    }
    addPromptOptions(generate).action((flags) => perform(`${kind}.generate`, flags.json, () => generateMedia(kind, flags)));
    media
        .command('status')
        .description('Read one job by its job_id')
        .requiredOption('--job-id <id>', 'the job_id that generate printed')
        .option('--json', 'print the JSON envelope')
        .action((flags) => perform(`${kind}.status`, flags.json, async () => {
        const omcRoot = getOmcRoot(validateWorkingDirectory());
        const found = readJob(omcRoot, flags.jobId);
        if (!found || found.kind !== kind)
            throw new InferError('not_found', `no ${kind} job has this job_id`);
        const job = failLostJob(omcRoot, kind, found);
        const current = TERMINAL_STATES.includes(job.status) ? markDelivered(omcRoot, job) : job;
        return { outputs: [{ type: 'json', value: mediaView(current) }] };
    }));
    media
        .command('providers')
        .description('List the providers and whether each one is configured')
        .option('--json', 'print the JSON envelope')
        .action((flags) => perform(`${kind}.providers`, flags.json, async () => {
        const status = mediaStatus(kind);
        if (status.error !== undefined)
            throw new InferError('failed', status.error);
        return { outputs: [{ type: 'json', value: status.providers }] };
    }));
}
export function registerInferCommand(program) {
    const infer = program
        .command('infer')
        .description('One-shot inference from the terminal with one JSON envelope per call (off unless OMC_INFER=1)');
    const model = infer.command('model').description('Read-only provider CLIs: claude, codex, gemini');
    addPromptOptions(model
        .command('run')
        .description('Send one prompt to a provider CLI and print its answer (POSIX only: a Windows .cmd shim is not found or started)')
        .option('--provider <name>', `${MODEL_PROVIDERS.join(', ')}`)
        .option('--model <provider/model>', 'model of the provider, for example codex/gpt-5')
        .option('--timeout-ms <ms>', 'how long the provider may take')
        .option('--output <path>', 'write the answer to this file, atomically')).action((flags) => perform('model.run', flags.json, () => runModel(flags)));
    model
        .command('providers')
        .description('List the supported provider CLIs, whether each is on PATH, and whether policy allows it')
        .option('--json', 'print the JSON envelope')
        .action((flags) => perform('model.providers', flags.json, async () => ({ outputs: [{ type: 'json', value: modelProviders() }] })));
    model
        .command('list')
        .description('List the provider CLIs that can run now')
        .option('--json', 'print the JSON envelope')
        .action((flags) => perform('model.list', flags.json, async () => ({
        outputs: [
            {
                type: 'json',
                value: modelProviders()
                    .filter((entry) => entry.onPath && entry.allowed)
                    .map(({ name, binary }) => ({ name, binary })),
            },
        ],
    })));
    registerMedia(infer, 'video');
    registerMedia(infer, 'music');
    const image = infer.command('image').description('Image generation through OMC_IMAGE_PROVIDER');
    addPromptOptions(image
        .command('generate')
        .description('Generate an image from a prompt, or edit the --file images')
        .option('--file <path>', 'an input image to edit (repeatable)', (value, previous) => [...previous, value], [])).action((flags) => perform('image.generate', flags.json, () => generateImage(flags)));
    const tts = infer.command('tts').description('Speech through the OMC_TTS_CHAIN providers');
    addPromptOptions(tts
        .command('convert')
        .description('Write speech for a text to an audio file in the project (.wav or .mp3 by suffix)')
        .requiredOption('--output <path>', 'destination file inside the project')
        .option('--voice-id <id>', 'voice of the cloud provider')
        .option('--persona <name>', 'persona from voice.personas in .omc-config.json')).action((flags) => perform('tts.convert', flags.json, () => convertSpeech(flags)));
    tts
        .command('providers')
        .description('List the speech providers, whether each is in the chain and ready')
        .option('--json', 'print the JSON envelope')
        .action((flags) => perform('tts.providers', flags.json, async () => {
        const status = ttsStatus();
        if (status.error !== undefined)
            throw new InferError('failed', status.error);
        return { outputs: [{ type: 'json', value: status.providers }] };
    }));
    const embedding = infer.command('embedding').description('Embeddings through the OMC_SEMANTIC_* endpoint');
    addPromptOptions(embedding.command('create').description('Embed one text and print its vector')).action((flags) => perform('embedding.create', flags.json, () => createEmbedding(flags)));
    embedding
        .command('providers')
        .description('List the embedding providers and which one the settings name')
        .option('--json', 'print the JSON envelope')
        .action((flags) => perform('embedding.providers', flags.json, async () => {
        const active = readSemanticOrUndefined()?.provider;
        const providers = ['ollama', 'openai-compatible'].map((name) => ({ name, active: name === active }));
        return { outputs: [{ type: 'json', value: providers }] };
    }));
    infer
        .command('list')
        .description('List every capability and whether its settings are present')
        .option('--json', 'print the JSON envelope')
        .action((flags) => perform('list', flags.json, async () => ({ outputs: [{ type: 'json', value: capabilities() }] })));
    infer
        .command('inspect <capability>')
        .description('Show one capability with its providers')
        .option('--json', 'print the JSON envelope')
        .action((capability, flags) => perform('inspect', flags.json, async () => {
        const entries = capabilities();
        if (!Object.keys(entries).includes(capability)) {
            throw new InferError('not_found', `no capability "${capability}": use one of ${Object.keys(entries).join(', ')}`);
        }
        return { outputs: [{ type: 'json', value: { capability, ...entries[capability] } }] };
    }));
}
