/**
 * File-backed projection snapshot store (graph runtime v2).
 *
 * Implements ProjectionStore over `<runsRoot>/<run_id>/projection.json`.
 * The journal is the source of truth; this snapshot only accelerates resume
 * and serves status. Every persist goes through temp+rename
 * (atomicWriteJsonSync); every read fails closed on corruption (AC-3).
 */

import { join } from "path";

import {
  atomicWriteJsonSync,
  type AtomicWriteHooks,
} from "../../lib/atomic-write.js";

import { resolveRunDirHandle } from "./run-dir.js";
import type { RunDirHandle } from "./run-dir.js";
import { readContainedFileNoFollow, withContainedOperations } from "./safe-fs.js";
import type {
  ProjectionSnapshotEnvelope,
  ProjectionStore,
} from "./types.js";

const DESCRIPTOR_HASH_PATTERN = /^[a-f0-9]{64}$/;
const PROJECTION_FILE_NAME = "projection.json";
// The name `atomicWriteFileSync` gives the hard link it keeps to the prior snapshot (src/lib/atomic-write.ts).
const ROLLBACK_LINK_PATTERN =
  /^projection\.json\.rollback\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Closed error surface for projection snapshot failures. */
export class ProjectionStoreError extends Error {
  readonly code: "descriptor_mismatch" | "corrupt";

  constructor(code: "descriptor_mismatch" | "corrupt", message: string) {
    super(message);
    this.name = "ProjectionStoreError";
    this.code = code;
  }
}

/**
 * Validates an untrusted parsed envelope; returns it typed or throws corrupt.
 * Fail-closed: never returns partial data (AC-3).
 */
export function parseStoredEnvelope(raw: unknown): ProjectionSnapshotEnvelope {
  if (typeof raw !== "object" || raw === null) {
    throw new ProjectionStoreError(
      "corrupt",
      "projection snapshot is not a JSON object",
    );
  }
  const candidate = raw as ProjectionSnapshotEnvelope;
  if (candidate.schema_version !== 1) {
    throw new ProjectionStoreError(
      "corrupt",
      `unsupported projection schema_version: ${String(candidate.schema_version)}`,
    );
  }
  if (
    typeof candidate.descriptor_hash !== "string" ||
    !DESCRIPTOR_HASH_PATTERN.test(candidate.descriptor_hash)
  ) {
    throw new ProjectionStoreError(
      "corrupt",
      "descriptor_hash is not a lowercase sha256 hex digest",
    );
  }
  if (typeof candidate.run_id !== "string" || candidate.run_id.length === 0) {
    throw new ProjectionStoreError(
      "corrupt",
      "projection run_id is missing or invalid",
    );
  }
  if (
    typeof candidate.revision_id !== "string" ||
    candidate.revision_id.length === 0
  ) {
    throw new ProjectionStoreError(
      "corrupt",
      "projection revision_id is missing or invalid",
    );
  }
  if (
    typeof candidate.epoch !== "number" ||
    !Number.isInteger(candidate.epoch) ||
    candidate.epoch < 1
  ) {
    throw new ProjectionStoreError(
      "corrupt",
      "projection epoch is missing or invalid",
    );
  }
  if (
    typeof candidate.saved_at_seq !== "number" ||
    !Number.isInteger(candidate.saved_at_seq) ||
    candidate.saved_at_seq < -1
  ) {
    throw new ProjectionStoreError(
      "corrupt",
      "projection saved_at_seq is missing or invalid",
    );
  }
  if (
    candidate.suspended_before_first_commit !== undefined &&
    (candidate.suspended_before_first_commit !== true || candidate.saved_at_seq !== -1)
  ) {
    throw new ProjectionStoreError(
      "corrupt",
      "projection suspension mark is only valid on the initial snapshot",
    );
  }
  if (
    typeof candidate.projection !== "object" ||
    candidate.projection === null ||
    Array.isArray(candidate.projection)
  ) {
    throw new ProjectionStoreError(
      "corrupt",
      "projection body is missing or invalid",
    );
  }
  return candidate;
}

type SnapshotBinding = Pick<ProjectionSnapshotEnvelope, "descriptor_hash" | "run_id" | "revision_id">;

/**
 * The three fields that bind a snapshot to one descriptor, run and revision. save() compares a new envelope with
 * the stored one on them; `omc graph status` and `omc graph gc` compare a stored envelope with the run's descriptor.
 */
export function sameSnapshotBinding(left: SnapshotBinding, right: SnapshotBinding): boolean {
  return (
    left.descriptor_hash === right.descriptor_hash &&
    left.run_id === right.run_id &&
    left.revision_id === right.revision_id
  );
}

