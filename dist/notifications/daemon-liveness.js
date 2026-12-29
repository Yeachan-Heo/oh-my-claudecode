/**
 * Tells a busy reply listener from a stalled one (`omc channel status --probe`, OMC_CHANNELS_OPS=1).
 * A daemon whose last poll is more than STALE_POLL_INTERVALS poll intervals old is busy while its CPU time
 * still grows, for up to MAX_EXTENSIONS extra intervals (each logged), and stalled once the CPU time has been flat
 * for STALL_FLAT_INTERVALS intervals in a row (one flat interval is normal while a request waits on the network).
 * Nothing is signalled or killed.
 */
export const STALE_POLL_INTERVALS = 3;
export const MAX_EXTENSIONS = 6;
export const STALL_FLAT_INTERVALS = 3;
export async function probeLiveness(deps, intervalMs) {
    const { pid } = deps.readDaemon();
    if (pid === null)
        return { verdict: "stopped" };
    if (deps.available?.() === false)
        return { verdict: "unavailable" };
    const staleAfterMs = STALE_POLL_INTERVALS * intervalMs;
    const pollAgeMs = () => {
        const { lastPollAt } = deps.readDaemon();
        return lastPollAt === null ? Number.POSITIVE_INFINITY : deps.now() - Date.parse(lastPollAt);
    };
    let previous = deps.sample(pid);
    if (!previous)
        return { verdict: "stopped" };
    if (pollAgeMs() <= staleAfterMs)
        return { verdict: "ok", extensions: 0 };
    let extensions = 0;
    let flatIntervals = 0;
    for (;;) {
        await deps.sleep(intervalMs);
        const current = deps.sample(pid);
        if (!current)
            return { verdict: "stopped" };
        const ageMs = pollAgeMs();
        if (ageMs <= staleAfterMs)
            return { verdict: "ok", extensions };
        const cpuDelta = current.cpuTicks - previous.cpuTicks;
        const evidence = {
            pid,
            state: current.state,
            wchan: current.wchan,
            cpuDelta,
            rssKb: current.rssKb,
            lastPollAgeMs: ageMs,
        };
        previous = current;
        if (cpuDelta <= 0) {
            flatIntervals++;
            if (flatIntervals >= STALL_FLAT_INTERVALS)
                return { verdict: "stalled", evidence };
            continue;
        }
        flatIntervals = 0;
        if (extensions >= MAX_EXTENSIONS)
            return { verdict: "busy", extensions, evidence };
        extensions++;
        deps.log(`channel probe: poll ${ageMs} ms old, CPU grew by ${cpuDelta} ticks; extension ${extensions}/${MAX_EXTENSIONS}`);
    }
}
