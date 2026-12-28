/**
 * Filepath answers of human-ask nodes. A source file is resolved and hashed
 * when the answer is recorded; a published field is then copied into
 * `<runDir>/artifacts/`, so the result outlives the working tree. Copies share
 * one cap per run, and sweeping the run directory (`omc graph gc`) removes them.
 */

import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { HumanAnswerInvalidError, isInsideRoot } from "../human-answer.js";
import type {
  GraphHumanAnswer,
  GraphHumanAnswerFile,
  GraphHumanAnswerValue,
  GraphHumanAskField,
} from "../types.js";
import type { RunDirHandle } from "./run-dir.js";
import {
  isTemporaryFileName,
  readOperationBytesNoFollow,
  withContainedSubdirectoryOperations,
  writeOperationFileAtomically,
} from "./safe-fs.js";

/** Total size of published files per run. */
export const PUBLISH_LIMIT_BYTES = 10 * 1024 * 1024;

const ARTIFACTS_DIR = "artifacts";
const UNSAFE_NAME_CHARS = /[^A-Za-z0-9._-]/g;
/** Longest source-name stem kept in a copy's name, so the name and its temp name stay under 255 bytes. */
const STEM_LIMIT = 100;
/** Longest activation id kept in a copy's name. */
const ACTIVATION_LIMIT = 64;
const HASH_CHUNK_BYTES = 1024 * 1024;

/**
 * Name of a published copy: the activation, a per-attempt tag, a digest of the field name (so fields `a:b` and
 * `a_b` never share a copy), and a bounded source stem with no trailing dot, underscore or space. It never has
 * the temp-file form, so a user file named like `x.tmp.<hex>` is still listed and counted against the cap.
 */
function publishedFileName(activationId: string, attempt: string, field: string, sourceName: string): string {
  const fieldTag = createHash("sha256").update(field).digest("hex").slice(0, 16);
  const activation = activationId.slice(0, ACTIVATION_LIMIT).replace(UNSAFE_NAME_CHARS, "_");
  const stem = sourceName.replace(UNSAFE_NAME_CHARS, "_").slice(0, STEM_LIMIT).replace(/[._]+$/, "") || "file";
  const name = `${activation}-${attempt}-${fieldTag}-${stem}`;
  return isTemporaryFileName(name) ? `${name}.bin` : name;
}

/** Digest of a file read in chunks, so a large source is never held whole in memory. */
function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** One published artifact of a run. */
export interface RunArtifact {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly bytes: Buffer;
}

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Resolves a typed path from the answer CLI: a relative path is taken from `baseDir` (the answerer's
 * directory), and the real path must be a regular file under one of `roots`, the roots the runner's
 * poll accepts (its project and the run directory). Its digest is recorded.
 */
export function sourceFileValue(
  baseDir: string,
  roots: readonly string[],
): (field: GraphHumanAskField, raw: unknown) => GraphHumanAnswerFile {
  return (field, raw) => {
    if (typeof raw !== "string" || raw.length === 0) {
      throw new HumanAnswerInvalidError(`field ${field.name} must be a file path`);
    }
    let realPath: string;
    try {
      realPath = realpathSync(resolve(baseDir, raw));
    } catch {
      throw new HumanAnswerInvalidError(`field ${field.name}: file does not exist`);
    }
    if (!roots.some((root) => isInsideRoot(root, realPath))) {
      throw new HumanAnswerInvalidError(
        `field ${field.name} points outside the project and the run directory`,
      );
    }
    if (!statSync(realPath).isFile()) {
      throw new HumanAnswerInvalidError(`field ${field.name} must name a regular file`);
    }
    return { path: realPath, sha256: sha256File(realPath) };
  };
}

/**
 * Copies each published field's file into `<runDir>/artifacts/` and returns the
 * answer with those fields pointing at the copies. Throws when the copies would
 * exceed the per-run cap, or when a source changed since its digest was taken.
 */
