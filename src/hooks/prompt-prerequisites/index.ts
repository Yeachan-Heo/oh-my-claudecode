import { isAbsolute, normalize, relative, resolve } from "node:path";
import { clearModeStateFile, readModeState, writeModeState } from "../../lib/mode-state-io.js";
import type { PluginConfig } from "../../shared/types.js";

export type PromptPrerequisiteSectionKind =
  | "memory"
  | "skills"
  | "verifyFirst"
  | "context";

export interface PromptPrerequisiteSection {
  kind: PromptPrerequisiteSectionKind;
  heading: string;
  content: string;
}

export interface PromptPrerequisiteParseResult {
  sections: PromptPrerequisiteSection[];
  requiredToolCalls: string[];
  requiredFilePaths: string[];
}

export interface PromptPrerequisiteState {
  active: boolean;
  session_id?: string;
  execution_keywords: string[];
  required_tool_calls: string[];
  required_file_paths: string[];
  completed_tool_calls: string[];
  completed_file_paths: string[];
  created_at: string;
  updated_at: string;
}

export interface PromptPrerequisiteConfig {
  enabled: boolean;
  sectionNames: Record<PromptPrerequisiteSectionKind, string[]>;
  blockingTools: string[];
  executionKeywords: string[];
}

export interface PromptPrerequisiteProgress {
  toolSatisfied?: string | null;
  fileSatisfied?: string | null;
  remainingToolCalls: string[];
  remainingFilePaths: string[];
  isComplete: boolean;
}

const STATE_MODE = "prompt-prerequisites";
const EXIT_HINT = "To leave this gate, run the cancel skill (Skill tool, skill \"cancel\") or call state_clear.";

const DEFAULT_SECTION_NAMES: Record<PromptPrerequisiteSectionKind, string[]> = {
  memory: ["MÉMOIRE", "MEMOIRE", "MEMORY"],
  skills: ["SKILLS"],
  verifyFirst: ["VERIFY-FIRST", "VERIFY FIRST", "VERIFY_FIRST"],
  context: ["CONTEXT"],
};

const DEFAULT_BLOCKING_TOOLS = ["Edit", "MultiEdit", "Write", "Agent", "Task"];
const DEFAULT_EXECUTION_KEYWORDS = ["ralph", "autopilot"];

const HEADING_PATTERN = /^#{1,6}\s+(.+?)\s*$/gm;
const FILE_PATH_PATTERN =
  /(?:(?:^|\s|["'`(]))(\.{1,2}\/[^\s"'`)<>\]]+|\/[^\s"'`)<>\]]+|(?:[A-Za-z0-9_.-]+\/){1,}[A-Za-z0-9_.-]+)(?=$|\s|["'`),:;\]])/gm;

function normalizeHeading(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

// CommonMark: a backtick fence's info string holds no backtick, and a closing
// fence holds only fence characters.
const FENCE_OPEN_PATTERN = /^\s*(?:(`{3,})[^`]*$|(~{3,}))/;
const FENCE_CLOSE_PATTERN = /^\s*(`{3,}|~{3,})\s*$/;

// Blanks out fenced code blocks, keeping every line length so match offsets
// still point into the original prompt text.
function maskFencedCodeBlocks(text: string): string {
  let openFence: string | null = null;
  return text
    .split("\n")
    .map((line) => {
      if (openFence === null) {
        const opening = FENCE_OPEN_PATTERN.exec(line);
        if (opening === null) {
          return line;
        }
        openFence = opening[1] ?? opening[2] ?? null;
      } else {
        const closing = FENCE_CLOSE_PATTERN.exec(line)?.[1];
        if (closing !== undefined && closing[0] === openFence[0] && closing.length >= openFence.length) {
          openFence = null;
        }
      }
      return " ".repeat(line.length);
    })
    .join("\n");
}

// Opt-in, off by default: with OMC_PROMPT_PREREQUISITES_SKIP_FENCES=1 a heading inside a fenced
// code block is not a section heading. Masking can hide required sections: a fence left open hides
// every later section. Unset, a heading inside a fence counts, as on dev. Read at call time so tests
// can toggle it.
function skipFencedHeadings(): boolean {
  return process.env.OMC_PROMPT_PREREQUISITES_SKIP_FENCES === "1";
}

function normalizePath(value: string): string {
  return value.trim().replace(/^[("'`]+/, "").replace(/[)"'`.,;:!?]+$/, "");
}

