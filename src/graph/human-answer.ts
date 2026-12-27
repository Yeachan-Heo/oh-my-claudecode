/**
 * Human-ask answer rules shared by the answer CLI, the file-backed prompter
 * and the runner. Pure: no I/O. A filepath field is checked through the
 * caller's `fileOf`, so each side decides how a file is resolved and trusted.
 */

import { isAbsolute, normalize, relative, sep } from "node:path";

import type {
  GraphHumanAnswer,
  GraphHumanAnswerFile,
  GraphHumanAnswerValue,
  GraphHumanAskField,
} from "./types.js";

/** Rejected answer. The message always starts with the `invalid_request` code. */
export class HumanAnswerInvalidError extends Error {
  readonly code = "invalid_request";

  constructor(message: string) {
    super(`invalid_request: ${message}`);
    this.name = "HumanAnswerInvalidError";
  }
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MAX_TEXT_LENGTH = 2_048;

/**
 * Checks an answer object against the node's fields: unknown keys and missing
 * required fields are refused; every value must match its field type. Filepath
 * values are handed to `fileOf` and must come back as `{path, sha256}`.
 */
export function checkHumanAnswer(
  fields: readonly GraphHumanAskField[],
  value: unknown,
  fileOf: (field: GraphHumanAskField, raw: unknown) => GraphHumanAnswerFile,
): GraphHumanAnswer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HumanAnswerInvalidError("answer must be a JSON object");
  }
  const input = value as Record<string, unknown>;
  const byName = new Map(fields.map((field) => [field.name, field] as const));
  for (const key of Object.keys(input)) {
    if (!byName.has(key)) {
      throw new HumanAnswerInvalidError(`unknown field ${key}`);
    }
  }
  const answer: Record<string, GraphHumanAnswerValue> = {};
  for (const field of fields) {
    // An own key only: a field named like an Object.prototype member (`constructor`) is omitted when the answer leaves it out.
    const raw = Object.hasOwn(input, field.name) ? input[field.name] : undefined;
    if (raw === undefined) {
      if (field.required) {
        throw new HumanAnswerInvalidError(`missing required field ${field.name}`);
      }
      continue;
    }
    answer[field.name] = checkFieldValue(field, raw, fileOf);
  }
  return answer;
}

function checkFieldValue(
  field: GraphHumanAskField,
  raw: unknown,
  fileOf: (field: GraphHumanAskField, raw: unknown) => GraphHumanAnswerFile,
): GraphHumanAnswerValue {
  switch (field.type) {
    case "string":
      if (typeof raw !== "string" || raw.length > MAX_TEXT_LENGTH) {
        throw new HumanAnswerInvalidError(
          `field ${field.name} must be a string of at most ${MAX_TEXT_LENGTH} characters`,
        );
      }
      return raw;
    case "number":
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        throw new HumanAnswerInvalidError(`field ${field.name} must be a finite number`);
      }
      return raw;
    case "boolean":
      if (typeof raw !== "boolean") {
        throw new HumanAnswerInvalidError(`field ${field.name} must be true or false`);
      }
      return raw;
    case "enum":
      if (typeof raw !== "string" || !(field.values ?? []).includes(raw)) {
        throw new HumanAnswerInvalidError(
          `field ${field.name} must be one of: ${(field.values ?? []).join(", ")}`,
        );
      }
      return raw;
    case "filepath":
      return fileOf(field, raw);
  }
}

/**
 * Stored-file check for answers read back from a decision artifact: the value
 * must be `{path, sha256}` with an absolute path inside one of `roots`.
 */
export function storedFileValue(
  roots: readonly string[],
): (field: GraphHumanAskField, raw: unknown) => GraphHumanAnswerFile {
  return (field, raw) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new HumanAnswerInvalidError(`field ${field.name} must be a stored file reference`);
    }
    const { path, sha256 } = raw as Record<string, unknown>;
    if (Object.keys(raw).length !== 2) {
      throw new HumanAnswerInvalidError(`field ${field.name} must carry only path and sha256`);
    }
    if (typeof path !== "string" || !isAbsolute(path) || normalize(path) !== path) {
      throw new HumanAnswerInvalidError(
        `field ${field.name} must carry a normalized absolute path`,
      );
    }
    if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
      throw new HumanAnswerInvalidError(`field ${field.name} must carry a sha256 hex digest`);
    }
    if (!roots.some((root) => isInsideRoot(root, path))) {
      throw new HumanAnswerInvalidError(
        `field ${field.name} points outside the project and the run directory`,
      );
    }
    return { path, sha256 };
  };
}

/** True when `path` names something strictly below `root` (both already resolved). */
export function isInsideRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  // A name such as `..notes.txt` is inside the root; only `..` itself and `../...` leave it.
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
