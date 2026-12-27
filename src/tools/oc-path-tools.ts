/**
 * MCP tool `oc_path`: resolve, find, set and validate one value in a JSON, JSONC, JSONL, YAML or Markdown file by its oc:// address.
 * Registered in the opt-in `path` group (OMC_ENABLE_TOOLS=path). The parsers load on the first call of the tool, not at server
 * start (see ./oc-path/tool-run.ts). Reads and writes stay inside the project root when tool paths are restricted.
 */

import { z } from "zod";

const ACTIONS = ["resolve", "find", "set", "validate"] as const;

const ocPathSchemaShape = {
  action: z.enum(ACTIONS).describe("resolve, find, set or validate"),
  address: z.string().max(4096).describe("oc:// address, for example oc://config.jsonc/plugins/github/enabled"),
  value: z.string().optional().describe("set: the new value as text; coerced to the type of the existing value"),
  dryRun: z.boolean().optional().describe("set: return the unified diff and leave the file unchanged"),
  valueJson: z
    .boolean()
    .optional()
    .describe("set on JSON, JSONC or JSONL: parse value as a JSON value, so a null, object or array leaf can be replaced"),
};

const ocPathInput = z.object(ocPathSchemaShape);

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export const ocPathTool = {
  name: "oc_path",
  description:
    "Read or edit one value in a JSON, JSONC, JSONL, YAML or Markdown file by oc:// address (oc://FILE/section/item/field; in JSONL the section is the line, L3; in Markdown the frontmatter is oc://FILE/[frontmatter]/key). " +
    "Actions: resolve (the value at the address), find (every match of a pattern with *, **, {a,b}, [key=value] or $first/$last), " +
    "set (replace the value; dryRun returns the unified diff without writing; a value carrying the masking marker is refused; " +
    "on JSONL, address oc://FILE/+ appends a line), validate (the file parses). Only inside the project root when tool paths are restricted.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  schema: ocPathSchemaShape,
  handler: async (args: unknown): Promise<ToolResult> => {
    const parsed = ocPathInput.safeParse(args ?? {});
    if (!parsed.success) {
      return fail(parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; "));
    }
    const input = parsed.data;
    const { runOcPath } = await import("./oc-path/tool-run.js");
    return runOcPath(input);
  },
};
