/**
 * Chat platform adapters. A platform is an adapter with an id: it sends notifications, and optionally receives
 * messages. The built-in adapters and any registered ones are looked up by id; a platform is active when its
 * switch OMC_<ID>=1 is set (the id upper-cased, with dashes as underscores).
 */
import { BUILTIN_PLATFORM_ADAPTERS } from "./builtin.js";
const adapters = new Map();
for (const adapter of BUILTIN_PLATFORM_ADAPTERS)
    adapters.set(adapter.id, adapter);
/** Add an adapter under its id. A second adapter with the same id replaces the first. */
export function registerPlatform(adapter) {
    adapters.set(adapter.id, adapter);
}
export function platformAdapter(id) {
    return adapters.get(id);
}
export function platformAdapters() {
    return [...adapters.values()];
}
/** The adapter with this id when it can answer in a chat by chat id. */
export function chatAdapter(id) {
    const adapter = platformAdapter(id);
    return adapter?.sendToChat ? adapter : undefined;
}
/** The environment switch of a platform: OMC_<ID>, with dashes read as underscores. */
export function platformSwitchName(id) {
    return `OMC_${id.toUpperCase().replace(/-/g, "_")}`;
}
/** Each chat adapter's OMC_<ID> switch and its OMC_<ID>_* settings: what a session-end notification needs to reach the adapter. */
export function chatAdapterEnvironment() {
    const prefixes = platformAdapters().map((adapter) => platformSwitchName(adapter.id));
    return Object.fromEntries(Object.keys(process.env)
        .filter((key) => prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}_`)))
        .map((key) => [key, process.env[key]]));
}
/** Only the OMC_<ID> switches. They decide which chat adapters are configured, so the callback action reads the same decision as the notification action without the adapters' settings. */
export function chatAdapterSwitches() {
    return Object.fromEntries(platformAdapters().flatMap((adapter) => {
        const name = platformSwitchName(adapter.id);
        return process.env[name] === undefined ? [] : [[name, process.env[name]]];
    }));
}
/** An adapter is active when its switch is set to 1. */
export function isAdapterActivated(id, env = process.env) {
    return platformAdapter(id) !== undefined && env[platformSwitchName(id)] === "1";
}
