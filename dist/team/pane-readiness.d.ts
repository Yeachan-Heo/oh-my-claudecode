import type { CliAgentType } from './model-contract.js';
import { type BuiltinAgentType } from './providers.js';
export type PaneTrustPromptKind = 'directory' | 'claude_directory' | 'codex_directory' | 'codex_resume_picker' | 'codex_hooks' | 'cursor_workspace_trust';
/**
 * What one pane capture shows. The signals are independent: a working provider
 * keeps its input box drawn, so `idlePrompt` and `busy` are often both true.
 */
export interface PaneSignals {
    trust: PaneTrustPromptKind | null;
    /** A startup word anywhere on screen, or the startup banner. Read before sending keys. */
    bootstrapping: boolean;
    /**
     * A startup word on a status line, or the startup banner. Read by classifyPane,
     * so a reply that mentions "loading" does not keep an idle pane starting.
     */
    startupStatus: boolean;
    idlePrompt: boolean;
    busy: boolean;
}
export interface ProviderPanePatterns {
    readonly idlePromptLine: RegExp;
    readonly busyLines: readonly RegExp[];
    /** Counts as bootstrapping only while no idle prompt is drawn. */
    readonly startupBannerLines: readonly RegExp[];
    readonly loadingLines: readonly RegExp[];
    readonly startupStatusLines: readonly RegExp[];
    readonly trustKinds: readonly PaneTrustPromptKind[];
    /** Provider version whose recorded frames are in the pane-frame corpus. */
    readonly verifiedVersion: string | null;
    readonly startupActivity: StartupActivitySignal | null;
}
export type StartupActivitySignal = 'busy_line' | 'live_process';
export declare const PANE_PATTERNS: Readonly<Record<BuiltinAgentType, ProviderPanePatterns>>;
export type ClaudeStartupDialogKind = 'claude_onboarding' | 'claude_bypass_permissions' | 'claude_fullscreen_renderer' | 'claude_startup_dialog_unidentified';
export type ClaudeDialogKind = 'claude_directory' | 'claude_bypass_permissions' | 'claude_fullscreen_renderer';
export declare function detectClaudeStartupDialog(captured: string): ClaudeStartupDialogKind | null;
export declare function observePane(captured: string, provider?: CliAgentType): PaneSignals;
/**
 * One state for a pane, for decisions that send no keys themselves: whether the
 * idle nudge fires and what the monitor reports. Earlier states win, so a trust
 * dialog is never idle and a working pane is never idle. The checks that send
 * keys keep reading the signals the way they always have.
 */
export type PaneState = {
    kind: 'trust';
    trust: PaneTrustPromptKind;
} | {
    kind: 'busy';
} | {
    kind: 'bootstrapping';
} | {
    kind: 'idle';
} | {
    kind: 'unknown';
};
export declare function classifyPane(signals: PaneSignals): PaneState;
export declare function detectPaneTrustPromptKind(captured: string, provider?: CliAgentType): PaneTrustPromptKind | null;
export declare function claudeDialogFocus(captured: string, kind: ClaudeDialogKind): 'first' | 'second' | 'stale' | null;
export declare function paneHasTrustPrompt(captured: string, provider?: CliAgentType): boolean;
export declare function paneHasStartupBanner(captured: string, provider?: CliAgentType): boolean;
export declare function startupActivitySignal(provider?: CliAgentType): StartupActivitySignal | null;
export declare function paneHasActiveTask(captured: string, provider?: CliAgentType): boolean;
export declare function paneLooksReady(captured: string, provider?: CliAgentType): boolean;
/**
 * Whether a chat reply may be typed into this pane, once the agent is known to still run there (see
 * providerRunningInPane). The screen refuses only what the reply would answer: a trust prompt, a startup status
 * line, or a choice dialog. A choice dialog has its focused option on the last prompt or right below it, or "Esc to
 * cancel" below the last prompt. An ask-user-question dialog is accepted only when the reply answers it.
 */
export declare function paneAcceptsReply(captured: string, askUserQuestion: boolean, provider?: CliAgentType): boolean;
