/**
 * Arguments of the x_search tool and their checks, before any call to xAI. The rules follow hermes-agent's
 * apps/docs/content/en/user-guide/features/x-search.md (MIT): handles without a leading @, at most 10 per filter, the
 * two handle filters exclusive, and dates as YYYY-MM-DD where from_date is not later than today (UTC) or than to_date.
 */

import { z } from 'zod';

/** The most handles one handle filter takes. */
export const X_SEARCH_MAX_HANDLES = 10;
/** The shape of an X username: 1 to 15 letters, digits or underscores. */
const X_HANDLE = /^[A-Za-z0-9_]{1,15}$/;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const xSearchShape = {
  query: z.string().min(1).describe('What to look up on X.'),
  allowed_x_handles: z
    .array(z.string())
    .optional()
    .describe('Handles to include exclusively, at most 10. A leading @ is stripped. Not combined with excluded_x_handles.'),
  excluded_x_handles: z
    .array(z.string())
    .optional()
    .describe('Handles to exclude, at most 10. Not combined with allowed_x_handles.'),
  from_date: z.string().optional().describe('Start date, YYYY-MM-DD, not later than today (UTC).'),
  to_date: z.string().optional().describe('End date, YYYY-MM-DD, not earlier than from_date. May be in the future.'),
  enable_image_understanding: z.boolean().optional().describe('Ask xAI to analyze images attached to matching posts.'),
  enable_video_understanding: z.boolean().optional().describe('Ask xAI to analyze videos attached to matching posts.'),
};

export const xSearchInput = z.object(xSearchShape);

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

export type XSearchCheck = { ok: true; query: string; filters: XSearchFilters } | { ok: false; error: string };

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/** Checks the arguments of one call. `now` is the instant of the call; dates are UTC calendar days. */
export function checkXSearchArgs(args: XSearchArgs, now: Date = new Date()): XSearchCheck {
  const query = args.query.trim();
  if (query === '') return { ok: false, error: 'query must not be empty' };

  const allowed = handleFilter('allowed_x_handles', args.allowed_x_handles);
  if (!allowed.ok) return allowed;
  const excluded = handleFilter('excluded_x_handles', args.excluded_x_handles);
  if (!excluded.ok) return excluded;
  if (allowed.value !== undefined && excluded.value !== undefined) {
    return { ok: false, error: 'allowed_x_handles and excluded_x_handles cannot be used together' };
  }

  const from = dateFilter('from_date', args.from_date);
  if (!from.ok) return from;
  const to = dateFilter('to_date', args.to_date);
  if (!to.ok) return to;
  const today = now.toISOString().slice(0, 10);
  if (from.value !== undefined && from.value > today) {
    return { ok: false, error: 'from_date is later than today (UTC)' };
  }
  if (from.value !== undefined && to.value !== undefined && from.value > to.value) {
    return { ok: false, error: 'from_date is later than to_date' };
  }

  const filters: XSearchFilters = {};
  if (allowed.value !== undefined) filters.allowed_x_handles = allowed.value;
  if (excluded.value !== undefined) filters.excluded_x_handles = excluded.value;
  if (from.value !== undefined) filters.from_date = from.value;
  if (to.value !== undefined) filters.to_date = to.value;
  if (args.enable_image_understanding !== undefined) {
    filters.enable_image_understanding = args.enable_image_understanding;
  }
  if (args.enable_video_understanding !== undefined) {
    filters.enable_video_understanding = args.enable_video_understanding;
  }
  return { ok: true, query, filters };
}

/** A handle list without its leading @; undefined when the caller gave none. */
function handleFilter(name: string, raw: string[] | undefined): Checked<string[] | undefined> {
  if (raw === undefined || raw.length === 0) return { ok: true, value: undefined };
  if (raw.length > X_SEARCH_MAX_HANDLES) {
    return { ok: false, error: `${name} takes at most ${X_SEARCH_MAX_HANDLES} handles` };
  }
  const handles = raw.map((handle) => handle.trim().replace(/^@/, '').trim());
  if (handles.some((handle) => handle === '')) return { ok: false, error: `${name} has an empty handle` };
  const invalid = handles.find((handle) => !X_HANDLE.test(handle));
  if (invalid !== undefined) {
    return { ok: false, error: `${name} has a value that is not a valid handle: ${JSON.stringify(invalid)} (1 to 15 letters, digits or _)` };
  }
  return { ok: true, value: [...new Set(handles)] };
}

/** A YYYY-MM-DD date that exists in the calendar; undefined when the caller gave none. */
function dateFilter(name: string, raw: string | undefined): Checked<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isCalendarDate(raw)) return { ok: false, error: `${name} must be a date as YYYY-MM-DD` };
  return { ok: true, value: raw };
}

function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
