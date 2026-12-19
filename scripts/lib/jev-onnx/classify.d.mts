export const RUNTIME_PACKAGES: Readonly<Record<string, string>>;
export const DEFAULT_THREADS: number;
export const DEFAULT_MAX_LOADED: number;

/** The runtime packages are missing or cannot load. `omc jev-onnx install-runtime` installs them. */
export class JevOnnxRuntimeError extends Error {}

/** A model the server cannot classify with (not in the catalog, or not served). */
export class JevOnnxUnsupportedModelError extends Error {}

export function installRuntime(
  onnxRoot: string,
  options?: {
    spawnFn?: (
      command: string,
      args: string[],
      options: { cwd: string; stdio: 'inherit'; shell: boolean },
    ) => { status: number | null; error?: Error };
  },
): string;

export interface Classifier {
  readonly models: readonly string[];
  warm(): Promise<void>;
  classify(
    input: { instructions: string; state: string },
    labels: string[],
    modelId?: string,
  ): Promise<{ probabilities: number[]; truncated: boolean }>;
  close(): Promise<void>;
}

export function createClassifier(options: {
  onnxRoot: string;
  models: string[];
  threads?: number;
  maxLoaded?: number;
  runtimeLoader?: (onnxRoot: string) => unknown;
}): Classifier;
