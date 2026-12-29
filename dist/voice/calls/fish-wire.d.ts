import type { OpenFishSocket } from './stream-ports.js';
/** Returns a function that opens Fish sockets with this key. `baseUrl` is only changed by tests. */
export declare function openFishSocket(apiKey: string, baseUrl?: string): OpenFishSocket;
