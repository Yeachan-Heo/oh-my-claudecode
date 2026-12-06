import { describe, it, expect } from "vitest";
import {
  isShortTeamFollowupRequest,
  isShortRalphFollowupRequest,
  isApprovedExecutionFollowupShortcut,
} from "../followup-planner.js";

describe("team/followup-planner", () => {
  describe("isShortTeamFollowupRequest", () => {
    it.each([
      "team",
      "team please",
      "/team",
      "run team",
      "start team",
      "launch team",
      "go team",
      "team으로 해줘",
    ])("matches %s", (value) => {
      expect(isShortTeamFollowupRequest(value)).toBe(true);
    });

    it.each([
      "team now please do it",
      "please run the team",
      "autopilot team",
      "",
    ])("rejects %s", (value) => {
      expect(isShortTeamFollowupRequest(value)).toBe(false);
    });
  });

  describe("isShortRalphFollowupRequest", () => {
    it.each([
      "ralph",
      "ralph please",
      "/ralph",
      "run ralph",
      "start ralph",
      "launch ralph",
      "go ralph",
    ])("matches %s", (value) => {
      expect(isShortRalphFollowupRequest(value)).toBe(true);
    });

    it.each(["ralph do everything", "please run ralph now", ""])(
      "rejects %s",
      (value) => {
        expect(isShortRalphFollowupRequest(value)).toBe(false);
      },
    );
  });

  describe("isApprovedExecutionFollowupShortcut", () => {
    it("requires planningComplete=true", () => {
      expect(
        isApprovedExecutionFollowupShortcut("team", "team", {
          planningComplete: false,
          priorSkill: "ralplan",
          ralplanTerminal: true,
          approvedExecutionLaunchHint: true,
        }),
      ).toBe(false);
    });

    it("requires priorSkill=ralplan", () => {
      expect(
        isApprovedExecutionFollowupShortcut("team", "team", {
          planningComplete: true,
          priorSkill: "plan",
          ralplanTerminal: true,
          approvedExecutionLaunchHint: true,
        }),
      ).toBe(false);
    });

    it("requires ralplan to be terminal so compact continuation cannot launch execution mid-plan", () => {
      expect(
        isApprovedExecutionFollowupShortcut("team", "team", {
          planningComplete: true,
          priorSkill: "ralplan",
          ralplanTerminal: false,
          approvedExecutionLaunchHint: true,
        }),
      ).toBe(false);
    });

    it("requires an approved launch hint before short follow-up execution", () => {
      expect(
        isApprovedExecutionFollowupShortcut("team", "team", {
          planningComplete: true,
          priorSkill: "ralplan",
          ralplanTerminal: true,
          approvedExecutionLaunchHint: false,
        }),
      ).toBe(false);
    });

    it("matches approved team follow-up", () => {
      expect(
        isApprovedExecutionFollowupShortcut("team", "team", {
          planningComplete: true,
          priorSkill: "ralplan",
          ralplanTerminal: true,
          approvedExecutionLaunchHint: true,
        }),
      ).toBe(true);
    });

    it("matches approved ralph follow-up", () => {
      expect(
        isApprovedExecutionFollowupShortcut("ralph", "ralph", {
          planningComplete: true,
          priorSkill: "ralplan",
          ralplanTerminal: true,
          approvedExecutionLaunchHint: true,
        }),
      ).toBe(true);
    });
  });

});
