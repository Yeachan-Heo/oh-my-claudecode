/**
 * OMC HUD - Usage API
 *
 * Fetches rate limit usage from Anthropic's OAuth API, with overrides for
 * third-party providers (z.ai, MiniMax, Kimi) detected via ANTHROPIC_BASE_URL.
 * Based on claude-hud implementation by jarrodwatts.
 *
 * Authentication:
 * - macOS: Reads from Keychain "Claude Code-credentials"
 * - Linux/fallback: Reads from ~/.claude/.credentials.json
 *
 * API: api.anthropic.com/api/oauth/usage
 * Response: { five_hour: { utilization }, seven_day: { utilization } }
 */
import { type RateLimits, type UsageResult } from './types.js';
interface OAuthCredentials {
    accessToken: string;
    expiresAt?: number;
    refreshToken?: string;
    /** Hash of stable account metadata or a persisted legacy credential identity. */
    profileIdentity?: string;
    /** True when account metadata could not be read, so profile scoping is inconclusive. */
    profileIdentityUnavailable?: boolean;
    /** Where the credentials were read from, needed for write-back */
    source?: 'keychain' | 'file' | 'env';
    /** Keychain account name used when reading (null = service-only lookup) */
    keychainAccount?: string | null;
    /** Subscription type from OAuth credentials (e.g. 'enterprise') */
    subscriptionType?: string;
    /** Rate limit tier from OAuth credentials (e.g. 'default_claude_zero') */
    rateLimitTier?: string;
}
interface UsageApiResponse {
    five_hour?: {
        utilization?: number;
        resets_at?: string;
    };
    seven_day?: {
        utilization?: number;
        resets_at?: string;
    };
    seven_day_sonnet?: {
        utilization?: number;
        resets_at?: string;
    };
    seven_day_opus?: {
        utilization?: number;
        resets_at?: string;
    };
    extra_usage?: {
        utilization?: number;
        spent_usd?: number;
        limit_usd?: number;
        resets_at?: string;
        is_enabled?: boolean;
        used_credits?: number;
        monthly_limit?: number | null;
        currency?: string;
        decimal_places?: number;
    };
    limits?: Array<{
        kind?: string;
        group?: string;
        percent?: number;
        is_active?: boolean;
        resets_at?: string;
        scope?: {
            model?: {
                id?: string | null;
                display_name?: string | null;
            } | null;
            surface?: unknown;
        } | null;
    }>;
}
interface ParseUsageResponseOptions {
    /** Subscription type from OAuth credentials (for distinguishing Max/Pro overage from Enterprise billing) */
    subscriptionType?: string | null;
    /** Rate limit tier from OAuth credentials; claude_zero tiers behave like Enterprise billing */
    rateLimitTier?: string | null;
}
interface ZaiQuotaResponse {
    data?: {
        limits?: Array<{
            type: string;
            percentage: number;
            remain_count?: number;
            quota_count?: number;
            currentValue?: number;
            usage?: number;
            nextResetTime?: number;
            unit?: number;
            number?: number;
        }>;
    };
}
/**
 * Check if a URL points to z.ai (exact hostname match)
 */
export declare function isZaiHost(urlString: string): boolean;
/**
 * Check if a URL points to MiniMax.
 * Matches all known MiniMax domains:
 *   - minimax.io / *.minimax.io  (international)
 *   - minimaxi.com / *.minimaxi.com  (China)
 *   - minimax.com / *.minimax.com  (China alternative)
 */
export declare function isMinimaxHost(urlString: string): boolean;
/**
 * Check if a URL points to the Kimi For Coding platform (kimi.com).
 * Matches kimi.com and any subdomain (e.g. api.kimi.com). The Moonshot open
 * platform (api.moonshot.ai / api.moonshot.cn) is intentionally NOT matched:
 * it exposes balance, not plan quota windows (no /usages endpoint).
 */
export declare function isKimiHost(urlString: string): boolean;
/**
 * Kimi For Coding `/usages` payload (GET {origin}/coding/v1/usages).
 * Reverse-engineered from the open-source kimi-code CLI
 * (MoonshotAI/kimi-code, packages/oauth/src/managed-usage.ts) and verified
 * against the live endpoint with an API key.
 *
 * Quirk: `limit`/`used`/`remaining` arrive as JSON strings ("100"), not
 * numbers. `resetTime` is ISO 8601 with nano-precision fractional seconds.
 *
 * Shape (abridged live payload):
 *   {
 *     "usage":  { "limit": "100", "used": "45", "remaining": "55", "resetTime": "..." },  // weekly window
 *     "limits": [
 *       { "window": { "duration": 300, "timeUnit": "TIME_UNIT_MINUTE" },                    // 5h window
 *         "detail": { "limit": "100", "used": "2", "remaining": "98", "resetTime": "..." } }
 *     ],
 *     "boosterWallet": { ... }  // optional extra (metered) monthly spend
 *   }
 */
