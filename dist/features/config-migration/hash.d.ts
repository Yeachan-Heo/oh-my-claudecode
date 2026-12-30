/** JSON with object keys sorted at every depth, so equal values serialize identically. */
export declare function canonicalJson(value: unknown): string;
export declare function sha256Text(content: string | Uint8Array): string;
export declare function sha256Entry(entry: unknown): string;
