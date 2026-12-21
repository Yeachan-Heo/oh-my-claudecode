/**
 * HUD line for an account session: the account of this session, its mode (auto, soft pin, hard pin), the bench still in force and the last
 * change of account with its reset time. The state comes from OMC_ACCOUNTS_STATE_DIR (set by the account session launcher). The HUD reads
 * only the pool state and journal there: no usage API, no credential file, no rate limits from stdin. Ids and reasons only; no label.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { causeWord, formatTime, journalChanges, readState, sessionAccount, } from '../../scripts/lib/accounts-view.mjs';
const nonEmpty = (value) => (value && value.trim() !== '' ? value.trim() : null);
/** The state directory of an account session, or null outside one. */
export function accountsStateDir(env = process.env) {
    return nonEmpty(env.OMC_ACCOUNTS_STATE_DIR);
}
// The command-line tokens of the gateway process (proxy-state.cjs PROXY_MARKER): a recycled pid that runs something else is not the gateway.
const PROXY_MARKER = ['provider-proxy', '_serve'];
// Liveness as the gateway client applies it (proxy-state.cjs isLive): a signal 0 to the pid (EPERM counts as alive) and, where /proc exists, a command line
// that carries the marker tokens.
function gatewayProcessLive(pid) {
    try {
        process.kill(pid, 0);
    }
    catch (error) {
        if (error.code !== 'EPERM')
            return false;
    }
    if (!existsSync('/proc/self/cmdline'))
        return true;
    try {
        const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        return PROXY_MARKER.every((token) => cmdline.includes(token));
    }
    catch {
        return false;
    }
}
// Gateway liveness from the pid file and the process: a missing, invalid or dead pid, or one that is not the gateway, is down.
function gatewayIsDown(gatewayDir) {
    let text;
    try {
        text = readFileSync(join(gatewayDir, 'proxy.pid'), 'utf8').trim();
    }
    catch {
        return true;
    }
    if (!/^\d+$/.test(text))
        return true;
    const pid = Number(text);
    if (pid < 2)
        return true;
    return !gatewayProcessLive(pid);
}
/** The account view of one session. `accountsDir` is OMC_ACCOUNTS_STATE_DIR; the gateway state directory sits next to it. */
export function accountPoolView(accountsDir, sessionId, now, env = process.env) {
    const gatewayDir = nonEmpty(env.OMC_PROVIDER_PROXY_DIR) ?? join(dirname(accountsDir), 'proxy');
    const base = { gatewayDown: gatewayIsDown(gatewayDir) };
    if (sessionId === null)
        return { accountId: null, mode: 'auto', benched: null, lastChange: null, ...base };
    const state = readState(accountsDir);
    const view = sessionAccount(state, sessionId, now);
    const { changes } = journalChanges(accountsDir, sessionId);
    const last = changes.length > 0 ? changes[changes.length - 1] : null;
    return {
        accountId: view.account,
        mode: view.mode,
        benched: view.benched,
        lastChange: last,
        ...base,
    };
}
const MODE_LABEL = {
    auto: 'auto',
    soft: 'pinned (soft)',
    hard: 'pinned (hard)',
};
// `A -> B` with the reason and the reset time of the bench that moved the session, when there is one.
function lastChangeLabel(change) {
    const move = `last: ${change.from} -> ${change.to}`;
    if (change.cause === null || change.reset === null)
        return move;
    return `${move} (${causeWord(change.cause)}, reset ${formatTime(change.reset)})`;
}
/** One line for the HUD. */
export function renderAccountPool(view) {
    const parts = [`pool: ${view.accountId ?? 'no account yet'}`, MODE_LABEL[view.mode]];
    if (view.benched)
        parts.push(`benched (${causeWord(view.benched.reason)}) until ${formatTime(view.benched.reset)}`);
    if (view.lastChange)
        parts.push(lastChangeLabel(view.lastChange));
    if (view.gatewayDown)
        parts.push('account gateway down');
    return parts.join(' · ');
}
