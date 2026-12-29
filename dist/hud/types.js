/**
 * OMC HUD Type Definitions
 *
 * Type definitions for the HUD state, configuration, and rendering.
 */
import { DEFAULT_MISSION_BOARD_CONFIG } from './mission-board.js';
export const DEFAULT_HUD_LABELS = {
    context: 'ctx',
    tokens: 'tok',
    tool: 'T',
    agent: 'A',
    skill: 'S',
    ralph: 'ralph',
    background: 'bg',
    thinking: 'thinking',
    model: 'model',
    staged: '+',
    modified: '!',
    untracked: '?',
    ahead: '⇡',
    behind: '⇣',
};
export const HUD_LOCALE_LABELS = {
    en: DEFAULT_HUD_LABELS,
    'zh-CN': {
        context: '上下文',
        tokens: '令牌',
        tool: '工具',
        agent: '智能体',
        skill: '技能',
        ralph: '循环',
        background: '后台',
        thinking: '思考',
        model: '模型',
        staged: '已暂存',
        modified: '已修改',
        untracked: '未跟踪',
        ahead: '领先',
        behind: '落后',
    },
};
export const HUD_LABEL_KEYS = Object.freeze(Object.keys(DEFAULT_HUD_LABELS));
export function isHudLocale(value) {
    return value === 'en' || value === 'zh-CN';
}
export function sanitizeHudLabels(labels) {
    if (!labels || typeof labels !== 'object')
        return {};
    const sanitized = {};
    for (const key of HUD_LABEL_KEYS) {
        const value = labels[key];
        if (typeof value === 'string' && value.length > 0) {
            sanitized[key] = value;
        }
    }
    return sanitized;
}
export function resolveHudLabels(locale, labels) {
    return {
        ...DEFAULT_HUD_LABELS,
        ...(isHudLocale(locale) ? HUD_LOCALE_LABELS[locale] : {}),
        ...sanitizeHudLabels(labels),
    };
}
/**
 * Default element order matching the current hardcoded order in render.ts.
 * Used as fallback when no layout is configured.
 */
