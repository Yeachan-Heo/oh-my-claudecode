export interface ModelFile {
  name: string;
  path?: string;
  bytes: number;
  sha256: string;
}

export type ModelPreset = {
  id: string;
  name: string;
  family: 'gliclass' | 'gliner' | 'deberta';
  maxTokens: number;
  source:
    | { kind: 'hub'; repository: string; revision: string; files: ModelFile[] }
    | { kind: 'local-export'; repository: string; revision: string };
};

export const DEFAULT_MODEL_ID: string;
export const MODELS: readonly ModelPreset[];
export function findModel(id: string): ModelPreset | undefined;
export function exportScriptPathFor(moduleFile: string): string;

export class JevOnnxIntegrityError extends Error {}

export function onnxRootOf(omcRoot: string): string;
export function modelDirOf(onnxRoot: string, model: ModelPreset): string;
export function resolveModelFiles(onnxRoot: string, model: ModelPreset): Promise<ModelFile[]>;
export function verifyModel(onnxRoot: string, model: ModelPreset): Promise<string[]>;
export function readVerifiedModelFile(onnxRoot: string, model: ModelPreset, file: ModelFile): Promise<Buffer>;
export function downloadModel(
  onnxRoot: string,
  model: ModelPreset,
  options?: { fetchFn?: typeof fetch; signal?: AbortSignal },
): Promise<void>;
export function exportInstructModel(
  onnxRoot: string,
  model: ModelPreset,
  options: {
    source: string;
    python?: string;
    spawnFn?: (command: string, args: string[], options: { encoding: 'utf8' }) => {
      status: number | null;
      stdout?: string;
      stderr?: string;
      error?: Error;
    };
  },
): Promise<void>;
