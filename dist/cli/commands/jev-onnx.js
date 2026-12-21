/**
 * `omc jev-onnx` - the local decision server for the Jev judgment points. The model commands read and fetch only what the
 * user asks for: `download` and `install-runtime` are the only ones that reach the network, and only when run.
 * Model files live under <omc root>/models/onnx/<model>/.
 */
import { existsSync, readFileSync } from 'node:fs';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { JevOnnxInputError } from '../../../scripts/lib/jev-onnx/answers.mjs';
import { formatProbe, parseExamples, runProbe } from '../../../scripts/lib/jev-onnx/probe.mjs';
import { createClassifier, DEFAULT_MAX_LOADED, DEFAULT_THREADS, installRuntime, JevOnnxRuntimeError, JevOnnxUnsupportedModelError, } from '../../../scripts/lib/jev-onnx/classify.mjs';
import { DEFAULT_MODEL_ID, MODELS, downloadModel, exportInstructModel, findModel, modelDirOf, onnxRootOf, verifyModel, } from '../../../scripts/lib/jev-onnx/models.mjs';
import { DEFAULT_MAX_CHARS, JEV_PATH, JevOnnxConfigError, assertLoopbackHost, startJevOnnxServer, } from '../../../scripts/jev-onnx-server.mjs';
const CONSOLE_IO = {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
};
/** The OMC root the model directories live under: the state directory of the working project, unless given. */
function rootOf(omcRoot) {
    return onnxRootOf(omcRoot ?? getOmcRoot());
}
function describeError(error) {
    return error instanceof Error ? error.message : String(error);
}
/** Resolve a model id, or write the known ids and return undefined. */
function modelOrReport(id, io) {
    const model = findModel(id);
    if (!model) {
        io.err(`unknown model ${id}; known models: ${MODELS.map((entry) => entry.id).join(', ')}`);
    }
    return model;
}
/** `omc jev-onnx models`: the catalog, with the models that are present in this OMC root. */
export function jevOnnxModelsCommand(options = {}) {
    const io = options.io ?? CONSOLE_IO;
    const onnxRoot = rootOf(options.omcRoot);
    io.out(`onnx root: ${onnxRoot}`);
    for (const model of MODELS) {
        const source = model.source.kind === 'hub' ? 'download' : 'local export';
        const present = existsSync(modelDirOf(onnxRoot, model)) ? 'present' : 'absent';
        io.out(`${model.id}\t${model.family}\t${source}\t${model.source.revision}\t${present}`);
    }
    io.out(`default: ${DEFAULT_MODEL_ID}`);
    return 0;
}
/**
 * `omc jev-onnx download <model>`: fetch a hub model from its pinned revision, or with --source create a local export
 * from an official GLiClass Instruct checkpoint.
 */
export async function jevOnnxDownloadCommand(id, options = {}) {
    const io = options.io ?? CONSOLE_IO;
    const model = modelOrReport(id, io);
    if (!model)
        return 2;
    const onnxRoot = rootOf(options.omcRoot);
    try {
        if (model.source.kind === 'hub') {
            await downloadModel(onnxRoot, model, { fetchFn: options.fetchFn });
        }
        else {
            if (!options.source) {
                io.err(`${model.id} is a local export: pass --source <official checkpoint directory>`);
                return 2;
            }
            await exportInstructModel(onnxRoot, model, { source: options.source });
        }
        io.out(`installed ${model.id} in ${modelDirOf(onnxRoot, model)}`);
        return 0;
    }
    catch (error) {
        io.err(`download of ${model.id} failed: ${describeError(error)}`);
        return 1;
    }
}
/** `omc jev-onnx verify <model>`: stream every file of the model and check its size and SHA-256 against its pins. */
export async function jevOnnxVerifyCommand(id, options = {}) {
    const io = options.io ?? CONSOLE_IO;
    const model = modelOrReport(id, io);
    if (!model)
        return 2;
    try {
        const names = await verifyModel(rootOf(options.omcRoot), model);
        io.out(`verified ${model.id}: ${names.join(', ')}`);
        return 0;
    }
    catch (error) {
        io.err(`verify ${model.id} failed: ${describeError(error)}`);
        return 1;
    }
}
/**
 * `omc jev-onnx probe <model> --examples <file.jsonl>`: classify each example with the installed model and print the
 * accuracy and the spread of the top probabilities. Exit codes: 0 measured; 1 a model file or the classifier failed; 2 the
 * model, the examples file or the runtime is unusable.
 */
