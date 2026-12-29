/**
 * Entry point of the bundled daemon (bridge/lsp-daemon.cjs):
 *   node lsp-daemon.cjs --socket <path> --pid <path>   run the daemon
 *   node lsp-daemon.cjs --status                       print whether the daemon answers, as JSON
 *
 * The daemon runs the local LSP tools with its own lspClientManager, so each language
 * server starts once for every session that shares this daemon.
 */
export {};
