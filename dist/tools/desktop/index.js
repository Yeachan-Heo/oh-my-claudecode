/**
 * The desktop tools, registered only when OMC_DESKTOP=1 is set when the server loads (off by default). The AT-SPI backend
 * is built per call, so loading this module starts no process.
 */
import { createAtspiBackend } from './atspi-backend.js';
import { DesktopRevisionEngine } from './revision.js';
import { buildDesktopTools } from './tools.js';
export const desktopToolsEnabled = (env = process.env) => env.OMC_DESKTOP === '1';
/** The two desktop tools over the AT-SPI backend and one engine shared by the server. */
export const desktopTools = buildDesktopTools({
    backend: () => createAtspiBackend(),
    engine: new DesktopRevisionEngine(),
});