export async function jevOnnxProbeCommand(id, options) {
    const io = options.io ?? CONSOLE_IO;
    const model = modelOrReport(id, io);
    if (!model)
        return 2;
    let text;
    try {
        text = readFileSync(options.examples, 'utf8');
    }
    catch (error) {
        io.err(`cannot read the examples file: ${describeError(error)}`);
        return 2;
    }
    let examples;
    try {
        examples = parseExamples(text);
    }
    catch (error) {
        io.err(describeError(error));
        return 2;
    }
    const onnxRoot = rootOf(options.omcRoot);
    let classifier;
    try {
        classifier = createClassifier({ onnxRoot, models: [model.id] });
    }
    catch (error) {
        io.err(describeError(error));
        return 2;
    }
    try {
        await classifier.warm();
        const result = await runProbe({
            classify: (input, labels, modelId) => classifier.classify(input, labels, modelId),
            examples,
            modelId: model.id,
        });
        io.out(formatProbe(result));
        return 0;
    }
    catch (error) {
        io.err(`probe of ${model.id} failed: ${describeError(error)}`);
        return error instanceof JevOnnxRuntimeError || error instanceof JevOnnxInputError ? 2 : 1;
    }
    finally {
        await classifier.close();
    }
}
/** `omc jev-onnx install-runtime`: install the pinned runtime packages into <onnx root>/runtime/ (the only install step). */
export function jevOnnxInstallRuntimeCommand(options = {}) {
    const io = options.io ?? CONSOLE_IO;
    try {
        installRuntime(rootOf(options.omcRoot));
        io.out('installed the ONNX runtime packages');
        return 0;
    }
    catch (error) {
        io.err(`install-runtime failed: ${describeError(error)}`);
        return 1;
    }
}
function integerFromEnv(value, fallback, min, max, name, io) {
    if (value === undefined || value.trim() === '')
        return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        io.err(`${name} must be an integer ${min}-${max}, got ${JSON.stringify(value)}`);
        return undefined;
    }
    return parsed;
}
/**
 * `omc jev-onnx serve`: answer the Jev API on a loopback address until interrupted. The server is off unless
 * OMC_JEV_ONNX=1 is set. Exit codes: 0 stopped by a signal; 1 a model file or the listen failed; 2 the setting, the
 * host, a model the server cannot classify with, or the runtime is missing.
 */
export async function jevOnnxServeCommand(options) {
    const io = options.io ?? CONSOLE_IO;
    const { env = process.env } = options;
    if (env.OMC_JEV_ONNX !== '1') {
        io.err('omc jev-onnx serve is off: set OMC_JEV_ONNX=1 to run the local decision server');
        return 2;
    }
    const threads = integerFromEnv(env.OMC_JEV_ONNX_THREADS, DEFAULT_THREADS, 1, 8, 'OMC_JEV_ONNX_THREADS', io);
    const maxLoaded = integerFromEnv(env.OMC_JEV_ONNX_MAX_LOADED, DEFAULT_MAX_LOADED, 1, 5, 'OMC_JEV_ONNX_MAX_LOADED', io);
    const maxChars = integerFromEnv(env.OMC_JEV_ONNX_MAX_CHARS, DEFAULT_MAX_CHARS, 1, 100_000, 'OMC_JEV_ONNX_MAX_CHARS', io);
    if (threads === undefined || maxLoaded === undefined || maxChars === undefined)
        return 2;
    try {
        assertLoopbackHost(options.host);
    }
    catch (error) {
        io.err(describeError(error));
        return 2;
    }
    const models = options.models.length > 0 ? options.models : [DEFAULT_MODEL_ID];
    const onnxRoot = rootOf(options.omcRoot);
    // The model root is per repository (the state directory of the working project): say which one this server reads.
    io.out(`onnx root: ${onnxRoot}`);
    const makeClassifier = options.makeClassifier ?? createClassifier;
    let classifier;
    try {
        classifier = makeClassifier({ onnxRoot, models, threads, maxLoaded });
    }
    catch (error) {
        if (error instanceof JevOnnxUnsupportedModelError) {
            io.err(error.message);
            return 2;
        }
        throw error;
    }
    try {
        await classifier.warm();
    }
    catch (error) {
        io.err(`serve failed to load the models: ${describeError(error)}`);
        return error instanceof JevOnnxRuntimeError ? 2 : 1;
    }
    let server;
    try {
        server = await startJevOnnxServer({
            host: options.host,
            port: options.port,
            models,
            maxChars,
            classify: (input, labels, modelId) => classifier.classify(input, labels, modelId),
        });
    }
    catch (error) {
        io.err(`serve could not listen: ${describeError(error)}`);
        return error instanceof JevOnnxConfigError ? 2 : 1;
    }
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : options.port;
    // An IPv6 literal goes in brackets in a URL: http://[::1]:port.
    const host = options.host.includes(':') ? `[${options.host}]` : options.host;
    io.out(`serving ${models.join(', ')} at http://${host}:${port}${JEV_PATH} (Ctrl+C to stop)`);
    return new Promise((resolve) => {
        const stop = () => {
            server.close();
            classifier.close().finally(() => resolve(0));
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
    });
}
