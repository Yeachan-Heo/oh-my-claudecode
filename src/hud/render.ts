/**
 * OMC HUD - Main Renderer
 *
 * Composes statusline output from render context.
 */

import type { HudRenderContext, HudConfig, LayoutConfig } from "./types.js";
import { DEFAULT_HUD_CONFIG, DEFAULT_ELEMENT_ORDER, DEFAULT_HUD_LABELS } from "./types.js";
import { bold, dim } from "./colors.js";
import { renderMetrics } from "./elements/metrics.js";
import { isRuntimePackageLocal } from "../lib/version.js";
import { stringWidth, getCharWidth, characterAt } from "../utils/string-width.js";
import { renderRalph } from "./elements/ralph.js";
import {
  renderAgentsByFormat,
  renderAgentsMultiLine,
} from "./elements/agents.js";
import { renderTodosWithCurrent } from "./elements/todos.js";
import { renderSkills, renderLastSkill } from "./elements/skills.js";
import { renderContext, renderContextWithBar } from "./elements/context.js";
import { renderBackground } from "./elements/background.js";
import { renderPrd } from "./elements/prd.js";
import {
  renderRateLimits,
  renderRateLimitsWithBar,
  renderRateLimitsError,
  renderApiKeyUsageHint,
  renderCustomBuckets,
} from "./elements/limits.js";
import { renderPermission } from "./elements/permission.js";
import { renderThinking } from "./elements/thinking.js";
import { renderSession } from "./elements/session.js";
import { renderTokenUsage } from "./elements/token-usage.js";
import { renderEnterpriseCost } from "./elements/enterprise-cost.js";
import { renderCostForecast } from "./elements/cost-forecast.js";
import { renderPromptTime } from "./elements/prompt-time.js";
import { renderAutopilot } from "./elements/autopilot.js";
import { renderCwd } from "./elements/cwd.js";
import { renderHostname } from "./elements/hostname.js";
import { renderAccount } from "./elements/account.js";
import { noticeCommandOf, renderAccountPool } from "./accounts-pool.js";
import { renderGitRepo, renderGitBranch, renderGitStatus } from "./elements/git.js";
import { renderMultiRepo } from "./elements/multi-repo.js";
import { renderModel } from "./elements/model.js";
import { renderEffort } from "./elements/effort.js";
import { renderApiKeySource } from "./elements/api-key-source.js";
import { renderCallCounts } from "./elements/call-counts.js";
import {
  renderContextLimitWarning,
  renderPayloadLimitWarning,
} from "./elements/context-warning.js";
import { renderUpdateHints } from "./elements/update-hint.js";
import { renderMissionBoard } from "./mission-board.js";
import { renderSessionSummary } from "./elements/session-summary.js";
import { renderLastTool } from "./elements/last-tool.js";
import { renderJev } from "./elements/jev.js";
import { renderAttention } from "./elements/attention.js";
import { renderCheckQueue } from "./elements/check-queue.js";

/**
 * ANSI escape sequence regex (matches the sequences stripped by stringWidth).
 * Used to skip escape codes when measuring/truncating visible width.
 */
const ANSI_REGEX = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/;
const ANSI_STICKY = new RegExp(ANSI_REGEX.source, "y");

interface VisibleUnit {
  /** Escape sequences right before the character. */
  ansi: string;
  char: string;
}

/**
 * Split a line into visible code points while attaching any preceding ANSI
 * escape sequences, so emoji sequences can be matched across escapes.
 */
function scanVisibleUnits(line: string): VisibleUnit[] {
  const units: VisibleUnit[] = [];
  let pendingAnsi = "";
  let i = 0;

  while (i < line.length) {
    ANSI_STICKY.lastIndex = i;
    const ansiMatch = ANSI_STICKY.exec(line);
    if (ansiMatch) {
      pendingAnsi += ansiMatch[0];
      i += ansiMatch[0].length;
      continue;
    }

    const codePoint = line.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    units.push({ ansi: pendingAnsi, char });
    pendingAnsi = "";
    i += char.length;
  }

  return units;
}

