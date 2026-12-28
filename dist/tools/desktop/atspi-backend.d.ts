/**
 * AT-SPI backend for the desktop tools (Linux X11 only).
 *
 * The accessibility tree and the actions run in scripts/desktop/atspi_dump.py, which needs python3-gi and
 * gir1.2-atspi-2.0. This module starts it with spawn (arguments and the action JSON go over stdin, not argv), reads
 * one JSON object from stdout and turns it into a WindowSnapshot or a DesktopError. It never shells out to a string.
 */
import { type DesktopBackend, type WindowSnapshot } from './types.js';
/** Time limits of the helper. Tests pass shorter ones; the tools use the defaults. */
export interface AtspiBackendOptions {
    snapshotTimeoutMs?: number;
    actTimeoutMs?: number;
}
/** Checks the JSON of a dump and returns the snapshot. Exported for tests: no process is started here. */
export declare function parseSnapshot(value: unknown): WindowSnapshot;
/** The AT-SPI backend. Each call starts one helper process; nothing is kept between calls. */
export declare function createAtspiBackend(options?: AtspiBackendOptions): DesktopBackend;
