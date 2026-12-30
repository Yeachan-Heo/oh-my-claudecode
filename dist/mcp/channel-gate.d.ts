/** Parses OMC_CHANNEL_ALLOWED_SENDERS. Each entry is `<source>:<sender>`, matched exactly. */
export declare function parseAllowedSenders(value: string | undefined): Set<string>;
/**
 * Decides whether an event may reach the session. An event with a sender passes only when
 * `<source>:<sender>` is listed. An event without a sender passes only from a trusted source.
 */
export declare class ChannelGate {
    private readonly allowedSenders;
    dropped: number;
    constructor(allowedSenders: ReadonlySet<string>);
    admit(source: string, trusted: boolean, sender: string | undefined): boolean;
}