const PLAIN_SEPARATOR = " | ";
const DIM_SEPARATOR = dim(PLAIN_SEPARATOR);

function buildMainElementOrder(elementOrder: string[] | undefined): string[] {
  if (!Array.isArray(elementOrder) || elementOrder.length === 0) {
    return DEFAULT_ELEMENT_ORDER.main;
  }

  const known = new Set(DEFAULT_ELEMENT_ORDER.main);
  const seen = new Set<string>();
  const configured = elementOrder.filter((name) => {
    if (!known.has(name) || seen.has(name)) {
      return false;
    }
    seen.add(name);
    return true;
  });

  const remaining = DEFAULT_ELEMENT_ORDER.main.filter(
    (name) => !configured.includes(name),
  );

  return [...configured, ...remaining];
}

/**
 * Truncate a single line to a maximum visual width, preserving ANSI escape codes.
 * When the visible content exceeds maxWidth columns, it is truncated with an ellipsis.
 *
 * @param line - The line to truncate (may contain ANSI codes)
 * @param maxWidth - Maximum visual width in terminal columns
 * @returns Truncated line that fits within maxWidth visible columns
 */
export function truncateLineToMaxWidth(line: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (stringWidth(line) <= maxWidth) return line;

  const ELLIPSIS = "...";
  const ellipsisWidth = 3;
  const targetWidth = Math.max(0, maxWidth - ellipsisWidth);

  const units = scanVisibleUnits(line);
  const visible = units.map((unit) => unit.char).join("");

  let visibleWidth = 0;
  let result = "";
  let hasAnsi = false;
  let unitIndex = 0;
  let visibleIndex = 0;

  while (visibleIndex < visible.length) {
    // Read the full character (handles surrogate pairs and emoji sequences)
    const char = characterAt(visible, visibleIndex);
    const charWidth = getCharWidth(char);

    if (visibleWidth + charWidth > targetWidth) break;

    let consumed = 0;
    while (consumed < char.length && unitIndex < units.length) {
      const unit = units[unitIndex];
      result += unit.ansi + unit.char;
      if (unit.ansi) hasAnsi = true;
      consumed += unit.char.length;
      unitIndex += 1;
    }

    visibleWidth += charWidth;
    visibleIndex += char.length;
  }

  // Keep the escape codes right before the cut: they can close a hyperlink.
  const ansiAtCut = units[unitIndex]?.ansi;
  if (ansiAtCut) {
    result += ansiAtCut;
    hasAnsi = true;
  }

  // Append ANSI reset before ellipsis if any escape codes were seen,
  // to prevent color/style bleed into subsequent terminal output
  const reset = hasAnsi ? "\x1b[0m" : "";
  return result + reset + ELLIPSIS;
}

/**
 * Wrap a single line at HUD separator boundaries so each wrapped line
 * fits within maxWidth visible columns.
 *
 * Falls back to truncation when:
 * - no separator is present
 * - any single segment exceeds maxWidth
 */
function wrapLineToMaxWidth(line: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [""];
  if (stringWidth(line) <= maxWidth) return [line];

  const separator = line.includes(DIM_SEPARATOR)
    ? DIM_SEPARATOR
    : line.includes(PLAIN_SEPARATOR)
      ? PLAIN_SEPARATOR
      : null;

  if (!separator) {
    return [truncateLineToMaxWidth(line, maxWidth)];
  }

  const segments = line.split(separator);
  if (segments.length <= 1) {
    return [truncateLineToMaxWidth(line, maxWidth)];
  }

  const wrapped: string[] = [];
  let current = segments[0] ?? "";

  for (let i = 1; i < segments.length; i += 1) {
    const nextSegment = segments[i] ?? "";
    const candidate = `${current}${separator}${nextSegment}`;

    if (stringWidth(candidate) <= maxWidth) {
      current = candidate;
      continue;
    }

    if (stringWidth(current) > maxWidth) {
      wrapped.push(truncateLineToMaxWidth(current, maxWidth));
    } else {
      wrapped.push(current);
    }

    current = nextSegment;
  }

  if (stringWidth(current) > maxWidth) {
    wrapped.push(truncateLineToMaxWidth(current, maxWidth));
  } else {
    wrapped.push(current);
  }

  return wrapped;
}