function canonicalizeFilePath(directory: string, value: string): string {
  const normalized = normalize(value);
  return isAbsolute(normalized) ? relative(directory, normalized) : normalized;
}

// Opt-in, off by default: with OMC_PROMPT_PREREQUISITES_SLASH_COMMANDS=1 a single-segment
// absolute token such as "/ralph" or "/Makefile" (no extension) is a slash command, not a file.
// Read at call time so tests can toggle it.
function slashCommandsAreNotPaths(): boolean {
  return process.env.OMC_PROMPT_PREREQUISITES_SLASH_COMMANDS === "1";
}

function isLikelyPath(value: string): boolean {
  if (!value) return false;
  if (/^https?:\/\//i.test(value)) return false;
  if (value.startsWith("#")) return false;
  if (value.includes("://")) return false;
  // Require an explicit path prefix to avoid false positives on
  // slash-separated English words like "read/write", "input/output".
  if (value.startsWith("./") || value.startsWith("../")) return true;
  if (value.startsWith("/")) {
    if (!slashCommandsAreNotPaths()) return true;
    return value.slice(1).includes("/") || /\.[a-z0-9]{1,10}$/i.test(value);
  }
  // For bare relative paths (e.g. "src/foo.ts"), require a recognisable
  // file extension in the last segment to distinguish from natural language.
  const lastSegment = value.split("/").pop() || "";
  return /\.[a-z0-9]{1,10}$/i.test(lastSegment);
}

export function getPromptPrerequisiteConfig(
  config?: PluginConfig,
): PromptPrerequisiteConfig {
  const raw = config?.promptPrerequisites;

  return {
    enabled: raw?.enabled !== false,
    sectionNames: {
      memory: dedupe([...(raw?.sectionNames?.memory ?? []), ...DEFAULT_SECTION_NAMES.memory]),
      skills: dedupe([...(raw?.sectionNames?.skills ?? []), ...DEFAULT_SECTION_NAMES.skills]),
      verifyFirst: dedupe([
        ...(raw?.sectionNames?.verifyFirst ?? []),
        ...DEFAULT_SECTION_NAMES.verifyFirst,
      ]),
      context: dedupe([...(raw?.sectionNames?.context ?? []), ...DEFAULT_SECTION_NAMES.context]),
    },
    blockingTools: dedupe(raw?.blockingTools?.length ? raw.blockingTools : DEFAULT_BLOCKING_TOOLS),
    executionKeywords: dedupe(
      raw?.executionKeywords?.length ? raw.executionKeywords : DEFAULT_EXECUTION_KEYWORDS,
    ),
  };
}

function getSectionKind(
  heading: string,
  config: PromptPrerequisiteConfig,
): PromptPrerequisiteSectionKind | null {
  const normalized = normalizeHeading(heading);
  for (const [kind, aliases] of Object.entries(config.sectionNames) as Array<
    [PromptPrerequisiteSectionKind, string[]]
  >) {
    if (aliases.some((alias) => normalizeHeading(alias) === normalized)) {
      return kind;
    }
  }
  return null;
}

export function parsePromptPrerequisiteSections(
  promptText: string,
  config: PromptPrerequisiteConfig,
): PromptPrerequisiteParseResult {
  const sections: PromptPrerequisiteSection[] = [];
  const headingSource = skipFencedHeadings() ? maskFencedCodeBlocks(promptText) : promptText;
  const matches = [...headingSource.matchAll(HEADING_PATTERN)];

  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const heading = match[1]?.trim() ?? "";
    const kind = getSectionKind(heading, config);
    if (!kind || match.index === undefined) {
      continue;
    }

    const start = match.index + match[0].length;
    const end = index + 1 < matches.length && matches[index + 1].index !== undefined
      ? matches[index + 1].index!
      : promptText.length;
    const content = promptText.slice(start, end).trim();
    if (!content) {
      continue;
    }

    sections.push({ kind, heading, content });
  }

  const requiredToolCalls = dedupe(sections.flatMap((section) => extractRequiredToolCalls(section.content)));
  const requiredFilePaths = dedupe(sections.flatMap((section) => extractFilePaths(section.content)));

  return {
    sections,
    requiredToolCalls,
    requiredFilePaths,
  };
}

