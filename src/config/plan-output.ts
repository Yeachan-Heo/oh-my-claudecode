import { join, posix } from "path";
import type { PluginConfig } from "../shared/types.js";
import { validatePath } from "../lib/worktree-paths.js";

export const DEFAULT_PLAN_OUTPUT_DIRECTORY = ".omc/plans";
export const DEFAULT_PLAN_OUTPUT_FILENAME_TEMPLATE = "{{name}}.md";

export type PlanOutputKind = "autopilot-impl" | "open-questions";

function sanitizePlanOutputSegment(value: string): string {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replace(/\.\./g, "")
    .replace(/[\/]/g, "-")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return sanitized || "plan";
}

/** A setting counts only when it is text. Any other JSON type, such as a number or an array, is ignored. */
function textSetting(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim() || undefined;
}

export function getPlanOutputDirectory(config?: PluginConfig): string {
  const directory = textSetting(config?.planOutput?.directory);
  if (!directory) return DEFAULT_PLAN_OUTPUT_DIRECTORY;

  try {
    validatePath(directory);
    return directory;
  } catch {
    return DEFAULT_PLAN_OUTPUT_DIRECTORY;
  }
}

export function getPlanOutputFilenameTemplate(config?: PluginConfig): string {
  const template = textSetting(config?.planOutput?.filenameTemplate);
  if (!template) return DEFAULT_PLAN_OUTPUT_FILENAME_TEMPLATE;

  if (
    template.includes("/") ||
    template.includes("\\") ||
    template.includes("..")
  ) {
    return DEFAULT_PLAN_OUTPUT_FILENAME_TEMPLATE;
  }

  return template;
}

export function resolvePlanOutputFilename(
  kind: string,
  config?: PluginConfig,
): string {
  const safeKind = sanitizePlanOutputSegment(kind);
  const template = getPlanOutputFilenameTemplate(config);
  const rendered = template
    .replaceAll("{{name}}", safeKind)
    .replaceAll("{{kind}}", safeKind)
    .trim();

  const fallback = DEFAULT_PLAN_OUTPUT_FILENAME_TEMPLATE.replace(
    "{{name}}",
    safeKind,
  );
  const filename = rendered || fallback;

  if (
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("..")
  ) {
    return fallback;
  }

  return filename;
}

export function resolvePlanOutputPath(
  kind: string,
  config?: PluginConfig,
): string {
  return posix.join(
    getPlanOutputDirectory(config),
    resolvePlanOutputFilename(kind, config),
  );
}

export function resolvePlanOutputAbsolutePath(
  directory: string,
  kind: string,
  config?: PluginConfig,
): string {
  return join(directory, resolvePlanOutputPath(kind, config));
}

export function resolveAutopilotPlanPath(config?: PluginConfig): string {
  return resolvePlanOutputPath("autopilot-impl", config);
}

export function resolveOpenQuestionsPlanPath(config?: PluginConfig): string {
  return resolvePlanOutputPath("open-questions", config);
}