export function publishAnswerFiles(
  runDir: RunDirHandle,
  activationId: string,
  answer: GraphHumanAnswer,
  publish: readonly string[],
): GraphHumanAnswer {
  if (publish.length === 0) return answer;
  const artifactsPath = join(realpathSync(runDir.path), ARTIFACTS_DIR);
  const published: Record<string, GraphHumanAnswerValue> = { ...answer };
  const sources = publish.flatMap((field) => {
    const value = Object.hasOwn(answer, field) ? answer[field] : undefined;
    if (value === undefined) return [];
    if (typeof value !== "object") {
      throw new HumanAnswerInvalidError(`field ${field} is not a file`);
    }
    return [{ field, file: value }];
  });
  if (sources.length === 0) return answer;
  // Per attempt: a racing answer can never overwrite these copies under the one that wins.
  const attempt = randomBytes(6).toString("hex");

  withContainedSubdirectoryOperations(
    runDir,
    [ARTIFACTS_DIR],
    (operations) => {
      let used = operations
        .readDir()
        .filter((name) => !isTemporaryFileName(name))
        .reduce((sum, name) => sum + operations.lstat(name).size, 0);
      // Names of the copies made so far: an answer that fails part-way leaves none behind, or they
      // would count against the cap of every later answer.
      const written: string[] = [];
      try {
        for (const { field, file } of sources) {
          // The size is checked before the bytes are read, so an oversized source is refused unread.
          const size = statSync(file.path).size;
          used += size;
          if (used > PUBLISH_LIMIT_BYTES) {
            throw new HumanAnswerInvalidError(
              `published files exceed the ${PUBLISH_LIMIT_BYTES} byte limit of this run`,
            );
          }
          const bytes = readFileSync(file.path);
          if (bytes.length !== size || sha256Hex(bytes) !== file.sha256) {
            throw new HumanAnswerInvalidError(
              `field ${field} changed after its digest was recorded; answer again`,
            );
          }
          const name = publishedFileName(activationId, attempt, field, basename(file.path));
          try {
            writeOperationFileAtomically(operations, name, bytes);
          } catch (error) {
            if (error instanceof RangeError || (error as NodeJS.ErrnoException).code === "ENAMETOOLONG") {
              throw new HumanAnswerInvalidError(`field ${field}: the file cannot be published under a name this system accepts`);
            }
            throw error;
          }
          written.push(name);
          published[field] = {
            path: join(artifactsPath, name),
            sha256: file.sha256,
          };
        }
      } catch (error) {
        for (const name of written) {
          try {
            operations.unlink(name);
          } catch {
            // Best-effort: the failure that is reported is the one that stopped the publish.
          }
        }
        throw error;
      }
    },
    { create: true },
  );
  return published;
}

/**
 * Removes the copies that `publishAnswerFiles` made for an answer that did not
 * land (it lost the decision race). Only this answer's own published names are removed.
 */
export function removePublishedFiles(
  runDir: RunDirHandle,
  answer: GraphHumanAnswer,
  publish: readonly string[],
): void {
  const names = publish.flatMap((field) => {
    const value = Object.hasOwn(answer, field) ? answer[field] : undefined;
    return typeof value === "object" ? [basename(value.path)] : [];
  });
  if (names.length === 0) return;
  try {
    withContainedSubdirectoryOperations(
      runDir,
      [ARTIFACTS_DIR],
      (operations) => {
        for (const name of names) operations.unlink(name);
      },
      { create: false },
    );
  } catch {
    // Best-effort: a leftover copy only costs run-cap space, never a decision.
  }
}

/** Lists the run's published artifacts with their digests (empty when there are none). */
export function listRunArtifacts(runDir: RunDirHandle): RunArtifact[] {
  const found = withContainedSubdirectoryOperations(
    runDir,
    [ARTIFACTS_DIR],
    (operations) =>
      operations
        .readDir()
        .filter((name) => !isTemporaryFileName(name))
        .map((name) => {
          const bytes = readOperationBytesNoFollow(operations, name);
          return { name, size: bytes.length, sha256: sha256Hex(bytes), bytes };
        }),
    { create: false },
  );
  return (found ?? []).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