/**
 * Apply maxWidth behavior by mode.
 */
function applyMaxWidthByMode(
  lines: string[],
  maxWidth: number | undefined,
  wrapMode: "truncate" | "wrap" | undefined,
): string[] {
  if (!maxWidth || maxWidth <= 0) return lines;

  if (wrapMode === "wrap") {
    return lines.flatMap((line) => wrapLineToMaxWidth(line, maxWidth));
  }

  return lines.map((line) => truncateLineToMaxWidth(line, maxWidth));
}

/**
 * Limit output lines to prevent input field shrinkage (Issue #222).
 * Trims lines from the end while preserving the first (header) line.
 *
 * @param lines - Array of output lines
 * @param maxLines - Maximum number of lines to output (uses DEFAULT_HUD_CONFIG if not specified)
 * @returns Trimmed array of lines
 */
export function limitOutputLines(lines: string[], maxLines?: number): string[] {
  const limit = Math.max(
    1,
    maxLines ?? DEFAULT_HUD_CONFIG.elements.maxOutputLines,
  );
  if (lines.length <= limit) {
    return lines;
  }
  const truncatedCount = lines.length - limit + 1;
  return [...lines.slice(0, limit - 1), `... (+${truncatedCount} lines)`];
}

/**
 * Render the complete statusline (single or multi-line)
 */