export function extractRequiredToolCalls(content: string): string[] {
  const required: string[] = [];
  if (/\bnotepad_read\b/i.test(content)) {
    required.push("notepad_read");
  }
  if (/\bproject_memory_read\b/i.test(content)) {
    required.push("project_memory_read");
  }
  if (/\bsupermemory(?:\s+|_)?search\b|\bmcp__supermemory__search\b/i.test(content)) {
    required.push("supermemory.search");
  }
  return required;
}

export function extractFilePaths(content: string): string[] {
  const paths: string[] = [];
  for (const match of content.matchAll(FILE_PATH_PATTERN)) {
    const candidate = normalizePath(match[1] ?? "");
    if (isLikelyPath(candidate)) {
      paths.push(candidate);
    }
  }
  return dedupe(paths);
}

export function shouldEnforcePromptPrerequisites(
  keywords: string[],
  parseResult: PromptPrerequisiteParseResult,
  config: PromptPrerequisiteConfig,
): boolean {
  if (!config.enabled) {
    return false;
  }

  if (!keywords.some((keyword) => config.executionKeywords.includes(keyword))) {
    return false;
  }

  return parseResult.requiredToolCalls.length > 0 || parseResult.requiredFilePaths.length > 0;
}

export function readPromptPrerequisiteState(
  directory: string,
  sessionId?: string,
): PromptPrerequisiteState | null {
  return readModeState<PromptPrerequisiteState>(STATE_MODE, directory, sessionId);
}

export function clearPromptPrerequisiteState(
  directory: string,
  sessionId?: string,
): boolean {
  return clearModeStateFile(STATE_MODE, directory, sessionId);
}

export function activatePromptPrerequisiteState(
  directory: string,
  sessionId: string | undefined,
  executionKeywords: string[],
  parseResult: PromptPrerequisiteParseResult,
): PromptPrerequisiteState | null {
  if (parseResult.requiredToolCalls.length === 0 && parseResult.requiredFilePaths.length === 0) {
    clearPromptPrerequisiteState(directory, sessionId);
    return null;
  }

  const now = new Date().toISOString();
  const state: PromptPrerequisiteState = {
    active: true,
    session_id: sessionId,
    execution_keywords: executionKeywords,
    required_tool_calls: parseResult.requiredToolCalls,
    required_file_paths: dedupe(parseResult.requiredFilePaths.map((path) => resolve(directory, path))),
    completed_tool_calls: [],
    completed_file_paths: [],
    created_at: now,
    updated_at: now,
  };

  return writeModeState(STATE_MODE, state as unknown as Record<string, unknown>, directory, sessionId)
    ? state
    : null;
}

export function buildPromptPrerequisiteReminder(
  state: PromptPrerequisiteState,
): string {
  const toolList = state.required_tool_calls.length > 0
    ? state.required_tool_calls.map((tool) => `- Call \`${tool}\``).join("\n")
    : "";
  const fileList = state.required_file_paths.length > 0
    ? state.required_file_paths.map((path) => `- Read \`${path}\``).join("\n")
    : "";

  return `<system-reminder>
[BLOCKING PREREQUISITE GATE]
This prompt declared prerequisite context. Before any Edit/Write/Agent/Task tool use, you MUST satisfy every prerequisite below.

Required MCP/tool calls:
${toolList || "- None"}

Required file reads:
${fileList || "- None"}

Do the prerequisite reads first. Do not edit files. Do not spawn/delegate agents until the list is complete.
</system-reminder>`;
}

export function isPromptPrerequisiteBlockingTool(
  toolName: string | undefined,
  config: PromptPrerequisiteConfig,
): boolean {
  return Boolean(toolName && config.blockingTools.includes(toolName));
}

