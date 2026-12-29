/**
 * `omc jev-onnx` - the local decision server for the Jev judgment points. The model commands read and fetch only what the
 * user asks for: `download` and `install-runtime` are the only ones that reach the network, and only when run.
 * Model files live under <omc root>/models/onnx/<model>/.
 */
import { createClassifier } from '../../../scripts/lib/jev-onnx/classify.mjs';
export interface JevOnnxIo {
    out: (line: string) => void;
    err: (line: string) => void;
}
/** `omc jev-onnx models`: the catalog, with the models that are present in this OMC root. */
export declare function jevOnnxModelsCommand(options?: {
    omcRoot?: string;
    io?: JevOnnxIo;
}): number;
/**
 * `omc jev-onnx download <model>`: fetch a hub model from its pinned revision, or with --source create a local export
 * from an official GLiClass Instruct checkpoint.
 */
export declare function jevOnnxDownloadCommand(id: string, options?: {
    source?: string;
    omcRoot?: string;
    io?: JevOnnxIo;
    fetchFn?: typeof fetch;
}): Promise<number>;
/** `omc jev-onnx verify <model>`: stream every file of the model and check its size and SHA-256 against its pins. */
export declare function jevOnnxVerifyCommand(id: string, options?: {
    omcRoot?: string;
    io?: JevOnnxIo;
}): Promise<number>;
/**
 * `omc jev-onnx probe <model> --examples <file.jsonl>`: classify each example with the installed model and print the
 * accuracy and the spread of the top probabilities. Exit codes: 0 measured; 1 a model file or the classifier failed; 2 the
 * model, the examples file or the runtime is unusable.
 */
export declare function jevOnnxProbeCommand(id: string, options: {
    examples: string;
    omcRoot?: string;
    io?: JevOnnxIo;
}): Promise<number>;
/** `omc jev-onnx install-runtime`: install the pinned runtime packages into <onnx root>/runtime/ (the only install step). */
export declare function jevOnnxInstallRuntimeCommand(options?: {
    omcRoot?: string;
    io?: JevOnnxIo;
}): number;
export interface JevOnnxServeOptions {
    host: string;
    port: number;
    /** Models to serve; the first is the default for requests that name none. Empty serves the default model. */
    models: string[];
    omcRoot?: string;
    env?: NodeJS.ProcessEnv;
    io?: JevOnnxIo;
    /** Builds the classifier; the default is the ONNX one. The tests pass a fake, the command never does. */
    makeClassifier?: typeof createClassifier;
}
/**
 * `omc jev-onnx serve`: answer the Jev API on a loopback address until interrupted. The server is off unless
 * OMC_JEV_ONNX=1 is set. Exit codes: 0 stopped by a signal; 1 a model file or the listen failed; 2 the setting, the
 * host, a model the server cannot classify with, or the runtime is missing.
 */
export declare function jevOnnxServeCommand(options: JevOnnxServeOptions): Promise<number>;
