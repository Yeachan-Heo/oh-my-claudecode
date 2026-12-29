/**
 * Unified Security Configuration
 *
 * Single entry point for all OMC security settings.
 * Two layers of configuration:
 *
 * 1. OMC_SECURITY env var — master switch
 *    - "strict": all security features enabled
 *    - unset/other: per-feature defaults apply
 *
 * 2. Config files — security section, granular overrides
 *    - ~/.config/claude-omc/config.jsonc (user): baseline over defaults
 *    - .claude/omc.jsonc (project): can only tighten the user settings
 *      (a flag applies only when true; hardMaxIterations only when lower)
 *
 * Precedence: config files > OMC_SECURITY env var > defaults (all off)
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { parseJsonc } from "../utils/jsonc.js";
import { getConfigDir } from "../utils/paths.js";
const DEFAULTS = {
    restrictToolPaths: false,
    pythonSandbox: false,
    disableProjectSkills: false,
    disableAutoUpdate: false,
    hardMaxIterations: 500,
    disableRemoteMcp: false,
    disableExternalLLM: false,
};
export const TIGHTENING_FLAGS = [
    "restrictToolPaths",
    "pythonSandbox",
    "disableProjectSkills",
    "disableAutoUpdate",
    "disableRemoteMcp",
    "disableExternalLLM",
];
const STRICT_OVERRIDES = {
    restrictToolPaths: true,
    pythonSandbox: true,
    disableProjectSkills: true,
    disableAutoUpdate: true,
    hardMaxIterations: 200,
    disableRemoteMcp: true,
    disableExternalLLM: true,
};
/** Cached config to avoid re-reading files on every call */
let cachedConfig = null;
/** Ignore malformed fields individually; this module is loaded by the no-deps plugin HUD. */
function sanitizeSecurityOverrides(raw) {
    const result = {};
    if (typeof raw.restrictToolPaths === "boolean")
        result.restrictToolPaths = raw.restrictToolPaths;
    if (typeof raw.pythonSandbox === "boolean")
        result.pythonSandbox = raw.pythonSandbox;
    if (typeof raw.disableProjectSkills === "boolean")
        result.disableProjectSkills = raw.disableProjectSkills;
    if (typeof raw.disableAutoUpdate === "boolean")
        result.disableAutoUpdate = raw.disableAutoUpdate;
    if (typeof raw.disableRemoteMcp === "boolean")
        result.disableRemoteMcp = raw.disableRemoteMcp;
    if (typeof raw.disableExternalLLM === "boolean")
        result.disableExternalLLM = raw.disableExternalLLM;
    const hardMaxIterations = raw.hardMaxIterations;
    if (typeof hardMaxIterations === "number" && Number.isInteger(hardMaxIterations) && hardMaxIterations >= 0) {
        result.hardMaxIterations = hardMaxIterations;
    }
    return result;
}
/** Read and sanitize the security section of one config file; empty when absent or unreadable. */
function readSecurityOverrides(configPath) {
    if (!existsSync(configPath))
        return {};
    try {
        const content = readFileSync(configPath, "utf-8");
        const parsed = parseJsonc(content);
        if (parsed?.security && typeof parsed.security === "object" && !Array.isArray(parsed.security)) {
            return sanitizeSecurityOverrides(parsed.security);
        }
    }
    catch {
        // Ignore parse errors
    }
    return {};
}
/**
 * Load the security overrides from the user config (baseline) and the project config.
 * The project config can only tighten: a flag applies only when true, and
 * hardMaxIterations applies only when it is positive and below the current cap
 * (0 means unlimited, so any positive project cap tightens it).
 */
function loadSecurityFromConfigFiles(projectDir = process.cwd()) {
    const user = readSecurityOverrides(join(getConfigDir(), "claude-omc", "config.jsonc"));
    const project = readSecurityOverrides(join(projectDir, ".claude", "omc.jsonc"));
    const merged = { ...user };
    for (const flag of TIGHTENING_FLAGS) {
        if (project[flag] === true)
            merged[flag] = true;
    }
    const projectCap = project.hardMaxIterations;
    if (projectCap !== undefined && projectCap > 0) {
        const currentCap = merged.hardMaxIterations ?? DEFAULTS.hardMaxIterations;
        if (currentCap === 0 || projectCap < currentCap)
            merged.hardMaxIterations = projectCap;
    }
    return merged;
}
/**
 * Resolve the full security configuration.
 * Precedence: config file > OMC_SECURITY env > defaults
 * With `projectDir`, the project file is read from that directory and the result is not cached.
 */
