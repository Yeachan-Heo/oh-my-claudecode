/**
 * The `guard-set` and `policy` adapters of the feature panel: the switch files of the tool policies (`omc tool-policy`). `read`
 * parses the files and starts no program. `apply` runs `omc tool-policy` in a child process, at the same site, so the file it
 * writes is the one `read` sees. A disable is refused before the command runs when a project or local file still enables one of
 * the rules: the command would refuse it too. The message gives that cause and does not name the file.
 */
import { readFileSync } from 'node:fs';
import { defaultSite, failureText, runProgram } from './command.js';
// @ts-expect-error the tool policy core is a standalone hook-safe JavaScript module
import { loadToolPolicyConfig, scopePath } from '../../../../scripts/lib/tool-policy.mjs';
// @ts-expect-error the tool policy core is a standalone hook-safe JavaScript module
import { GUARD_SET } from '../../../../scripts/lib/tool-policy-catalog.mjs';
import { POLICIES } from '../../../../scripts/lib/tool-policy-catalog.mjs';
const GUARDS = GUARD_SET;
const POLICY_NAMES = POLICIES.map((policy) => policy.name);
const LOGGED = 'Logs matches, does not block them.';
function configOf(site) {
    return loadToolPolicyConfig(site.cwd, site.home);
}
/** Whether a project or local switch file enables one of `names`. The files are read and never written. */
function projectEnables(site, names) {
    return ['project', 'local'].some((scope) => {
        try {
            const path = scopePath(scope, site.cwd, site.home);
            const data = JSON.parse(readFileSync(path, 'utf8'));
            return Array.isArray(data.enabledPolicies) && data.enabledPolicies.some((name) => names.includes(name));
        }
        catch {
            return false;
        }
    });
}
// The guard set is on when every rule is enabled. It is observe when every rule only logs (the global mode counts too).
function readGuardSet(site) {
    const config = configOf(site);
    const enabled = GUARDS.filter((name) => config.enabled.has(name)).length;
    if (enabled === 0)
        return { state: 'off' };
    if (enabled < GUARDS.length)
        return { state: 'custom', note: 'Only some guard rules are enabled.' };
    const logged = GUARDS.filter((name) => config.mode === 'observe' || config.observe.has(name)).length;
    if (logged === GUARDS.length)
        return { state: 'on', mode: 'observe', note: LOGGED };
    if (logged === 0)
        return { state: 'on', mode: 'enforce' };
    return { state: 'custom', note: 'Some guard rules only log matches and others block them.' };
}
function readPolicy(site, item) {
    if (item === undefined || !POLICY_NAMES.includes(item))
        return { state: 'custom', note: 'No policy is named for this switch.' };
    const config = configOf(site);
    if (!config.enabled.has(item))
        return { state: 'off' };
    if (config.mode === 'observe' || config.observe.has(item))
        return { state: 'on', mode: 'observe', note: LOGGED };
    return { state: 'on', mode: 'enforce' };
}
/** The guard set: its rules are enabled together in observe mode, so they log what they would refuse. */
export function guardSetAdapter(siteOf = defaultSite) {
    return {
        read: () => readGuardSet(siteOf()),
        async apply(to, opts) {
            const site = siteOf();
            const action = to === 'on' ? 'enable' : 'disable';
            if (to === 'off' && projectEnables(site, GUARDS)) {
                return { ok: false, message: 'The guard set stays enabled by a project or local switch file. Disable those entries there first.' };
            }
            const command = `omc tool-policy guard-set ${action}`;
            const outcome = await runProgram([...site.omc, 'tool-policy', 'guard-set', action], { env: opts.env, cwd: site.cwd });
            if (outcome.status !== 'ok')
                return { ok: false, message: failureText(outcome, command) };
            return to === 'on'
                ? { ok: true, message: 'Enabled in observe mode: matches are logged and not refused.' }
                : { ok: true, message: 'Disabled. Rules you wrote by hand stay.' };
        },
    };
}
/** One catalog policy, switched in the user's switch file. */
export function policyAdapter(siteOf = defaultSite) {
    return {
        read: (item) => readPolicy(siteOf(), item),
        async apply(to, opts) {
            const site = siteOf();
            const name = opts.item;
            if (name === undefined || !POLICY_NAMES.includes(name))
                return { ok: false, message: 'Unknown policy; nothing was changed.' };
            if (to === 'off' && projectEnables(site, [name])) {
                return { ok: false, message: 'The policy stays enabled by a project or local switch file. Disable it there first.' };
            }
            const action = to === 'on' ? 'enable' : 'disable';
            const command = `omc tool-policy ${action}`;
            // The user's file is named explicitly: without it the command writes the project file.
            const outcome = await runProgram([...site.omc, 'tool-policy', action, name, '--scope', 'user'], { env: opts.env, cwd: site.cwd });
            if (outcome.status !== 'ok')
                return { ok: false, message: failureText(outcome, command) };
            return to === 'on'
                ? { ok: true, message: 'Enabled in your user switch file.' }
                : { ok: true, message: 'Disabled in your user switch file.' };
        },
    };
}
