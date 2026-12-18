/** Ported from openclaw extensions/oc-path/src/oc-path/dispatch.ts (MIT License), without the .ndjson and .lobster extensions. */
export type OcKind = "md" | "jsonc" | "jsonl" | "yaml";

/** The file kind of an oc:// address, from its extension; null when the extension has no kind. */
export function inferKind(filename: string): OcKind | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".md")) {
    return "md";
  }
  if (lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) {
    return "jsonl";
  }
  if (lower.endsWith(".jsonc") || lower.endsWith(".json")) {
    return "jsonc";
  }
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
    return "yaml";
  }
  return null;
}
