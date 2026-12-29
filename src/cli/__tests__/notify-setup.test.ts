import type { Command } from "commander";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setupInstructions } from "../../notifications/platform-setup.js";
import { senderAllowed } from "../../notifications/platforms/inbound.js";
import { notifyCommand } from "../commands/notify.js";

vi.mock("../../notifications/whatsapp-consent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../notifications/whatsapp-consent.js")>()),
  setupWhatsApp: vi.fn(),
}));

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

  it("tells the owner the sender format, the reply daemon condition and the probe command", () => {
    const text = setupInstructions("teams") ?? "";
    expect(text).toContain("<tenant id>:<AAD object id>");
    expect(text).toContain("notifications.reply.enabled");
    expect(text).toContain("node scripts/notify-probe.mjs teams");
  });

  it("admits the sender format from the instructions and refuses the bare object id", () => {
    const file = "/nonexistent/allow.json";
    expect(senderAllowed("teams", "tenant-1:aad-1", { OMC_TEAMS_ALLOWED_USERS: "tenant-1:aad-1" }, file)).toBe(true);
    expect(senderAllowed("teams", "tenant-1:aad-1", { OMC_TEAMS_ALLOWED_USERS: "aad-1" }, file)).toBe(false);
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

describe("omc setup [platform]", () => {
  let program: Command;

  beforeAll(async () => {
    process.env.OMC_CLI_SKIP_PARSE = "1";
    program = (await import("../index.js")).buildProgram();
  });

  afterAll(() => {
    delete process.env.OMC_CLI_SKIP_PARSE;
  });

  it("refuses the WhatsApp setup without the consent flag with exit 2", async () => {
    const { setupWhatsApp } = await import("../../notifications/whatsapp-consent.js");
    vi.mocked(setupWhatsApp).mockReturnValueOnce({ code: 2, message: "consent needed" } as never);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    await expect(program.parseAsync(["setup", "whatsapp"], { from: "user" })).rejects.toThrow("exit:2");
    expect(setupWhatsApp).toHaveBeenLastCalledWith({ acceptBanRisk: false });
  });

  it("passes --accept-ban-risk on to the WhatsApp setup and prints its outcome", async () => {
    const { setupWhatsApp } = await import("../../notifications/whatsapp-consent.js");
    vi.mocked(setupWhatsApp).mockReturnValueOnce({ code: 0, message: "WhatsApp consent recorded" } as never);
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      logged.push(String(line));
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await program.parseAsync(["setup", "whatsapp", "--accept-ban-risk"], { from: "user" });
    expect(setupWhatsApp).toHaveBeenLastCalledWith({ acceptBanRisk: true });
    expect(exit).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain("WhatsApp consent recorded");
  });

  it("exits 2 for an unknown setup target", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    await expect(program.parseAsync(["setup", "no-such-target"], { from: "user" })).rejects.toThrow("exit:2");
  });
});
