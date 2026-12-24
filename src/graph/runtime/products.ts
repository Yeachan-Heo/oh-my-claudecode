/**
 * Product facts for `when` conditions, read from the run's committed journal.
 *
 * A node's product is its last committed `succeeded`, `approved` or `answered`
 * transition, excluding the transitions that a `when` condition wrote as skips.
 * The read is synchronous, so it sees every record the runner has already appended.
 */

import { join } from "path";

import { parseJournalText } from "./journal.js";
import { readContainedFileNoFollow } from "./safe-fs.js";
import type { RunDirHandle } from "./run-dir.js";
import type { JournalRecord } from "./types.js";
import { WHEN_SKIP_SUMMARY } from "../when.js";
import type { ProductLookup, WhenValue } from "../when.js";

const JOURNAL_FILE_NAME = "journal.jsonl";

interface ProductFacts {
  readonly hasEvidence: 0 | 1;
  readonly hasSummary: 0 | 1;
  readonly hasRoute: 0 | 1;
}

/**
 * Lookup over the journal as it is on disk now. A journal that cannot be read or
 * parsed gives `unavailable` for every fact; a run with no journal yet gives 0.
 */
export function journalProductLookup(runDir: RunDirHandle): ProductLookup {
  let facts: ReadonlyMap<string, ProductFacts> | "unavailable" | undefined;
  return (nodeId, field): WhenValue => {
    if (facts === undefined) {
      facts = loadProductFacts(runDir);
    }
    if (facts === "unavailable") {
      return "unavailable";
    }
    return facts.get(nodeId)?.[field] ?? 0;
  };
}

function loadProductFacts(
  runDir: RunDirHandle,
): ReadonlyMap<string, ProductFacts> | "unavailable" {
  let content: string;
  try {
    content = readContainedFileNoFollow(runDir, JOURNAL_FILE_NAME);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return new Map();
    }
    return "unavailable";
  }
  let records: readonly JournalRecord[];
  try {
    records = parseJournalText(
      content,
      join(runDir.path, JOURNAL_FILE_NAME),
    );
  } catch {
    return "unavailable";
  }
  const facts = new Map<string, ProductFacts>();
  for (const record of records) {
    const transition = record.transition;
    if (
      transition.outcome !== "succeeded" &&
      transition.outcome !== "approved" &&
      transition.outcome !== "answered"
    ) {
      continue;
    }
    if (
      "output_summary" in transition &&
      transition.output_summary === WHEN_SKIP_SUMMARY
    ) {
      continue;
    }
    facts.set(transition.node_id, {
      hasEvidence: transition.evidence_refs.length > 0 ? 1 : 0,
      hasSummary:
        "output_summary" in transition &&
        transition.output_summary !== undefined &&
        transition.output_summary.length > 0
          ? 1
          : 0,
      hasRoute:
        "route" in transition && transition.route !== undefined ? 1 : 0,
    });
  }
  return facts;
}