/**
 * A publication killed after its rollback link was made and before its rename leaves that link next to
 * `projection.json`, so the snapshot's inode has nlink 2 and `assertPrivateRegularFile` refuses it. The owner
 * removes only such a link: a generated rollback name in this run directory whose inode is the snapshot's own.
 * A foreign hard link under any other name is kept and still refused on read.
 */
function removeOrphanedRollbackLinks(runDir: RunDirHandle): void {
  try {
    withContainedOperations(runDir, (operations) => {
      const names = operations.readDir().filter((name) => ROLLBACK_LINK_PATTERN.test(name));
      if (names.length === 0) return;
      const snapshot = operations.lstat(PROJECTION_FILE_NAME);
      if (!snapshot.isFile()) return;
      for (const name of names) {
        const link = operations.lstat(name);
        if (link.dev === snapshot.dev && link.ino === snapshot.ino) operations.unlink(name);
      }
    });
  } catch (error) {
    // No run directory or snapshot yet: nothing can be orphaned.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Load/save surface over one run's `<run_id>/projection.json`. */
export class FileProjectionStore implements ProjectionStore {
  private readonly runsRoot: string;
  private readonly runId: string;
  private readonly handle?: RunDirHandle;

  constructor(
    runsRoot: string,
    runId: string,
    runDirHandle?: RunDirHandle,
  ) {
    this.runsRoot = runsRoot;
    this.runId = runId;
    this.handle = runDirHandle;
    if (this.handle === undefined) {
      resolveRunDirHandle(runsRoot, runId);
    }
  }

  private runDir(): RunDirHandle {
    return this.handle ?? resolveRunDirHandle(this.runsRoot, this.runId);
  }

  async save(
    envelope: ProjectionSnapshotEnvelope,
    assertOwnership?: () => void,
  ): Promise<void> {
    if (envelope.schema_version !== 1) {
      throw new ProjectionStoreError(
        "corrupt",
        "envelope schema_version must be 1",
      );
    }

    // Binding check first (AC-3): the path is bound to one descriptor/run/revision.
    // A corrupt snapshot is a cache-miss here, not run-fatal: the journal is
    // the source of truth, so treat it as absent and proceed with the overwrite.
    assertOwnership?.();
    let stored: ProjectionSnapshotEnvelope | null;
    try {
      stored = await this.load();
    } catch (err) {
      if (!(err instanceof ProjectionStoreError) || err.code !== "corrupt") {
        throw err;
      }
      stored = null;
    }
    if (stored !== null && !sameSnapshotBinding(envelope, stored)) {
      throw new ProjectionStoreError(
        "descriptor_mismatch",
        `snapshot path bound to descriptor ${stored.descriptor_hash}, run ${stored.run_id}, revision ${stored.revision_id}`,
      );
    }
    if (
      stored !== null &&
      (envelope.epoch < stored.epoch ||
        (envelope.epoch === stored.epoch &&
          envelope.saved_at_seq < stored.saved_at_seq))
    ) {
      throw new ProjectionStoreError(
        "corrupt",
        `projection snapshot regresses from epoch ${stored.epoch} seq ${stored.saved_at_seq} to epoch ${envelope.epoch} seq ${envelope.saved_at_seq}`,
      );
    }

    withContainedOperations(this.runDir(), (operations) => {
      assertOwnership?.();
      const hooks: AtomicWriteHooks | undefined = assertOwnership
        ? {
            beforeRename: assertOwnership,
            afterRename: assertOwnership,
          }
        : undefined;
      atomicWriteJsonSync(PROJECTION_FILE_NAME, envelope, hooks, operations);
    });
  }

  async load(): Promise<ProjectionSnapshotEnvelope | null> {
    const runDir = this.runDir();
    const filePath = join(runDir.path, PROJECTION_FILE_NAME);
    removeOrphanedRollbackLinks(runDir);
    let content: string;
    try {
      content = readContainedFileNoFollow(runDir, PROJECTION_FILE_NAME);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      if ((err as NodeJS.ErrnoException).code === "ELOOP") {
        throw new ProjectionStoreError(
          "corrupt",
          `projection ${filePath} must not be a symbolic link`,
        );
      }
      throw err;
    }

    try {
      return parseStoredEnvelope(JSON.parse(content));
    } catch (err) {
      if (err instanceof ProjectionStoreError) {
        throw err;
      }
      throw new ProjectionStoreError(
        "corrupt",
        "projection.json is not valid JSON",
      );
    }
  }
}
