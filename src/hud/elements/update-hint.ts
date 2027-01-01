/**
 * OMC HUD - Update Hint Element
 *
 * Renders copy-pasteable one-liners for available OMC / Claude Code updates,
 * in the same detail-line style as the context limit warning.
 */

import { RESET } from '../colors.js';
import { compareVersions } from '../../utils/semver-compare.js';
import type { AgentCliUpdateState } from '../../features/agent-cli-updates/state.js';

const YELLOW = '\x1b[33m';
const BOLD = '\x1b[1m';

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

export interface OmcUpdateState {
  /** Version to advertise as an update, else null */
  updateAvailable: string | null;
  /** Newer installed version the HUD wrapper skipped because it has no built HUD, else null */
  unbuiltVersion: string | null;
}

/**
 * Decide what the HUD says about newer OMC versions.
 *
 * The HUD wrapper keeps rendering the previous built version while a newer
 * cached version has no dist/hud/index.js, and reports that version through
 * OMC_HUD_UNBUILT_VERSION. That version is already installed, so the update
 * command cannot deliver it: it is reported as unbuilt rather than as an
 * update. A latest version above the unbuilt one is still a real update.
 */
export function resolveOmcUpdateState(
  omcVersion: string | null,
  latestVersion: unknown,
  unbuiltVersionEnv: string | undefined,
): OmcUpdateState {
  if (!omcVersion) return { updateAvailable: null, unbuiltVersion: null };

  const unbuiltVersion =
    unbuiltVersionEnv && SEMVER_RE.test(unbuiltVersionEnv) && compareVersions(omcVersion, unbuiltVersionEnv) < 0
      ? unbuiltVersionEnv
      : null;

  if (typeof latestVersion === 'string' && latestVersion && compareVersions(omcVersion, latestVersion) < 0) {
    if (!unbuiltVersion || compareVersions(unbuiltVersion, latestVersion) < 0) {
      return { updateAvailable: latestVersion, unbuiltVersion: null };
    }
  }

  return { updateAvailable: null, unbuiltVersion };
}

/**
 * The agent CLI versions are shown only when OMC_AGENT_CLI_UPDATE_CHECK is exactly "1":
 * the check that writes the state file is off otherwise.
 */
export function isAgentCliUpdateCheckEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_AGENT_CLI_UPDATE_CHECK === '1';
}

/**
 * One line naming each agent CLI whose installed version is behind its latest
 * release, e.g. `codex 0.180.0 (installed 0.177.0), gemini 1.4.0 (installed 1.2.0)`.
 * An agent whose latest version is already recorded in `tried` is skipped, and
 * so is any entry that is not a semver version. Null when nothing is behind.
 */
export function updatesLine(state: AgentCliUpdateState): string | null {
  const parts: string[] = [];
  for (const [agent, { installed, latest }] of Object.entries(state.agents).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!SEMVER_RE.test(installed) || !SEMVER_RE.test(latest)) continue;
    if (state.tried[agent] === latest) continue;
    if (compareVersions(installed, latest) >= 0) continue;
    parts.push(`${agent} ${latest} (installed ${installed})`);
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

export interface UpdateHintInput {
  /** Latest OMC version when an update is available, else null */
  omcUpdateAvailable: string | null;
  /** Update channel the OMC update belongs to; 'marketplace' means a plugin install */
  omcUpdateSource: 'npm' | 'marketplace' | null;
  /** Latest Claude Code version when an update is available, else null */
  claudeCodeUpdateAvailable: string | null;
  /** Newer installed OMC version that has no built HUD, else null */
  omcUnbuiltVersion?: string | null;
  /** OMC version this HUD is running */
  omcVersion?: string | null;
  /** Agent CLI versions read from the state file; null when the check is off */
  agentCliUpdates?: AgentCliUpdateState | null;
}

/**
 * Render update hint detail lines (one per product, empty when up to date).
 *
 * The OMC command follows the install channel recorded by the session-start
 * update check: marketplace installs cannot be updated through npm.
 */
export function renderUpdateHints(input: UpdateHintInput): string[] {
  const lines: string[] = [];

  if (input.omcUpdateAvailable) {
    const command =
      input.omcUpdateSource === 'marketplace'
        ? 'claude plugin marketplace update omc && claude plugin update oh-my-claudecode@omc'
        : 'npm i -g oh-my-claude-sisyphus@latest';
    lines.push(`${YELLOW}${BOLD}[!] omc ${input.omcUpdateAvailable} - paste: ! ${command}${RESET}`);
  } else if (input.omcUnbuiltVersion) {
    const running = input.omcVersion ? ` - HUD is running ${input.omcVersion}` : '';
    lines.push(`${YELLOW}${BOLD}[!] omc ${input.omcUnbuiltVersion} is installed but not built${running}${RESET}`);
  }

  if (input.claudeCodeUpdateAvailable) {
    lines.push(
      `${YELLOW}${BOLD}[!] claude ${input.claudeCodeUpdateAvailable} - paste: ! claude update${RESET}`,
    );
  }

  const agentLine = input.agentCliUpdates ? updatesLine(input.agentCliUpdates) : null;
  if (agentLine) lines.push(`${YELLOW}${BOLD}[!] ${agentLine} - paste: ! omc update --agents${RESET}`);

  return lines;
}
