import { afterEach, describe, expect, it, vi } from "vitest";
import { setupInstructions } from "../../notifications/platform-setup.js";
import { notifyCommand } from "../commands/notify.js";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("setupInstructions (T4)", () => {
  it("names the Teams messaging endpoint, the switch and every OMC_TEAMS variable", () => {
    const text = setupInstructions("teams") ?? "";
    expect(text).toContain("/api/messages");
    expect(text).toContain("OMC_TEAMS=1");
    expect(text).toContain("OMC_TEAMS_APP_ID");
    expect(text).toContain("OMC_TEAMS_APP_PASSWORD");
    expect(text).toContain("OMC_TEAMS_TENANT_ID");
    expect(text).toContain("OMC_TEAMS_REQUIRE_MENTION");
  });

  it("names the WhatsApp Cloud webhook path and the variables it needs", () => {
    const text = setupInstructions("whatsapp-cloud") ?? "";
    expect(text).toContain("/whatsapp/webhook");
    expect(text).toContain("OMC_WHATSAPP_CLOUD=1");
    expect(text).toContain("OMC_WHATSAPP_CLOUD_APP_SECRET");
    expect(text).toContain("OMC_WHATSAPP_CLOUD_VERIFY_TOKEN");
    expect(text).toContain("OMC_WHATSAPP_CLOUD_ACCESS_TOKEN");
  });

  it("has no setup text for a platform without one", () => {
    expect(setupInstructions("ntfy")).toBeNull();
  });
});

describe("omc notify setup", () => {
  it("prints the setup text for a known platform", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });
    await notifyCommand().parseAsync(["setup", "teams"], { from: "user" });
    expect(lines.join("\n")).toContain("/api/messages");
    expect(process.exitCode).toBeUndefined();
  });

  it("exits 2 and prints nothing to stdout for an unknown platform", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });
    await notifyCommand().parseAsync(["setup", "no-such-platform"], { from: "user" });
    expect(process.exitCode).toBe(2);
    expect(logged).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("no-such-platform");
  });
});