export function getSecurityConfig(projectDir) {
    if (projectDir === undefined && cachedConfig)
        return cachedConfig;
    const isStrict = process.env.OMC_SECURITY === "strict";
    const base = isStrict ? { ...STRICT_OVERRIDES } : { ...DEFAULTS };
    const fileOverrides = loadSecurityFromConfigFiles(projectDir);
    let resolved;
    if (isStrict) {
        // In strict mode, config file can only TIGHTEN security, not relax it
        resolved = {
            restrictToolPaths: base.restrictToolPaths || (fileOverrides.restrictToolPaths ?? false),
            pythonSandbox: base.pythonSandbox || (fileOverrides.pythonSandbox ?? false),
            disableProjectSkills: base.disableProjectSkills || (fileOverrides.disableProjectSkills ?? false),
            disableAutoUpdate: base.disableAutoUpdate || (fileOverrides.disableAutoUpdate ?? false),
            disableRemoteMcp: base.disableRemoteMcp || (fileOverrides.disableRemoteMcp ?? false),
            disableExternalLLM: base.disableExternalLLM || (fileOverrides.disableExternalLLM ?? false),
            hardMaxIterations: Math.min(base.hardMaxIterations, (typeof fileOverrides.hardMaxIterations === "number" && fileOverrides.hardMaxIterations > 0) ? fileOverrides.hardMaxIterations : base.hardMaxIterations),
        };
    }
    else {
        resolved = {
            restrictToolPaths: fileOverrides.restrictToolPaths ?? base.restrictToolPaths,
            pythonSandbox: fileOverrides.pythonSandbox ?? base.pythonSandbox,
            disableProjectSkills: fileOverrides.disableProjectSkills ?? base.disableProjectSkills,
            disableAutoUpdate: fileOverrides.disableAutoUpdate ?? base.disableAutoUpdate,
            disableRemoteMcp: fileOverrides.disableRemoteMcp ?? base.disableRemoteMcp,
            disableExternalLLM: fileOverrides.disableExternalLLM ?? base.disableExternalLLM,
            hardMaxIterations: fileOverrides.hardMaxIterations ?? base.hardMaxIterations,
        };
    }
    if (projectDir === undefined)
        cachedConfig = resolved;
    return resolved;
}
/** Clear cached config (for testing) */
export function clearSecurityConfigCache() {
    cachedConfig = null;
}
/** Convenience: is tool path restriction enabled? */
export function isToolPathRestricted() {
    return getSecurityConfig().restrictToolPaths;
}
/** Convenience: is python sandbox enabled? */
export function isPythonSandboxEnabled() {
    return getSecurityConfig().pythonSandbox;
}
/** Convenience: are project-level skills disabled? */
export function isProjectSkillsDisabled() {
    return getSecurityConfig().disableProjectSkills;
}
/** Convenience: is auto-update disabled? */
export function isAutoUpdateDisabled() {
    return getSecurityConfig().disableAutoUpdate;
}
/** Convenience: get hard max iterations (0 = unlimited) */
export function getHardMaxIterations() {
    return getSecurityConfig().hardMaxIterations;
}
/** Convenience: are remote MCP servers disabled? */
export function isRemoteMcpDisabled() {
    return getSecurityConfig().disableRemoteMcp;
}
/**
 * Whether security.disableExternalLLM is set: by the process configuration (cached, as before), or with `projectDir`
 * by the project file of that directory.
 */
export function isExternalLLMDisabled(projectDir) {
    if (getSecurityConfig().disableExternalLLM)
        return true;
    return projectDir !== undefined && getSecurityConfig(projectDir).disableExternalLLM;
}
