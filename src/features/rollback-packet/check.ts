/**
 * Checks of a rollback_packet_v0 document. Returns findings; an empty array means the packet passes.
 *
 * Text fields are read by the public/private text owner (scripts/lib/public-safe-text.mjs): a finding names a category and a reason,
 * never the matched text.
 */

import {
  CATEGORY_CREDENTIAL,
  CATEGORY_CREDENTIAL_LABEL,
  CATEGORY_LOCAL_PATH,
  CATEGORY_ORG_MARKER,
  classifyPrivateText,
  PUBLIC_BOUNDARY_CATEGORIES,
} from "../../../scripts/lib/public-safe-text.mjs";
import {
  CHECKPOINT_REF_PREFIX,
  PROVIDER_STEP_KINDS,
  ROLLBACK_PACKET_SCHEMA_VERSION,
  rollbackPacketSchema,
} from "./schema.js";

export interface PacketFinding {
  readonly code: string;
  /** Location in the packet, for example `plan[0].requires_gate`. Empty for the whole document. */
  readonly path: string;
  readonly message: string;
}

/** The organization markers and allowed URLs of the public boundary configuration (regular expression strings). */
export interface PublicTextOptions {
  orgMarkers: string[];
  allowedUrls: string[];
}

export interface CheckOptions {
  /** True when `omc rollback-packet link` has linked a commit to this packet's goal. */
  readonly goalLinked: boolean;
  /** The public boundary settings of the text checks; when not given, only the built-in categories apply. */
  readonly publicText?: PublicTextOptions;
}

const CODE_BY_TEXT_CATEGORY: Readonly<Record<string, string>> = {
  [CATEGORY_LOCAL_PATH]: "absolute_path",
  [CATEGORY_CREDENTIAL]: "credential_value",
  [CATEGORY_CREDENTIAL_LABEL]: "credential_value",
  [CATEGORY_ORG_MARKER]: "org_marker",
};

/** The finding codes that come from a text check: a refused packet names these codes, never the matched text. */
export const TEXT_FINDING_CODES: ReadonlySet<string> = new Set(Object.values(CODE_BY_TEXT_CATEGORY));

function collectStrings(value: unknown, path: string, out: Array<[string, string]>): void {
  if (typeof value === "string") {
    out.push([path, value]);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => collectStrings(item, `${path}[${index}]`, out));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      collectStrings(item, path ? `${path}.${key}` : key, out);
    }
  }
}

// The identifiers the program builds from a goal title carry its words: a title such as "rotate token for api v2" is not a
// credential. The other text rules still read them, so a token shape, a path or an organization marker is refused.
const IDENTIFIER_KEYS: ReadonlySet<string> = new Set(["packet_id", "goal_id"]);
const IDENTIFIER_CATEGORIES: ReadonlySet<string> = new Set(
  [...PUBLIC_BOUNDARY_CATEGORIES].filter((category) => category !== CATEGORY_CREDENTIAL_LABEL),
);

// Scans the document as it was read, not the parsed packet: the schema drops the fields it does not name, and a credential
// in one of them must still be found, including a field inside `boundary`.
function checkText(raw: object, publicText: PublicTextOptions | undefined, findings: PacketFinding[]): void {
  for (const [key, value] of Object.entries(raw)) {
    const strings: Array<[string, string]> = [];
    collectStrings(value, key, strings);
    const categories = IDENTIFIER_KEYS.has(key) ? IDENTIFIER_CATEGORIES : PUBLIC_BOUNDARY_CATEGORIES;
    for (const [path, text] of strings) {
      for (const hit of classifyPrivateText(text, categories, publicText)) {
        findings.push({ code: CODE_BY_TEXT_CATEGORY[hit.category], path, message: hit.reason });
      }
    }
  }
}

/** Checks a parsed JSON value. Schema errors stop the checks: the remaining rules need a valid packet. */
export function checkRollbackPacketData(raw: unknown, options: CheckOptions): PacketFinding[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return [{ code: "schema_invalid", path: "", message: "packet is not a JSON object" }];
  }
  if ((raw as { schema_version?: unknown }).schema_version !== ROLLBACK_PACKET_SCHEMA_VERSION) {
    return [{ code: "schema_version", path: "schema_version", message: `schema_version must be ${ROLLBACK_PACKET_SCHEMA_VERSION}` }];
  }
  const parsed = rollbackPacketSchema.safeParse(raw);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => ({
      code: "schema_invalid",
      path: issue.path.join("."),
      message: issue.message,
    }));
  }

  const packet = parsed.data;
  const findings: PacketFinding[] = [];

  packet.plan.forEach((step, index) => {
    const path = `plan[${index}].requires_gate`;
    if (step.kind === "history_rewrite") {
      if (!step.requires_gate) {
        findings.push({ code: "history_rewrite_requires_gate", path, message: "history_rewrite always needs an approval gate" });
      }
    } else if ((step.destructive || PROVIDER_STEP_KINDS.has(step.kind)) && !step.requires_gate) {
      findings.push({ code: "destructive_step_requires_gate", path, message: "destructive or provider-side step needs an approval gate" });
    }
  });

  if (packet.plan.some((step) => step.kind === "history_rewrite")
    && !packet.scope.local_state_refs.some((ref) => ref.startsWith(CHECKPOINT_REF_PREFIX))) {
    findings.push({
      code: "history_rewrite_requires_recovery_point",
      path: "scope.local_state_refs",
      message: "history_rewrite needs a checkpoint recovery point in local_state_refs",
    });
  }

  const linkCount = packet.trigger.todo_ids.length
    + packet.trigger.source_event_ids.length
    + packet.scope.todo_ids.length
    + packet.scope.repository_refs.commit_refs.length
    + packet.scope.repository_refs.pr_refs.length
    + packet.scope.external_resource_refs.length;
  if (linkCount === 0 && !options.goalLinked) {
    findings.push({
      code: "no_link",
      path: "scope",
      message: "packet links no todo, event, commit, PR or external resource; run the link command",
    });
  }

  for (const [key, value] of Object.entries(packet.boundary)) {
    if (value) {
      findings.push({ code: "boundary_flag_not_false", path: `boundary.${key}`, message: "boundary flags must be false" });
    }
  }

  checkText(raw, options.publicText, findings);
  return findings;
}
