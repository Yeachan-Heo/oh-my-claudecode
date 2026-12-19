/**
 * Filepath answers of human-ask nodes. A source file is resolved and hashed
 * when the answer is recorded; a published field is then copied into
 * `<runDir>/artifacts/`, so the result outlives the working tree. Copies share
 * one cap per run, and sweeping the run directory (`omc graph gc`) removes them.
 */

import { createHash, randomBytes } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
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

/**
 * Name of a published copy. It never has the temp-file form, so a user file
 * named like `x.tmp.<hex>` is still listed and counted against the cap.
 */
function publishedFileName(activationId: string, attempt: string, field: string, sourceName: string): string {
  const name = `${activationId}-${attempt}-${field}-${sourceName}`.replace(UNSAFE_NAME_CHARS, "_");
  return isTemporaryFileName(name) ? `${name}.bin` : name;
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
 * Resolves a typed path from the answer CLI: the real path must be a regular
 * file under the project or the run directory, and its digest is recorded.
 */
export function sourceFileValue(
  projectRoot: string,
  runDirPath: string,
): (field: GraphHumanAskField, raw: unknown) => GraphHumanAnswerFile {
  return (field, raw) => {
    if (typeof raw !== "string" || raw.length === 0) {
      throw new HumanAnswerInvalidError(`field ${field.name} must be a file path`);
    }
    let realPath: string;
    try {
      realPath = realpathSync(resolve(projectRoot, raw));
    } catch {
      throw new HumanAnswerInvalidError(`field ${field.name}: file does not exist`);
    }
    const roots = [realpathSync(projectRoot), realpathSync(runDirPath)];
    if (!roots.some((root) => isInsideRoot(root, realPath))) {
      throw new HumanAnswerInvalidError(
        `field ${field.name} points outside the project and the run directory`,
      );
    }
    if (!statSync(realPath).isFile()) {
      throw new HumanAnswerInvalidError(`field ${field.name} must name a regular file`);
    }
    return { path: realPath, sha256: sha256Hex(readFileSync(realPath)) };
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
    const value = answer[field];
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
      for (const { field, file } of sources) {
        const bytes = readFileSync(file.path);
        if (sha256Hex(bytes) !== file.sha256) {
          throw new HumanAnswerInvalidError(
            `field ${field} changed after its digest was recorded; answer again`,
          );
        }
        used += bytes.length;
        if (used > PUBLISH_LIMIT_BYTES) {
          throw new HumanAnswerInvalidError(
            `published files exceed the ${PUBLISH_LIMIT_BYTES} byte limit of this run`,
          );
        }
        const name = publishedFileName(activationId, attempt, field, basename(file.path));
        writeOperationFileAtomically(operations, name, bytes);
        published[field] = {
          path: join(artifactsPath, name),
          sha256: file.sha256,
        };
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
    const value = answer[field];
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
