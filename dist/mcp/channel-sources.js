const SOURCE_NAME = /^[a-z][a-z0-9-]*$/;
const registry = new Map();
export function registerChannelSource(name, factory, options = {}) {
    if (!SOURCE_NAME.test(name))
        throw new Error(`invalid channel source name: ${name}`);
    if (registry.has(name))
        throw new Error(`channel source already registered: ${name}`);
    if (options.durable && !options.singleton) {
        throw new Error(`durable channel source must also be a singleton: ${name}`);
    }
    registry.set(name, {
        name,
        factory,
        singleton: options.singleton ?? false,
        durable: options.durable ?? false,
        trusted: options.trusted ?? false,
        stateDir: options.stateDir,
        restoreReply: options.restoreReply,
    });
}
export function getChannelSource(name) {
    return registry.get(name);
}
/** Splits the OMC_CHANNEL_SOURCES value. Empty entries are dropped. */
export function parseChannelSourceList(value) {
    return (value ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
}
/** The source names the server starts. Unset means the inbox, as the server ran it before sources existed; an empty value starts none. */
export function channelSourceNames(value) {
    return value === undefined ? ['inbox'] : parseChannelSourceList(value);
}
