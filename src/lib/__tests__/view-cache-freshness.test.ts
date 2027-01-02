import { describe, expect, it } from "vitest";
import { formatFreshnessNote as formatGitHubFreshnessNote } from "../github-view-cache.js";
import { formatFreshnessNote } from "../view-cache.js";

describe.each([
  ["view-cache", formatFreshnessNote],
  ["github-view-cache", formatGitHubFreshnessNote],
])("%s formatFreshnessNote", (_name, format) => {
  const now = 10_000_000_000;
  const note = (ageSec: number) => format("fresh", now - ageSec * 1000, now);

  it("keeps seconds, minutes and hours away from the unit boundaries", () => {
    expect(note(0)).toBe("Cached: 0s ago");
    expect(note(59)).toBe("Cached: 59s ago");
    expect(note(60)).toBe("Cached: 1m ago");
    expect(note(3509)).toBe("Cached: 58m ago");
    expect(note(3600)).toBe("Cached: 1h ago");
    expect(note(7 * 24 * 3600)).toBe("Cached: 168h ago");
  });

  it("moves to hours when the minutes round up to 60", () => {
    expect(note(3569)).toBe("Cached: 59m ago");
    expect(note(3570)).toBe("Cached: 1h ago");
    expect(note(3599)).toBe("Cached: 1h ago");
    expect(format("stale", now - 3590 * 1000, now)).toBe(
      "Cached: 1h ago (refreshing in background)",
    );
  });
});
