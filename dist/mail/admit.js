/**
 * Admission of one mail for the mail trigger: the single From address, the sender list, freshness, the address tokens and
 * the trust level. The level ladder is verified > asserted > unverified. mailauth gives verified when DMARC passes for the
 * From domain. The Authentication-Results header of the pinned authserv-id gives asserted. Anything else is unverified.
 * Reply-To, the display name and a header written by the sender never count.
 */
import { addressOf, authenticationResult, headerValue, parseMessage } from '../mcp/sources/email-message.js';
const RANK = { unverified: 0, asserted: 1, verified: 2 };
/**
 * Decides whether one raw message may start a run. Checks run from the cheap ones to the network one: a message that
 * fails the sender gate never reaches mailauth.
 */
export async function admitMail(raw, cfg, nowMs) {
    if (cfg.allowedSenders.length === 0)
        return { admitted: false, reason: 'account-disabled' };
    const message = parseMessage(raw);
    const from = message.headers.filter((header) => header.name === 'from');
    const sender = from.length === 1 ? singleAddress(from[0].value) : undefined;
    if (sender === undefined)
        return { admitted: false, reason: 'invalid-from' };
    const sentMs = Date.parse(headerValue(message.headers, 'date') ?? '');
    if (Number.isNaN(sentMs))
        return { admitted: false, reason: 'invalid-date' };
    if (nowMs - sentMs > cfg.maxAgeMinutes * 60_000)
        return { admitted: false, reason: 'message-too-old' };
    const gate = gateOf(message.headers, sender, cfg);
    if (gate === undefined)
        return { admitted: false, reason: 'sender-not-allowed' };
    const level = await levelOf(raw, message.headers, sender, cfg.authservId);
    if (RANK[level] < RANK[cfg.min ?? 'verified'])
        return { admitted: false, reason: 'level-below-min', level };
    return { admitted: true, sender, level, gate };
}
/** The address of a From value that names exactly one mailbox. A value with two addresses is refused. */
function singleAddress(value) {
    const mailboxes = value.match(/[^\s<>"',;]+@[^\s<>"',;]+/g) ?? [];
    return mailboxes.length === 1 ? addressOf(value) : undefined;
}
function gateOf(headers, sender, cfg) {
    const domain = sender.slice(sender.lastIndexOf('@') + 1);
    const listed = cfg.allowedSenders.some((entry) => entry.startsWith('@') ? entry.slice(1).toLowerCase() === domain : entry.toLowerCase() === sender);
    if (listed)
        return 'list';
    const to = headerValue(headers, 'to') ?? '';
    for (const match of to.matchAll(/\+([^+@\s<>,;"]+)@/g)) {
        const designated = Object.entries(cfg.tokens ?? {}).find(([token]) => token === match[1])?.[1];
        if (designated !== undefined && designated.toLowerCase() === sender)
            return 'token';
    }
    return undefined;
}
async function levelOf(raw, headers, sender, authservId) {
    if (await dmarcPasses(raw))
        return 'verified';
    if (authservId !== undefined && authenticationResult(headers, authservId, sender).ok)
        return 'asserted';
    return 'unverified';
}
/**
 * DMARC through mailauth, loaded on first use: it is an optional dependency. When it is missing the import fails, and the
 * message is not admitted, so the level never drops silently.
 */
async function dmarcPasses(raw) {
    const { authenticate } = await import('mailauth');
    const result = await authenticate(raw, { disableArc: true, disableBimi: true });
    return result.dmarc !== false && result.dmarc.status.result === 'pass';
}
