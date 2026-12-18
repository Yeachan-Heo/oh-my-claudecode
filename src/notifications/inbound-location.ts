/**
 * A location that comes with a chat message. Telegram sends a pin, a live location or a venue; Slack and Discord
 * messages carry no location field, so only Telegram gives one. The coordinates go on one line, and the metadata
 * goes in the untrusted-data envelope (D2-04, scripts/lib/context-text-sanitize.mjs): a place name is text the
 * sender chose. The metadata is only read when OMC_CHANNEL_MEDIA=1.
 */

export interface LocationMeta {
  lat: number;
  lon: number;
  accuracy?: number;
  name?: string;
  address?: string;
  /** pin: a dropped point; place: a venue with a name; live: a location shared for a while. */
  source: "pin" | "place" | "live";
  isLive: boolean;
}

/** A coordinate pair as the Bot API gives it. */
export interface TelegramPoint {
  latitude: number;
  longitude: number;
  horizontal_accuracy?: number;
  live_period?: number;
}

/** The location fields of a Telegram message. */
export interface TelegramLocationParts {
  location?: TelegramPoint;
  venue?: { location: TelegramPoint; title?: string; address?: string };
}

/** The location of a Telegram message, or null when it has none. A venue wins over a plain location. */
export function locationFromTelegram(message: TelegramLocationParts): LocationMeta | null {
  if (message.venue) {
    const point = message.venue.location;
    return {
      lat: point.latitude,
      lon: point.longitude,
      accuracy: point.horizontal_accuracy,
      name: message.venue.title,
      address: message.venue.address,
      source: "place",
      isLive: false,
    };
  }
  if (message.location) {
    const point = message.location;
    const isLive = point.live_period !== undefined;
    return {
      lat: point.latitude,
      lon: point.longitude,
      accuracy: point.horizontal_accuracy,
      source: isLive ? "live" : "pin",
      isLive,
    };
  }
  return null;
}

/** The pane part of a location: the coordinates, then the metadata inside the untrusted-data envelope. */
export async function locationPart(meta: LocationMeta): Promise<string> {
  const { untrustedEnvelopeAround } = await import("../../scripts/lib/context-text-sanitize.mjs");
  return `[location] ${meta.lat},${meta.lon}\n${untrustedEnvelopeAround(JSON.stringify(meta), "channel-message")}`;
}
