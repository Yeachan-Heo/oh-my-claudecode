/**
 * Checks of a rollback_packet_v0 document. Returns findings; an empty array means the packet passes.
 *
 * Text fields are read by the public/private text owner (scripts/lib/public-safe-text.mjs): a finding names a category and a reason,
 * never the matched text.
 */
export interface PacketFinding {
    readonly code: string;
    /** Location in the packet, for example `plan[0].requires_gate`. Empty for the whole document. */
    readonly path: string;
    readonly message: string;
}
/** The organization markers and allowed URLs of the public boundary configuration (regular expression strings). */
export interface PublicTextOptions {
    orgMarkers: string[];
    allowedUrls: string[];
}
export interface CheckOptions {
    /** True when `omc rollback-packet link` has linked a commit to this packet's goal. */
    readonly goalLinked: boolean;
    /** The public boundary settings of the text checks; when not given, only the built-in categories apply. */
    readonly publicText?: PublicTextOptions;
}
/** The finding codes that come from a text check: a refused packet names these codes, never the matched text. */
export declare const TEXT_FINDING_CODES: ReadonlySet<string>;
/** Checks a parsed JSON value. Schema errors stop the checks: the remaining rules need a valid packet. */
export declare function checkRollbackPacketData(raw: unknown, options: CheckOptions): PacketFinding[];