function matchesToolRequirement(toolName: string | undefined, requiredTool: string): boolean {
  if (!toolName) {
    return false;
  }

  const normalizedTool = toolName.toLowerCase();
  switch (requiredTool) {
    case "notepad_read":
      return normalizedTool === "notepad_read" || normalizedTool.endsWith("__notepad_read");
    case "project_memory_read":
      return normalizedTool === "project_memory_read" || normalizedTool.endsWith("__project_memory_read");
    case "supermemory.search":
      return normalizedTool === "supermemory_search"
        || normalizedTool === "supermemory.search"
        || /supermemory.*search/i.test(toolName);
    default:
      return normalizedTool === requiredTool.toLowerCase();
  }
}

function extractReadFilePath(toolName: string | undefined, toolInput: unknown): string | null {
  if ((toolName || "").toLowerCase() !== "read") {
    return null;
  }

  if (!toolInput || typeof toolInput !== "object") {
    return null;
  }

  const input = toolInput as Record<string, unknown>;
  const filePath = input.file_path ?? input.path;
  return typeof filePath === "string" && filePath.trim().length > 0 ? filePath.trim() : null;
}

export function recordPromptPrerequisiteProgress(
  directory: string,
  sessionId: string | undefined,
  toolName: string | undefined,
  toolInput: unknown,
): PromptPrerequisiteProgress | null {
  const state = readPromptPrerequisiteState(directory, sessionId);
  if (!state?.active) {
    return null;
  }

  let toolSatisfied: string | null = null;
  let fileSatisfied: string | null = null;

  for (const requiredTool of state.required_tool_calls) {
    if (!state.completed_tool_calls.includes(requiredTool) && matchesToolRequirement(toolName, requiredTool)) {
      state.completed_tool_calls = dedupe([...state.completed_tool_calls, requiredTool]);
      toolSatisfied = requiredTool;
    }
  }

  const readPath = extractReadFilePath(toolName, toolInput);
  if (readPath) {
    const canonicalRead = canonicalizeFilePath(directory, readPath);
    for (const requiredPath of state.required_file_paths) {
      if (!state.completed_file_paths.includes(requiredPath) && canonicalRead === canonicalizeFilePath(directory, requiredPath)) {
        state.completed_file_paths = dedupe([...state.completed_file_paths, requiredPath]);
        fileSatisfied = requiredPath;
      }
    }
  }

  const remainingToolCalls = state.required_tool_calls.filter(
    (requiredTool) => !state.completed_tool_calls.includes(requiredTool),
  );
  const remainingFilePaths = state.required_file_paths.filter(
    (requiredPath) => !state.completed_file_paths.includes(requiredPath),
  );
  const isComplete = remainingToolCalls.length === 0 && remainingFilePaths.length === 0;

  if (isComplete) {
    clearPromptPrerequisiteState(directory, sessionId);
  } else if (toolSatisfied || fileSatisfied) {
    state.updated_at = new Date().toISOString();
    writeModeState(STATE_MODE, state as unknown as Record<string, unknown>, directory, sessionId);
  }

  return {
    toolSatisfied,
    fileSatisfied,
    remainingToolCalls,
    remainingFilePaths,
    isComplete,
  };
}

export function getRemainingPromptPrerequisites(
  state: PromptPrerequisiteState,
): { remainingToolCalls: string[]; remainingFilePaths: string[] } {
  return {
    remainingToolCalls: state.required_tool_calls.filter(
      (requiredTool) => !state.completed_tool_calls.includes(requiredTool),
    ),
    remainingFilePaths: state.required_file_paths.filter(
      (requiredPath) => !state.completed_file_paths.includes(requiredPath),
    ),
  };
}

export function buildPromptPrerequisiteDenyReason(
  state: PromptPrerequisiteState,
  toolName: string | undefined,
): string {
  const remaining = getRemainingPromptPrerequisites(state);
  const toolBits = remaining.remainingToolCalls.length > 0
    ? `Missing tool calls: ${remaining.remainingToolCalls.join(", ")}.`
    : "";
  const fileBits = remaining.remainingFilePaths.length > 0
    ? `Missing file reads: ${remaining.remainingFilePaths.join(", ")}.`
    : "";

  return `[PROMPT PREREQUISITES] Blocking ${toolName || "tool"} until prompt prerequisites are completed. ${toolBits} ${fileBits} ${EXIT_HINT}`.trim();
}
