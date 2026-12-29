/**
 * The web_search tool (group `web`, registered only when OMC_ENABLE_TOOLS names `web`). It searches through the
 * configured provider (web-search/select.ts), keeps a successful answer for the cache window (web-search/cache.ts),
 * and returns the rows framed as untrusted data (web-search/wrap.ts).
 */
import type { ToolDef } from '../mcp/tool-registry.js';
import { type FetchLike } from './web-search/types.js';
/** The web_search tool for an environment. `fetchImpl` is the HTTP client; tests pass a fake. */
export declare function buildWebSearchTools(env: NodeJS.ProcessEnv, fetchImpl?: FetchLike): ToolDef[];
