/**
 * The pairing QR code of an unofficial client, as a file under its auth directory. The listener is a detached process
 * without a terminal, so the code cannot be printed; the log names the file instead. Whoever scans the code pairs the
 * account, so only the owner can read the file, it is never logged, and it is removed once the account is paired.
 */
export declare function writePairingQr(file: string, content: string | Buffer): void;
export declare function removePairingQr(file: string): void;
