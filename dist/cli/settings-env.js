/**
 * Switches that the user sets in settings.json for the `omc` commands.
 *
 * Claude Code passes the `env` of settings.json to sessions and hooks, not to `omc`. At start this module reads the
 * user's settings.json and sets each `cli` or `both` switch, and each `readByOmc` value, that the shell does not set. Project files are never read,
 * so a project cannot switch a command on. The module is the first import of the CLI, so it loads no command module.
 */
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { loadableVariables, REGISTRY } from '../features/feature-panel/registry.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
const SKIP_PARSE = 'OMC_CLI_SKIP_PARSE';
const HOOK_ARG = '--hook=';
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * The env object of the user's settings.json. A missing file or a file without an env object gives {}. A file that cannot
 * be read, or that is not a regular file (a FIFO would block the read), is reported with one fixed line, and gives {} so that
 * the command goes on.
 */
function readUserEnv(path, reportError) {
    let text;
    try {
        if (!statSync(path).isFile()) {
            reportError(`settings.json could not be read: ${path}`);
            return {};
        }
        text = readFileSync(path, 'utf8');
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            reportError(`settings.json could not be read: ${path}`);
        return {};
    }
    let data;
    try {
        data = JSON.parse(text.replace(/^\uFEFF/, ''));
    }
    catch {
        reportError(`settings.json is not valid JSON: ${path}`);
        return {};
    }
    const env = isRecord(data) ? data.env : undefined;
    return isRecord(env) ? env : {};
}
/**
 * Sets in `input.env` each switch of the user's settings.json that the shell does not set (a shell value wins, also an
 * empty one) and that the registry knows. Returns the switches it set. Nothing happens when OMC_CLI_SKIP_PARSE is set
 * or when the first argument is a hook call.
 */
export function loadSettingsSwitches(input) {
    const loaded = new Map();
    if (input.env[SKIP_PARSE] || input.argv[2]?.startsWith(HOOK_ARG))
        return loaded;
    const fileEnv = readUserEnv(join(input.configDir, 'settings.json'), input.reportError);
    const names = Object.keys(fileEnv).filter((name) => name.startsWith('OMC_') && input.env[name] === undefined && typeof fileEnv[name] === 'string');
    if (names.length === 0)
        return loaded;
    const accepts = loadableVariables(input.features, input.settings);
    for (const name of names) {
        const value = fileEnv[name];
        if (!accepts.get(name)?.(value))
            continue;
        loaded.set(name, value);
        input.env[name] = value;
    }
    return loaded;
}
/** The switches that the user set in settings.json, by variable name. Set on process.env when the module loads. */
export const loadedFromSettings = loadSettingsSwitches({
    env: process.env,
    argv: process.argv,
    configDir: getClaudeConfigDir(),
    features: REGISTRY.features,
    settings: REGISTRY.settings,
    reportError: (line) => process.stderr.write(`${line}\n`),
});
/** The environment for a child that `omc` starts itself: the loaded switches, overridden by the values of `env`. */
export function withLoadedSwitches(loaded, env) {
    return { ...loaded, ...env };
}
/**
 * Removes from `env` the switches that were loaded from settings.json, and returns them. A value that changed after the
 * load is left in place. The child of a command that uses another config dir must not get the switches of this one.
 */
export function takeLoadedSwitches(env = process.env, loaded = loadedFromSettings) {
    const taken = {};
    for (const [name, value] of loaded) {
        if (env[name] !== value)
            continue;
        taken[name] = value;
        delete env[name];
    }
    return taken;
}