export async function render(
  context: HudRenderContext,
  config: HudConfig,
): Promise<string> {
  const { elements: enabledElements } = config;
  const hudLabels = config.labels ?? DEFAULT_HUD_LABELS;

  // ── Render all elements into maps ──────────────────────────────────
  // Each element is rendered independently and stored by name.
  // The layout (or DEFAULT_ELEMENT_ORDER) determines final ordering.
  const rendered = new Map<string, string>();
  const renderedDetail = new Map<string, string[]>();

  // -- line1-group elements (default: git info line) --

  if (enabledElements.hostname) {
    const hostnameElement = renderHostname();
    if (hostnameElement) rendered.set("hostname", hostnameElement);
  }

  if (enabledElements.cwd) {
    const cwdElement = renderCwd(
      context.cwd,
      enabledElements.cwdFormat || "relative",
      enabledElements.useHyperlinks ?? false,
    );
    if (cwdElement) rendered.set("cwd", cwdElement);
  }

  // Multi-repo parent dir: replace the per-repo chips with a single
  // workspace summary. When cwd is itself a git repo, renderMultiRepo
  // returns null and the normal git elements take over.
  const multiRepoElement = enabledElements.gitRepo
    ? renderMultiRepo(context.cwd)
    : null;

  if (multiRepoElement) {
    rendered.set("gitRepo", multiRepoElement);
  } else {
    if (enabledElements.gitRepo) {
      const gitRepoElement = renderGitRepo(context.cwd);
      if (gitRepoElement) rendered.set("gitRepo", gitRepoElement);
    }

    if (enabledElements.gitBranch) {
      const gitBranchElement = renderGitBranch(context.cwd);
      if (gitBranchElement) rendered.set("gitBranch", gitBranchElement);
    }

    if (enabledElements.gitStatus) {
      const gitStatusElement = renderGitStatus(context.cwd, hudLabels);
      if (gitStatusElement) rendered.set("gitStatus", gitStatusElement);
    }
  }

  const modelSource = enabledElements.modelFormat === 'full'
    ? context.modelId ?? context.modelName
    : context.modelName;
  if (enabledElements.model && modelSource) {
    const modelElement = renderModel(
      modelSource,
      enabledElements.modelFormat,
      hudLabels,
      enabledElements.modelBrackets !== false,
    );
    if (modelElement) rendered.set("model", modelElement);
  }

  if (enabledElements.effort) {
    const effortElement = renderEffort(context.effortLevel);
    if (effortElement) rendered.set("effort", effortElement);
  }

  if (
    enabledElements.updateNotification !== false &&
    context.claudeCodeUpdateAvailable
  ) {
    const versionTag = context.claudeCodeVersion
      ? `#${context.claudeCodeVersion}`
      : "";
    rendered.set(
      "claudeLabel",
      bold(
        `[Claude${versionTag}] -> ${context.claudeCodeUpdateAvailable} claude update`,
      ),
    );
  }

  if (enabledElements.apiKeySource && context.apiKeySource) {
    const keySource = renderApiKeySource(context.apiKeySource);
    if (keySource) rendered.set("apiKeySource", keySource);
  }

  // The login account of this config directory is not the pool account of an account session: its label is left out there, whether or not the pool line is shown.
  if (enabledElements.account && !context.accountSession) {
    const accountElement = renderAccount();
    if (accountElement) rendered.set("account", accountElement);
  }

  if (enabledElements.profile && context.profileName) {
    rendered.set("profile", bold(`profile:${context.profileName}`));
  }

  // -- main-group elements (default: main statusline) --

  if (enabledElements.omcLabel) {
    const localSuffix = isRuntimePackageLocal() ? "L" : "";
    const versionTag = context.omcVersion
      ? `#${context.omcVersion}${localSuffix}`
      : (localSuffix ? `#${localSuffix}` : "");
    if (enabledElements.updateNotification !== false && context.updateAvailable) {
      rendered.set(
        "omcLabel",
        bold(`[OMC${versionTag}] -> ${context.updateAvailable} omc update`),
      );
    } else {
      rendered.set("omcLabel", bold(`[OMC${versionTag}]`));
    }
  }

  // Determine effective enterprise mode before rendering limits: only real
  // enterprise accounts replace token-window limits with enterprise cost.
  const isEnterprise = enabledElements.enterpriseMode !== undefined
    ? enabledElements.enterpriseMode
    : (
        (context.subscriptionType ?? '').toLowerCase() === 'enterprise' ||
        /claude_zero/i.test(context.rateLimitTier ?? '')
      );

  // Rate limits (5h and weekly) - data takes priority over error indicator.
  // Enterprise cost data only replaces token-window limits for accounts that
  // are actually enterprise/claude_zero. Anthropic may include zero-dollar
  // enterprise fields for non-enterprise paid plans; those must still show
  // normal 5h/wk limits.
  const enterpriseCostReplacesRateLimits =
    isEnterprise &&
    context.rateLimitsResult?.rateLimits?.enterpriseSpentUsd !== undefined;
  if (enabledElements.rateLimits && context.rateLimitsResult && !enterpriseCostReplacesRateLimits) {
    if (context.rateLimitsResult.rateLimits) {
      const stale = context.rateLimitsResult.stale;
      const limits = enabledElements.useBars
        ? renderRateLimitsWithBar(
            context.rateLimitsResult.rateLimits,
            undefined,
            stale,
          )
        : renderRateLimits(context.rateLimitsResult.rateLimits, stale);
      if (limits) rendered.set("rateLimits", limits);
    } else {
      const errorIndicator = renderRateLimitsError(context.rateLimitsResult);
      if (errorIndicator) {
        rendered.set("rateLimits", errorIndicator);
      } else {
        const hint = renderApiKeyUsageHint(
          context.rateLimitsResult,
          context.apiKeyMode ?? false,
          config.rateLimitsProvider?.type === "custom",
        );
        if (hint) rendered.set("rateLimits", hint);
      }
    }
  }

  if (context.customBuckets) {
    const thresholdPercent =
      config.rateLimitsProvider?.resetsAtDisplayThresholdPercent;
    const custom = renderCustomBuckets(context.customBuckets, thresholdPercent);
    if (custom) rendered.set("customBuckets", custom);
  }

  if (enabledElements.permissionStatus && context.pendingPermission) {
    const permission = renderPermission(context.pendingPermission);
    if (permission) rendered.set("permission", permission);
  }

  if (enabledElements.thinking && context.thinkingState) {
    const thinking = renderThinking(
      context.thinkingState,
      enabledElements.thinkingFormat,
      hudLabels,
    );
    if (thinking) rendered.set("thinking", thinking);
  }

  if (enabledElements.promptTime) {
    const prompt = renderPromptTime(context.promptTime, new Date());
    if (prompt) rendered.set("promptTime", prompt);
  }

  if (enabledElements.sessionHealth && context.sessionHealth) {
    const showDuration = enabledElements.showSessionDuration ?? true;
    if (showDuration) {
      const displayMode = enabledElements.sessionDisplay ?? 'duration';
      const session = renderSession(context.sessionHealth, displayMode, context.sessionId);
      if (session) rendered.set("session", session);
    }
  }

  if (isEnterprise && enabledElements.showEnterpriseCost !== false) {
    const stale = context.rateLimitsResult?.stale;
    const cost = renderEnterpriseCost(
      context.rateLimitsResult?.rateLimits,
      stale,
    );
    if (cost) {
      rendered.set("enterpriseCost", cost);
    } else if (enabledElements.showTokens === true) {
      // Enterprise but no cost data — fall back to token usage
      const tokenUsage = renderTokenUsage(
        context.lastRequestTokenUsage,
        context.sessionTotalTokens,
        hudLabels,
      );
      if (tokenUsage) rendered.set("tokens", tokenUsage);
    }
  } else if (enabledElements.showTokens === true) {
    const tokenUsage = renderTokenUsage(
      context.lastRequestTokenUsage,
      context.sessionTotalTokens,
      hudLabels,
    );
    if (tokenUsage) rendered.set("tokens", tokenUsage);
  }

  if (context.costForecast) {
    const costForecast = renderCostForecast(context.costForecast);
    if (costForecast) rendered.set("costForecast", costForecast);
  }

  if (enabledElements.ralph && context.ralph) {
    const ralph = renderRalph(context.ralph, config.thresholds, hudLabels);
    if (ralph) rendered.set("ralph", ralph);
  }

  if (enabledElements.autopilot && context.autopilot) {
    const autopilot = renderAutopilot(context.autopilot, config.thresholds);
    if (autopilot) rendered.set("autopilot", autopilot);
  }

  if (enabledElements.prdStory && context.prd) {
    const prd = renderPrd(context.prd);
    if (prd) rendered.set("prd", prd);
  }

  if (enabledElements.activeSkills) {
    const skills = renderSkills(
      context.ralph,
      (enabledElements.lastSkill ?? true) ? context.lastSkill : null,
    );
    if (skills) rendered.set("skills", skills);
  }

  if ((enabledElements.lastSkill ?? true) && !enabledElements.activeSkills) {
    const lastSkillElement = renderLastSkill(context.lastSkill);
    if (lastSkillElement) rendered.set("lastSkill", lastSkillElement);
  }

  if (enabledElements.contextBar) {
    const ctx = enabledElements.useBars
      ? renderContextWithBar(
          context.contextPercent,
          config.thresholds,
          10,
          context.contextDisplayScope,
          hudLabels,
        )
      : renderContext(
          context.contextPercent,
          config.thresholds,
          context.contextDisplayScope,
          hudLabels,
        );
    if (ctx) rendered.set("contextBar", ctx);
  }

  // Active agents - handle multi-line format specially
  if (enabledElements.agents) {
    const format = enabledElements.agentsFormat || "codes";

    if (format === "multiline") {
      const maxLines = enabledElements.agentsMaxLines || 5;
      const result = renderAgentsMultiLine(context.activeAgents, maxLines);
      if (result.headerPart) rendered.set("agents", result.headerPart);
      if (result.detailLines.length > 0) {
        renderedDetail.set("agents", result.detailLines);
      }
    } else {
      const agents = renderAgentsByFormat(context.activeAgents, format);
      if (agents) rendered.set("agents", agents);
    }
  }

  if (enabledElements.backgroundTasks) {
    const bg = renderBackground(context.backgroundTasks, hudLabels);
    if (bg) rendered.set("background", bg);
  }

  if (enabledElements.checkQueue) {
    const queue = renderCheckQueue(context.checkQueue ?? null, hudLabels);
    if (queue) rendered.set("checkQueue", queue);
  }

  const showCounts = enabledElements.showCallCounts ?? true;
  if (showCounts) {
    const counts = renderCallCounts(
      context.toolCallCount,
      context.agentCallCount,
      context.skillCallCount,
      enabledElements.callCountsFormat ?? 'auto',
      hudLabels,
    );
    if (counts) rendered.set("callCounts", counts);
  }

  if (enabledElements.showLastTool === true) {
    const tool = renderLastTool(context.lastToolName ?? null);
    if (tool) rendered.set("lastTool", tool);
  }

  if (enabledElements.sessionSummary && context.sessionSummary) {
    const summary = renderSessionSummary(context.sessionSummary);
    if (summary) rendered.set("sessionSummary", summary);
  }

  if (enabledElements.jev && context.jevState) {
    const jev = renderJev(context.jevState);
    if (jev) rendered.set("jev", jev);
  }

  if (enabledElements.accountPool && context.accountPool) {
    rendered.set("accountPool", renderAccountPool(context.accountPool));
  }

  if (enabledElements.attention && context.attention) {
    const attention = renderAttention(context.attention);
    if (attention) rendered.set("attention", attention);
  }

  // -- detail-group elements --

  if (
    context.missionBoard &&
    (config.missionBoard?.enabled ?? config.elements.missionBoard ?? false)
  ) {
    const mbLines = renderMissionBoard(context.missionBoard, config.missionBoard);
    if (mbLines.length > 0) renderedDetail.set("missionBoard", mbLines);
  }

  if (enabledElements.metrics && context.metricCharts?.length) {
    // The full form (a title and a line per row) is for the watch loop and the full preset; the other presets keep one line per chart.
    const metricLines = renderMetrics(
      context.metricCharts.flatMap((agent) => agent.charts),
      config.maxWidth,
      enabledElements.maxOutputLines,
      context.metricsDetailed === true || config.preset === "full",
    );
    if (metricLines.length > 0) renderedDetail.set("metrics", metricLines);
  }

  const ctxWarning = renderContextLimitWarning(
    context.contextPercent,
    config.contextLimitWarning.threshold,
    config.contextLimitWarning.autoCompact,
  );
  if (ctxWarning) renderedDetail.set("contextWarning", [ctxWarning]);

  const payloadWarning = renderPayloadLimitWarning(context.payloadEstimate);
  if (payloadWarning) renderedDetail.set("payloadWarning", [payloadWarning]);

  if (enabledElements.updateNotification !== false) {
    const updateHints = renderUpdateHints({
      omcUpdateAvailable: context.updateAvailable,
      omcUpdateSource: context.omcUpdateSource ?? null,
      claudeCodeUpdateAvailable: context.claudeCodeUpdateAvailable ?? null,
      omcUnbuiltVersion: context.omcUnbuiltVersion ?? null,
      omcVersion: context.omcVersion ?? null,
      agentCliUpdates: context.agentCliUpdates ?? null,
    });
    if (updateHints.length > 0) renderedDetail.set("updateHint", updateHints);
  }

  if (enabledElements.todos) {
    const todos = renderTodosWithCurrent(context.todos);
    if (todos) renderedDetail.set("todos", [todos]);
  }

  // ── Assemble output using layout order ─────────────────────────────
  const safeArray = (v: unknown, fallback: string[]): string[] =>
    Array.isArray(v) ? v : fallback;

  const effectiveLayout: Required<LayoutConfig> = {
    line1: safeArray(config.layout?.line1, DEFAULT_ELEMENT_ORDER.line1),
    // `layout.main` remains the advanced authoritative layout control.
    // `elementOrder` is a narrow convenience alias for the main HUD line only.
    main: safeArray(config.layout?.main, buildMainElementOrder(config.elementOrder)),
    detail: safeArray(config.layout?.detail, DEFAULT_ELEMENT_ORDER.detail),
  };

  /** Collect inline elements in layout order.
   *  Also picks up detail-origin elements moved to an inline group —
   *  their detail lines are joined into a single inline string. */
  function collectInline(order: string[]): string[] {
    const result: string[] = [];
    for (const name of order) {
      const el = rendered.get(name);
      if (el) {
        result.push(el);
      } else {
        // Detail elements moved to an inline group render as joined inline
        const lines = renderedDetail.get(name);
        if (lines && lines.length > 0) result.push(lines.join(" "));
      }
    }
    return result;
  }

  /** Collect detail lines in layout order.
   *  Also picks up inline elements moved to the detail group —
   *  they become individual detail lines when placed here. */
  function collectDetailLines(order: string[]): string[] {
    const result: string[] = [];
    for (const name of order) {
      const lines = renderedDetail.get(name);
      if (lines) result.push(...lines);
      // Inline elements moved to the detail group render as detail lines
      if (!lines) {
        const inline = rendered.get(name);
        if (inline) result.push(inline);
      }
    }
    return result;
  }

  const gitElements = collectInline(effectiveLayout.line1);
  const elements = collectInline(effectiveLayout.main);

  // Detail lines from the detail group layout order.
  // Elements like 'agents' appear in both main (inline) and detail (detail lines),
  // preserving legacy ordering: missionBoard, agents detail, contextWarning, todos.
  const detailLines = collectDetailLines(effectiveLayout.detail);

  // Compose output
  const outputLines: string[] = [];
  const gitInfoLine =
    gitElements.length > 0 ? gitElements.join(dim(PLAIN_SEPARATOR)) : null;
  const headerLine =
    elements.length > 0 ? elements.join(dim(PLAIN_SEPARATOR)) : null;

  const gitPosition = config.elements.gitInfoPosition ?? "above";

  if (gitPosition === "above") {
    if (gitInfoLine) {
      outputLines.push(gitInfoLine);
    }
    if (headerLine) {
      outputLines.push(headerLine);
    }
  } else {
    if (headerLine) {
      outputLines.push(headerLine);
    }
    if (gitInfoLine) {
      outputLines.push(gitInfoLine);
    }
  }

  const widthAdjustedLines = applyMaxWidthByMode(
    [...outputLines, ...detailLines],
    config.maxWidth,
    config.wrapMode,
  );

  // Apply max output line limit after wrapping so wrapped output still respects maxOutputLines.
  const limitedLines = limitOutputLines(
    widthAdjustedLines,
    config.elements.maxOutputLines,
  );

  // Ensure line-limit indicator and all other lines still respect maxWidth.
  const finalLines =
    config.maxWidth && config.maxWidth > 0
      ? limitedLines.map((line) =>
          truncateLineToMaxWidth(line, config.maxWidth!),
        )
      : limitedLines;

  // The resume command goes out whole, on a line of its own after the other lines: the width limit above does not cut it.
  const notice = enabledElements.accountPool && context.accountPool ? noticeCommandOf(context.accountPool) : null;
  return [...finalLines, ...(notice ? [notice] : [])].join("\n");
}

/**
 * Terminal output with spaces turned into non-breaking spaces (safeMode false). The resume command that render() puts last keeps
 * its plain spaces: it is copied from the terminal, and a non-breaking space in it would not run.
 */
export function alignHudOutput(output: string, resumeCommand: string | null): string {
  if (resumeCommand === null || !output.endsWith(resumeCommand)) return output.replace(/ /g, "\u00A0");
  const body = output.slice(0, output.length - resumeCommand.length);
  return body.replace(/ /g, "\u00A0") + resumeCommand;
}
