import { describe, it, expect } from "vitest";
import {
  LarkConfigError,
  larkProviderEnabled,
  notificationApp,
  resolveLarkProfiles,
} from "../lark-profiles.js";

const assistant = { appId: "cli_assistant", appSecret: "secret-a" };

describe("lark profiles", () => {
  it("rejects a steward with the same appId as the assistant", () => {
    const env = { OMC_FEISHU_STEWARD_APP_ID: "cli_assistant", OMC_FEISHU_STEWARD_APP_SECRET: "secret-s" };
    expect(() => resolveLarkProfiles(env, assistant)).toThrow(LarkConfigError);
  });

  it("requires the steward id and secret together", () => {
    expect(() => resolveLarkProfiles({ OMC_FEISHU_STEWARD_APP_ID: "cli_s" }, assistant)).toThrow(LarkConfigError);
  });

  it("keeps only the assistant when no steward is configured", () => {
    expect(resolveLarkProfiles({}, assistant)).toEqual({ assistant });
  });

  it("chooses the steward app for review notifications when the steward is configured", () => {
    const env = { OMC_FEISHU_STEWARD_APP_ID: "cli_steward", OMC_FEISHU_STEWARD_APP_SECRET: "secret-s" };
    const profiles = resolveLarkProfiles(env, assistant);
    expect(notificationApp(profiles)).toEqual({ appId: "cli_steward", appSecret: "secret-s" });
  });

  it("falls back to the assistant for notifications without a steward", () => {
    expect(notificationApp(resolveLarkProfiles({}, assistant))).toEqual(assistant);
  });

  it("switches the provider on only with OMC_FEISHU_PROVIDER=1", () => {
    expect(larkProviderEnabled({ OMC_FEISHU_PROVIDER: "1" })).toBe(true);
    expect(larkProviderEnabled({ OMC_FEISHU_PROVIDER: "true" })).toBe(false);
    expect(larkProviderEnabled({})).toBe(false);
  });
});
