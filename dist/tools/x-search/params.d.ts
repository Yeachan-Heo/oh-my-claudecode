/**
 * Arguments of the x_search tool and their checks, before any call to xAI. The rules follow hermes-agent's
 * apps/docs/content/en/user-guide/features/x-search.md (MIT): handles without a leading @, at most 10 per filter, the
 * two handle filters exclusive, and dates as YYYY-MM-DD where from_date is not later than today (UTC) or than to_date.
 */
import { z } from 'zod';
/** The most handles one handle filter takes. */
export declare const X_SEARCH_MAX_HANDLES = 10;
export declare const xSearchShape: {
    query: z.ZodString;
    allowed_x_handles: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    excluded_x_handles: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    from_date: z.ZodOptional<z.ZodString>;
    to_date: z.ZodOptional<z.ZodString>;
    enable_image_understanding: z.ZodOptional<z.ZodBoolean>;
    enable_video_understanding: z.ZodOptional<z.ZodBoolean>;
};
export declare const xSearchInput: z.ZodObject<{
    query: z.ZodString;
    allowed_x_handles: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    excluded_x_handles: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    from_date: z.ZodOptional<z.ZodString>;
    to_date: z.ZodOptional<z.ZodString>;
    enable_image_understanding: z.ZodOptional<z.ZodBoolean>;
    enable_video_understanding: z.ZodOptional<z.ZodBoolean>;
}, "strip", z.ZodTypeAny, {
    query: string;
    allowed_x_handles?: string[] | undefined;
    excluded_x_handles?: string[] | undefined;
    from_date?: string | undefined;
    to_date?: string | undefined;
    enable_image_understanding?: boolean | undefined;
    enable_video_understanding?: boolean | undefined;
}, {
    query: string;
    allowed_x_handles?: string[] | undefined;
    excluded_x_handles?: string[] | undefined;
    from_date?: string | undefined;
    to_date?: string | undefined;
    enable_image_understanding?: boolean | undefined;
    enable_video_understanding?: boolean | undefined;
}>;
export type XSearchArgs = z.infer<typeof xSearchInput>;
/** The filters that go into the x_search tool of the request. Only the ones the caller set are present. */
export interface XSearchFilters {
    allowed_x_handles?: string[];
    excluded_x_handles?: string[];
    from_date?: string;
    to_date?: string;
    enable_image_understanding?: boolean;
    enable_video_understanding?: boolean;
}
export type XSearchCheck = {
    ok: true;
    query: string;
    filters: XSearchFilters;
} | {
    ok: false;
    error: string;
};
/** Checks the arguments of one call. `now` is the instant of the call; dates are UTC calendar days. */
export declare function checkXSearchArgs(args: XSearchArgs, now?: Date): XSearchCheck;
