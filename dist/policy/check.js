/**
 * The rules of `omc policy check`. Each rule runs only when the policy names it, and reads the evidence collected by
 * evidence.ts. A finding names the value by its `ocPath` and never copies the value into the message.
 */
import { CATEGORY_CREDENTIAL, classifyPrivateText } from '../../scripts/lib/public-safe-text.mjs';
import { effectiveSetting, ocPathOf, settingValues, } from './evidence.js';
/** The label of the managed settings sources in the evidence (evidence.ts). */
const MANAGED_SETTINGS_LABEL = 'settings.managed';
function finding(checkId, ocPath, message, fixHint) {
    return { checkId, ocPath, message, fixHint };
}
/** The strings of a setting list across every source (an array-valued setting merges across sources). */
function listAcrossSources(evidence, path) {
    return settingValues(evidence, path).flatMap(({ value }) => Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
}
/** Where a setting is named: its effective source, or the default when no source sets it. */
function locate(evidence, path) {
    const effective = effectiveSetting(evidence, path);
    return effective ? ocPathOf(effective.source, path) : `default:${path.join('.')}`;
}
function permissionMode(ctx, allowModes) {
    const path = ['permissions', 'defaultMode'];
    const effective = effectiveSetting(ctx.evidence, path);
    const mode = typeof effective?.value === 'string' ? effective.value : 'default';
    if (allowModes.includes(mode))
        return [];
    return [finding('policy/permissions-mode-unapproved', locate(ctx.evidence, path), `permission mode "${mode}" is not approved by the policy`, `Set permissions.defaultMode to one of: ${allowModes.join(', ')}`)];
}
function permissionRules(ctx, section) {
    const findings = [];
    if (section.allowModes !== undefined)
        findings.push(...permissionMode(ctx, section.allowModes));
    if (section.requireDeny !== undefined) {
        const denied = listAcrossSources(ctx.evidence, ['permissions', 'deny']);
        for (const rule of section.requireDeny.filter((entry) => !denied.includes(entry))) {
            findings.push(finding('policy/permissions-deny-missing', 'policy.jsonc:permissions.requireDeny', `required deny rule "${rule}" is not in permissions.deny`, `Add "${rule}" to permissions.deny in .claude/settings.local.json`));
        }
    }
    if (section.denyAllow !== undefined) {
        const denyAllow = section.denyAllow;
        for (const { value, source } of settingValues(ctx.evidence, ['permissions', 'allow'])) {
            if (!Array.isArray(value))
                continue;
            for (const rule of value.filter((entry) => typeof entry === 'string' && denyAllow.includes(entry))) {
                findings.push(finding('policy/permissions-allow-denied', ocPathOf(source, ['permissions', 'allow']), `allow rule "${rule}" is denied by the policy`, `Remove "${rule}" from permissions.allow`));
            }
        }
    }
    return findings;
}
function sandboxRules(ctx, section) {
    const findings = [];
    if (section.requireEnabled === true && effectiveSetting(ctx.evidence, ['sandbox', 'enabled'])?.value !== true) {
        findings.push(finding('policy/sandbox-disabled', locate(ctx.evidence, ['sandbox', 'enabled']), 'the sandbox is not enabled', 'Set sandbox.enabled to true in .claude/settings.local.json'));
    }
    if (section.requireStrictAllowlist === true) {
        // The domain list merges across sources; a bare wildcard allows every domain and is not an allow-list.
        const domains = listAcrossSources(ctx.evidence, ['sandbox', 'network', 'allowedDomains']);
        if (domains.length === 0 || domains.includes('*')) {
            findings.push(finding('policy/sandbox-allowlist-missing', locate(ctx.evidence, ['sandbox', 'network', 'allowedDomains']), 'the sandbox has no network domain allow-list', 'Set sandbox.network.allowedDomains to the reviewed domains'));
        }
    }
    return findings;
}
function isRemote(config) {
    return config.type === 'http' || config.type === 'sse' || typeof config.url === 'string';
}
function mcpRules(ctx, section) {
    const findings = [];
    const disabled = listAcrossSources(ctx.evidence, ['disabledMcpjsonServers']);
    const allow = section.servers?.allow;
    const deny = section.servers?.deny ?? [];
    for (const server of ctx.evidence.mcpServers) {
        // A project server that disabledMcpjsonServers switches off is not running, so it is not checked.
        if (server.label === 'mcp-json' && disabled.includes(server.name))
            continue;
        findings.push(...serverFindings(server, allow, deny, section.denyRemote === true));
    }
    return findings;
}
function serverFindings(server, allow, deny, denyRemote) {
    const findings = [];
    if (deny.includes(server.name)) {
        const fixHint = server.label === 'mcp-json'
            ? `Run omc policy fix --apply to add "${server.name}" to disabledMcpjsonServers`
            : `Remove "${server.name}" from ${server.file}; omc policy fix does not change this source`;
        findings.push(finding('policy/mcp-denied-server', server.ocPath, `MCP server "${server.name}" is denied by the policy`, fixHint));
    }
    if (allow !== undefined && allow.length > 0 && !allow.includes(server.name)) {
        findings.push(finding('policy/mcp-unapproved-server', server.ocPath, `MCP server "${server.name}" is not in the policy allow-list`, `Remove "${server.name}" or add it to mcp.servers.allow`));
    }
    if (denyRemote && isRemote(server.config)) {
        findings.push(finding('policy/mcp-remote-denied', server.ocPath, `remote MCP server "${server.name}" is denied by the policy`, `Remove the remote server "${server.name}" or set mcp.denyRemote to false`));
    }
    return findings;
}
/** The hook commands of every source, with the event each one runs on. */
function hookCommands(evidence) {
    return evidence.settings.flatMap((source) => {
        const hooks = source.data.hooks;
        if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks))
            return [];
        return Object.entries(hooks).flatMap(([event, groups]) => Array.isArray(groups)
            ? groups.flatMap((group) => {
                const entries = group !== null && typeof group === 'object' ? group.hooks : undefined;
                return Array.isArray(entries)
                    ? entries.flatMap((hook) => {
                        const command = hook !== null && typeof hook === 'object' ? hook.command : undefined;
                        return typeof command === 'string' ? [{ command, source, event }] : [];
                    })
                    : [];
            })
            : []);
    });
}
function hookRules(ctx, section) {
    const findings = [];
    // The highest source that sets disableAllHooks decides. Managed settings switch off every hook. Any other source
    // switches off only the hooks outside the managed settings, as Claude Code does.
    const switchSetting = settingValues(ctx.evidence, ['disableAllHooks'])[0];
    const allCommands = hookCommands(ctx.evidence);
    let commands = allCommands;
    if (switchSetting?.value === true) {
        commands = switchSetting.source.label === MANAGED_SETTINGS_LABEL
            ? []
            : allCommands.filter((hook) => hook.source.label === MANAGED_SETTINGS_LABEL);
    }
    const switchedOffBy = switchSetting?.value === true ? switchSetting.source.file : undefined;
    for (const required of section.requireCommands ?? []) {
        // The name must stand as a whole word in the command: "pre-tool-enforcer" does not match "pre-tool-enforcer-old".
        const escaped = required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const whole = new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`);
        if (!commands.some((hook) => whole.test(hook.command))) {
            findings.push(finding('policy/hooks-required-missing', 'policy.jsonc:hooks.requireCommands', `no hook command in the settings files contains "${required}"; hooks that enabled plugins bring in are not read`, switchedOffBy === undefined
                ? `Add a hook that runs "${required}" to .claude/settings.json, unless an enabled plugin already provides it`
                : `Remove disableAllHooks from ${switchedOffBy}, or add a hook that runs "${required}" to .claude/settings.json`));
        }
    }
    for (const denied of section.denyCommands ?? []) {
        for (const hook of commands.filter((entry) => entry.command.includes(denied))) {
            findings.push(finding('policy/hooks-denied-command', ocPathOf(hook.source, ['hooks', hook.event]), `a hook runs a command the policy denies ("${denied}")`, `Remove the hook from ${hook.source.file}`));
        }
    }
    return findings;
}
/** A variable name whose last word is a credential word: NPM_TOKEN, DB_PASSWORD, OPENAI_API_KEY. */
const CREDENTIAL_NAME = /(?:^|[_-])(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIALS?)$/i;
function envRules(ctx, section) {
    const findings = [];
    for (const source of ctx.evidence.settings) {
        const env = source.data.env;
        if (env === null || typeof env !== 'object' || Array.isArray(env))
            continue;
        for (const [name, value] of Object.entries(env)) {
            if ((section.denyVars ?? []).includes(name)) {
                findings.push(finding('policy/env-denied-var', ocPathOf(source, ['env', name]), `the environment variable "${name}" is denied by the policy`, `Remove "${name}" from env in ${source.file}`));
            }
            if (section.denyPlaintextSecrets === true && typeof value === 'string' && value.trim() !== '') {
                // A non-empty value is a plaintext credential when its name ends in a credential word (ANTHROPIC_AUTH_TOKEN,
                // DB_PASSWORD), or when its shape is a credential's under any name. A credential word at the start or in the
                // middle of a name (TOKEN_BUDGET, PASSWORD_STORE_DIR) is not one.
                const credential = CREDENTIAL_NAME.test(name) || classifyPrivateText(value, new Set([CATEGORY_CREDENTIAL])).length > 0;
                if (credential) {
                    findings.push(finding('policy/env-plaintext-secret', ocPathOf(source, ['env', name]), `the environment variable "${name}" holds a plaintext credential`, `Remove "${name}" from env; read the credential from a helper command instead`));
                }
            }
        }
    }
    return findings;
}
function pluginRules(ctx, section) {
    const findings = [];
    // The closest source that names a plugin decides it, so a false in the project file overrides a true in the user file.
    const effective = new Map();
    for (const { value, source } of settingValues(ctx.evidence, ['enabledPlugins'])) {
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            continue;
        for (const [plugin, enabled] of Object.entries(value)) {
            if (!effective.has(plugin))
                effective.set(plugin, { enabled, source });
        }
    }
    for (const [plugin, { enabled, source }] of effective) {
        if (enabled !== true)
            continue;
        const denied = (section.deny ?? []).includes(plugin);
        const notAllowed = section.allow !== undefined && section.allow.length > 0 && !section.allow.includes(plugin);
        if (denied || notAllowed) {
            findings.push(finding('policy/plugins-denied', ocPathOf(source, ['enabledPlugins', plugin]), denied ? `plugin "${plugin}" is denied by the policy` : `plugin "${plugin}" is not in the policy allow-list`, `Disable "${plugin}" in enabledPlugins of ${source.file}`));
        }
    }
    return findings;
}
function securityRules(ctx, flags) {
    const security = ctx.security();
    return flags
        .filter((flag) => security[flag] !== true)
        .map((flag) => finding('policy/omc-security-weaker', `omc:security.${flag}`, `the OMC security switch ${flag} is off, and the policy requires it`, `Set security.${flag} to true in ~/.config/claude-omc/config.jsonc or .claude/omc.jsonc`));
}
/** Every rule the policy names, run against the evidence. Findings are sorted by check id, then by path. */
export function checkPolicy(policy, evidence, options) {
    const ctx = { evidence, security: options.security };
    const findings = [];
    if (policy.permissions)
        findings.push(...permissionRules(ctx, policy.permissions));
    if (policy.sandbox)
        findings.push(...sandboxRules(ctx, policy.sandbox));
    if (policy.mcp)
        findings.push(...mcpRules(ctx, policy.mcp));
    if (policy.hooks)
        findings.push(...hookRules(ctx, policy.hooks));
    if (policy.env)
        findings.push(...envRules(ctx, policy.env));
    if (policy.plugins)
        findings.push(...pluginRules(ctx, policy.plugins));
    if (policy.omc?.requireSecurity && policy.omc.requireSecurity.length > 0) {
        findings.push(...securityRules(ctx, policy.omc.requireSecurity));
    }
    return findings.sort((a, b) => a.checkId.localeCompare(b.checkId) || a.ocPath.localeCompare(b.ocPath));
}
