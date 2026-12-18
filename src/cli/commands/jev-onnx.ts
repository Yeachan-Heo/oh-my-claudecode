/**
 * `omc jev-onnx` - the local decision server for the Jev judgment points. The model commands read and fetch only what the
 * user asks for: `download` and `install-runtime` are the only ones that reach the network, and only when run.
 * Model files live under <omc root>/models/onnx/<model>/.
 */

import { existsSync } from 'node:fs';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  DEFAULT_MODEL_ID,
  MODELS,
  downloadModel,
  exportInstructModel,
  findModel,
  modelDirOf,
  onnxRootOf,
  verifyModel,
  type ModelPreset,
} from '../../../scripts/lib/jev-onnx/models.mjs';

export interface JevOnnxIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const CONSOLE_IO: JevOnnxIo = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

/** The OMC root the model directories live under: the state directory of the working project, unless given. */
function rootOf(omcRoot: string | undefined): string {
  return onnxRootOf(omcRoot ?? getOmcRoot());
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve a model id, or write the known ids and return undefined. */
function modelOrReport(id: string, io: JevOnnxIo): ModelPreset | undefined {
  const model = findModel(id);
  if (!model) {
    io.err(`unknown model ${id}; known models: ${MODELS.map((entry) => entry.id).join(', ')}`);
  }
  return model;
}

/** `omc jev-onnx models`: the catalog, with the models that are present in this OMC root. */
export function jevOnnxModelsCommand(options: { omcRoot?: string; io?: JevOnnxIo } = {}): number {
  const io = options.io ?? CONSOLE_IO;
  const onnxRoot = rootOf(options.omcRoot);
  for (const model of MODELS) {
    const source = model.source.kind === 'hub' ? 'download' : 'local export';
    const present = existsSync(modelDirOf(onnxRoot, model)) ? 'present' : 'absent';
    const note = model.family === 'gliner' ? ' (not supported by serve: it extracts entities)' : '';
    io.out(`${model.id}\t${model.family}\t${source}\t${model.source.revision}\t${present}${note}`);
  }
  io.out(`default: ${DEFAULT_MODEL_ID}`);
  return 0;
}

/**
 * `omc jev-onnx download <model>`: fetch a hub model from its pinned revision, or with --source create a local export
 * from an official GLiClass Instruct checkpoint.
 */
export async function jevOnnxDownloadCommand(
  id: string,
  options: { source?: string; omcRoot?: string; io?: JevOnnxIo; fetchFn?: typeof fetch } = {},
): Promise<number> {
  const io = options.io ?? CONSOLE_IO;
  const model = modelOrReport(id, io);
  if (!model) return 2;
  const onnxRoot = rootOf(options.omcRoot);
  try {
    if (model.source.kind === 'hub') {
      await downloadModel(onnxRoot, model, { fetchFn: options.fetchFn });
    } else {
      if (!options.source) {
        io.err(`${model.id} is a local export: pass --source <official checkpoint directory>`);
        return 2;
      }
      await exportInstructModel(onnxRoot, model, { source: options.source });
    }
    io.out(`installed ${model.id} in ${modelDirOf(onnxRoot, model)}`);
    return 0;
  } catch (error) {
    io.err(`download of ${model.id} failed: ${describeError(error)}`);
    return 1;
  }
}

/** `omc jev-onnx verify <model>`: stream every file of the model and check its size and SHA-256 against its pins. */
export async function jevOnnxVerifyCommand(
  id: string,
  options: { omcRoot?: string; io?: JevOnnxIo } = {},
): Promise<number> {
  const io = options.io ?? CONSOLE_IO;
  const model = modelOrReport(id, io);
  if (!model) return 2;
  try {
    const names = await verifyModel(rootOf(options.omcRoot), model);
    io.out(`verified ${model.id}: ${names.join(', ')}`);
    return 0;
  } catch (error) {
    io.err(`verify ${model.id} failed: ${describeError(error)}`);
    return 1;
  }
}