export const DEFAULT_ELEMENT_ORDER = {
    line1: ['hostname', 'cwd', 'gitRepo', 'gitBranch', 'gitStatus', 'apiKeySource', 'account', 'profile'],
    main: [
        'omcLabel', 'model', 'effort', 'claudeLabel', 'accountPool', 'enterpriseCost', 'costForecast', 'rateLimits', 'customBuckets', 'permission', 'thinking',
        'promptTime', 'session', 'tokens', 'ralph', 'autopilot', 'prd',
        'skills', 'lastSkill', 'contextBar', 'agents', 'background',
        'callCounts', 'lastTool', 'sessionSummary', 'jev', 'attention',
    ],
    // metrics comes after the warnings: the output is cut from its end, and a warning must not be cut by a chart.
    detail: ['missionBoard', 'agents', 'contextWarning', 'payloadWarning', 'metrics', 'updateHint', 'todos'],
};
export const DEFAULT_HUD_USAGE_POLL_INTERVAL_MS = 90 * 1000;
export const DEFAULT_HUD_CONFIG = {
    preset: 'focused',
    locale: 'en',
    labels: DEFAULT_HUD_LABELS,
    elements: {
        cwd: false, // Disabled by default for backward compatibility
        cwdFormat: 'relative',
        useHyperlinks: false,
        gitRepo: false, // Disabled by default for backward compatibility
        gitBranch: false, // Disabled by default for backward compatibility
        gitStatus: false, // Disabled by default for backward compatibility
        gitInfoPosition: 'above', // Git info above main HUD line (backward compatible)
        model: true, // Show only when Claude Code statusline stdin provides a model
        modelFormat: 'versioned', // Preserve model version by default
        modelBrackets: true, // Keep label:[value] copy format by default
        effort: true, // Show effort level when Claude Code statusline stdin provides one
        omcLabel: true,
        updateNotification: true, // Preserve existing update prompt behavior by default
        rateLimits: true, // Show rate limits by default
        ralph: true,
        autopilot: true,
        prdStory: true,
        activeSkills: true,
        contextBar: true,
        agents: true,
        agentsFormat: 'multiline', // Multi-line for rich agent visualization
        agentsMaxLines: 5, // Show up to 5 agent detail lines
        backgroundTasks: true,
        todos: true,
        lastSkill: true,
        permissionStatus: false, // Disabled: heuristic-based, causes false positives
        thinking: true,
        thinkingFormat: 'text', // Text format for backward compatibility
        apiKeySource: false, // Disabled by default
        account: false, // Opt-in to avoid exposing email on screen shares/streams
        hostname: false,
        profile: true, // Show profile name when CLAUDE_CONFIG_DIR is set
        missionBoard: false, // Opt-in mission board for whole-run progress tracking
        metrics: false, // Opt-in report_metric charts
        promptTime: true, // Show last prompt time by default
        sessionHealth: true,
        showSessionDuration: true,
        showHealthIndicator: true,
        showTokens: false,
        useBars: false, // Disabled by default for backwards compatibility
        showCallCounts: true, // Show tool/agent/skill call counts by default (Issue #710)
        callCountsFormat: 'auto', // Preserve platform-based emoji/ASCII defaults unless explicitly overridden
        showLastTool: false,
        sessionSummary: false, // Disabled by default - opt-in AI-generated session summary
        jev: true, // Renders nothing while Jev is off
        accountPool: true, // Renders nothing outside an account session
        attention: false,
        maxOutputLines: 4,
        safeMode: true, // Enabled by default to prevent terminal rendering corruption (Issue #346)
    },
    thresholds: {
        contextWarning: 70,
        contextCompactSuggestion: 80,
        contextCritical: 85,
        ralphWarning: 7,
    },
    staleTaskThresholdMinutes: 10,
    contextLimitWarning: {
        threshold: 80,
        autoCompact: false,
    },
    missionBoard: DEFAULT_MISSION_BOARD_CONFIG,
    usageApiPollIntervalMs: DEFAULT_HUD_USAGE_POLL_INTERVAL_MS,
    wrapMode: 'truncate',
};
export const PRESET_CONFIGS = {
    minimal: {
        cwd: false,
        cwdFormat: 'folder',
        useHyperlinks: false,
        gitRepo: false,
        gitBranch: false,
        gitStatus: false,
        gitInfoPosition: 'above',
        model: true,
        modelFormat: 'versioned',
        effort: true,
        omcLabel: true,
        updateNotification: true,
        rateLimits: true,
        ralph: true,
        autopilot: true,
        prdStory: false,
        activeSkills: true,
        lastSkill: true,
        contextBar: false,
        agents: true,
        agentsFormat: 'count',
        agentsMaxLines: 0,
        backgroundTasks: false,
        todos: true,
        permissionStatus: false,
        jev: true,
        accountPool: true,
        attention: false,
        thinking: false,
        thinkingFormat: 'text',
        apiKeySource: false,
        account: false,
        hostname: false,
        profile: true,
        missionBoard: false,
        metrics: false,
        promptTime: false,
        sessionHealth: false,
        showSessionDuration: true,
        showHealthIndicator: true,
        showTokens: false,
        useBars: false,
        showCallCounts: false,
        showLastTool: false,
        sessionSummary: false,
        maxOutputLines: 2,
        safeMode: true,
    },
    focused: {
        cwd: false,
        cwdFormat: 'relative',
        useHyperlinks: false,
        gitRepo: false,
        gitBranch: true,
        gitStatus: true,
        gitInfoPosition: 'above',
        model: true,
        modelFormat: 'versioned',
        effort: true,
        omcLabel: true,
        updateNotification: true,
        rateLimits: true,
        ralph: true,
        autopilot: true,
        prdStory: true,
        activeSkills: true,
        lastSkill: true,
        contextBar: true,
        agents: true,
        agentsFormat: 'multiline',
        agentsMaxLines: 3,
        backgroundTasks: true,
        todos: true,
        permissionStatus: false,
        jev: true,
        accountPool: true,
        attention: false,
        thinking: true,
        thinkingFormat: 'text',
        apiKeySource: false,
        account: false,
        hostname: false,
        profile: true,
        missionBoard: false,
        metrics: false,
        promptTime: true,
        sessionHealth: true,
        showSessionDuration: true,
        showHealthIndicator: true,
        showTokens: false,
        useBars: true,
        showCallCounts: true,
        showLastTool: false,
        sessionSummary: false, // Opt-in: sends transcript to claude -p
        maxOutputLines: 4,
        safeMode: true,
    },
    full: {
        cwd: false,
        cwdFormat: 'relative',
        useHyperlinks: false,
        gitRepo: true,
        gitBranch: true,
        gitStatus: true,
        gitInfoPosition: 'above',
        model: true,
        modelFormat: 'versioned',
        effort: true,
        omcLabel: true,
        updateNotification: true,
        rateLimits: true,
        ralph: true,
        autopilot: true,
        prdStory: true,
        activeSkills: true,
        lastSkill: true,
        contextBar: true,
        agents: true,
        agentsFormat: 'multiline',
        agentsMaxLines: 10,
        backgroundTasks: true,
        todos: true,
        permissionStatus: false,
        jev: true,
        accountPool: true,
        attention: false,
        thinking: true,
        thinkingFormat: 'text',
        apiKeySource: true,
        account: false,
        hostname: false,
        profile: true,
        missionBoard: false,
        metrics: false,
        promptTime: true,
        sessionHealth: true,
        showSessionDuration: true,
        showHealthIndicator: true,
        showTokens: false,
        useBars: true,
        showCallCounts: true,
        showLastTool: false,
        sessionSummary: false, // Opt-in: sends transcript to claude -p
        maxOutputLines: 12,
        safeMode: true,
    },
    opencode: {
        cwd: false,
        cwdFormat: 'relative',
        useHyperlinks: false,
        gitRepo: false,
        gitBranch: true,
        gitStatus: false,
        gitInfoPosition: 'above',
        model: true,
        modelFormat: 'versioned',
        effort: true,
        omcLabel: true,
        updateNotification: true,
        rateLimits: false,
        ralph: true,
        autopilot: true,
        prdStory: false,
        activeSkills: true,
        lastSkill: true,
        contextBar: true,
        agents: true,
        agentsFormat: 'codes',
        agentsMaxLines: 0,
        backgroundTasks: false,
        todos: true,
        permissionStatus: false,
        jev: true,
        accountPool: true,
        attention: false,
        thinking: true,
        thinkingFormat: 'text',
        apiKeySource: false,
        account: false,
        hostname: false,
        profile: true,
        missionBoard: false,
        metrics: false,
        promptTime: true,
        sessionHealth: true,
        showSessionDuration: true,
        showHealthIndicator: true,
        showTokens: false,
        useBars: false,
        showCallCounts: true,
        showLastTool: false,
        sessionSummary: false,
        maxOutputLines: 4,
        safeMode: true,
    },
    dense: {
        cwd: false,
        cwdFormat: 'relative',
        useHyperlinks: false,
        gitRepo: true,
        gitBranch: true,
        gitStatus: true,
        gitInfoPosition: 'above',
        model: true,
        modelFormat: 'versioned',
        effort: true,
        omcLabel: true,
        updateNotification: true,
        rateLimits: true,
        ralph: true,
        autopilot: true,
        prdStory: true,
        activeSkills: true,
        lastSkill: true,
        contextBar: true,
        agents: true,
        agentsFormat: 'multiline',
        agentsMaxLines: 5,
        backgroundTasks: true,
        todos: true,
        permissionStatus: false,
        jev: true,
        accountPool: true,
        attention: false,
        thinking: true,
        thinkingFormat: 'text',
        apiKeySource: true,
        account: false,
        hostname: false,
        profile: true,
        missionBoard: false,
        metrics: false,
        promptTime: true,
        sessionHealth: true,
        showSessionDuration: true,
        showHealthIndicator: true,
        showTokens: false,
        useBars: true,
        showCallCounts: true,
        showLastTool: false,
        sessionSummary: false, // Opt-in: sends transcript to claude -p
        maxOutputLines: 6,
        safeMode: true,
    },
};