interface KimiQuotaRow {
    /** Fields are string-typed in the wire format; numbers tolerated for robustness */
    limit?: number | string;
    used?: number | string;
    remaining?: number | string;
    /** ISO 8601, may carry nano-precision fraction (".628002Z") */
    resetTime?: string;
    /** Aliases observed across payload versions (per kimi-code's loose parser) */
    reset_at?: string;
    resetAt?: string;
}
interface KimiUsageResponse {
    usage?: KimiQuotaRow;
    limits?: Array<{
        window?: {
            duration?: number;
            timeUnit?: string;
        };
        detail?: KimiQuotaRow;
    } & KimiQuotaRow>;
    boosterWallet?: {
        balance?: {
            type?: string;
            amount?: number;
            amountLeft?: number;
        };
        monthlyChargeLimit?: {
            priceInCents?: number;
            currency?: string;
        };
        monthlyUsed?: {
            priceInCents?: number;
            currency?: string;
        };
        monthlyChargeLimitEnabled?: boolean;
    };
}
interface MinimaxModelRemain {
    model_name: string;
    current_interval_total_count: number;
    /** Remaining request count in the current 5-hour window */
    current_interval_usage_count: number;
    start_time: number;
    end_time: number;
    remains_time: number;
    current_weekly_total_count: number;
    /** Remaining request count in the current weekly window */
    current_weekly_usage_count: number;
    weekly_start_time: number;
    weekly_end_time: number;
    weekly_remains_time: number;
}
interface MinimaxCodingPlanResponse {
    model_remains?: MinimaxModelRemain[];
    base_resp?: {
        status_code: number;
        status_msg: string;
    };
}
type KeychainCredentialLookup = {
    status: 'found';
    credentials: OAuthCredentials;
} | {
    status: 'missing';
} | {
    status: 'unavailable';
};
/**
 * Read OAuth credentials from macOS Keychain
 */
export declare function readKeychainCredentials(): KeychainCredentialLookup;
/** Return a non-reversible identity for the source and credential used by getUsage. */
export declare function getUsageCredentialIdentity(includeEnvironmentCredentials?: boolean, refreshStoredCredentials?: boolean): string | null;
/**
 * Get subscription info from OAuth credentials.
 * Returns subscriptionType and rateLimitTier (null when unavailable; never throws).
 */
export declare function getSubscriptionInfo(): {
    subscriptionType: string | null;
    rateLimitTier: string | null;
};
/**
 * Build the User-Agent for the OAuth usage request.
 *
 * The endpoint buckets its rate limit by User-Agent, and a request that does not
 * name a Claude Code *version* lands in a bucket that allows roughly one request
 * per hour. Measured against api.anthropic.com with a single OAuth token,
 * requests seconds apart, recording status and `retry-after` only:
 *
 *   User-Agent           | HTTP | retry-after
 *   ---------------------|------|--------------------------------------------
 *   (header omitted)     | 429  | 348s
 *   claude-code          | 429  | 349s / 348s - same absolute deadline
 *   claude-code/2.1.232  | 403  | none - the endpoint's real answer
 *   claude-code/9.9.9    | 403  | none - the endpoint's real answer
 *
 * Node sends no User-Agent of its own, so this call has been landing in the
 * throttled bucket and only the first request of each hour ever reached the API.
 *
 * The version is never invented. It comes from the Claude Code statusline
 * payload's `version` field. When we do not have one we send no header at all:
 * the bare product token was measured to share the throttled bucket, so it would
 * buy nothing while looking like a fix, and a made-up version would put a false
 * claim on the wire. The pattern is anchored because the value arrives as JSON
 * and an unanchored match would let stray characters into an outgoing header.
 */
export declare function buildUserAgent(clientVersion?: string): string | undefined;
/**
 * Parse API response into RateLimits
 */
export declare function parseUsageResponse(response: UsageApiResponse, options?: ParseUsageResponseOptions): RateLimits | null;
/**
 * Parse z.ai API response into RateLimits.
 *
 * Weekly TOKENS_LIMIT exists only for plans purchased on/after 2026-02-12
 * (UTC+8); older accounts return only the 5-hour bucket regardless of tier.
 * Classify by the entry's `unit` field (not nextResetTime) so buckets don't
 * swap near a weekly reset boundary; fall back to nextResetTime ordering
 * when `unit` is absent.
 */
export declare function parseZaiResponse(response: ZaiQuotaResponse): RateLimits | null;
/**
 * Parse MiniMax coding plan API response into RateLimits
 */
export declare function parseMinimaxResponse(response: MinimaxCodingPlanResponse): RateLimits | null;
/**
 * Parse Kimi For Coding `/usages` response into RateLimits.
 *
 * Mapping (verified against live payload):
 * - Top-level `usage` → weekly window (resetTime ~7 days out)
 * - `limits[]` entry whose window is exactly 300 minutes → 5-hour window
 *   (observed: window.duration=300, timeUnit=TIME_UNIT_MINUTE). Any other
 *   duration is dropped, never rendered under the HUD's "5h" label.
 * - `boosterWallet` (optional) → extra usage, USD only: the HUD's extra-usage
 *   renderer hard-codes "$", so CNY wallets are skipped rather than mislabeled.
 */
export declare function parseKimiResponse(response: KimiUsageResponse): RateLimits | null;
/**
 * Get usage data (with caching)
 *
 * Returns a UsageResult with:
 * - rateLimits: RateLimits on success, null on failure/no credentials
 * - error: categorized reason when API call fails (undefined on success or no credentials)
 *   - 'network': API call failed (timeout, HTTP error, parse error)
 *   - 'auth': credentials expired and refresh failed
 *   - 'no_credentials': no OAuth credentials available (expected for API key users)
 *   - 'rate_limited': API returned 429; stale data served if available, with exponential backoff
 *
 * @param opts.clientVersion Claude Code version for the usage API User-Agent
 *   (see buildUserAgent). Optional: callers without a statusline payload omit it
 *   and the header is left off rather than guessed.
 * @param opts.skipWarmCache Skip metadata-only cache hits when credential identity
 *   must be verified before using the returned usage data.
 * @param opts.refreshExpiredToken Refresh an expired OAuth token and write the
 *   new token back to the credential store. Only the rate-limit monitor (`omc wait`)
 *   sets it. The HUD never does: it reports an expired token as `auth` and leaves
 *   refresh and write-back to Claude Code.
 */
export declare function getUsage(opts?: {
    clientVersion?: string;
    skipWarmCache?: boolean;
    refreshExpiredToken?: boolean;
}): Promise<UsageResult>;
export {};
