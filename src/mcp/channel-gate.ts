/** Parses OMC_CHANNEL_ALLOWED_SENDERS. Each entry is `<source>:<sender>`, matched exactly. */
export function parseAllowedSenders(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
}

/**
 * Decides whether an event may reach the session. An event with a sender passes only when
 * `<source>:<sender>` is listed. An event without a sender passes only from a trusted source.
 */
export class ChannelGate {
  dropped = 0;

  constructor(private readonly allowedSenders: ReadonlySet<string>) {}

  admit(source: string, trusted: boolean, sender: string | undefined): boolean {
    const allowed = sender === undefined ? trusted : this.allowedSenders.has(`${source}:${sender}`);
    if (!allowed) this.dropped += 1;
    return allowed;
  }
}
