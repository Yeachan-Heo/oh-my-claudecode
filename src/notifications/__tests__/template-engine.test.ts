/**
 * Tests for the template interpolation engine.
 *
 * Covers:
 * - Simple variable interpolation
 * - Missing variables become empty string
 * - {{#if}}...{{/if}} conditionals
 * - Computed variables (duration, time, modesDisplay, etc.)
 * - Template validation
 * - JSON body template rendering
 */

import { describe, it, expect } from "vitest";
import {
  interpolateTemplate,
  validateTemplate,
  computeTemplateVariables,
  renderBodyTemplate,
} from "../template-engine.js";
import type { NotificationPayload } from "../types.js";

/** Build a minimal payload for testing. */
function makePayload(
  overrides: Partial<NotificationPayload> = {},
): NotificationPayload {
  return {
    event: "session-end",
    sessionId: "test-session-123",
    message: "",
    timestamp: "2026-02-25T10:30:00.000Z",
    ...overrides,
  };
}

describe("interpolateTemplate", () => {
  it("replaces simple variables", () => {
    const payload = makePayload({ projectName: "my-project" });
    const result = interpolateTemplate("Hello {{projectName}}", payload);
    expect(result).toBe("Hello my-project");
  });

  it("replaces multiple variables", () => {
    const payload = makePayload({
      sessionId: "s1",
      projectName: "proj",
    });
    const result = interpolateTemplate(
      "Session {{sessionId}} in {{projectName}}",
      payload,
    );
    expect(result).toBe("Session s1 in proj");
  });

  it("replaces unknown/missing variables with empty string", () => {
    const payload = makePayload();
    const result = interpolateTemplate("Value: {{nonexistent}}", payload);
    expect(result).toBe("Value:");
  });

  it("replaces undefined payload fields with empty string", () => {
    const payload = makePayload({ projectName: undefined });
    const result = interpolateTemplate("Project: {{projectName}}", payload);
    expect(result).toBe("Project:");
  });
});

describe("{{#if}} conditionals", () => {
  it("shows content when variable is truthy", () => {
    const payload = makePayload({ tmuxSession: "omc-session" });
    const result = interpolateTemplate(
      "{{#if tmuxSession}}tmux: {{tmuxSession}}{{/if}}",
      payload,
    );
    expect(result).toBe("tmux: omc-session");
  });

  it("hides content when variable is empty", () => {
    const payload = makePayload({ tmuxSession: undefined });
    const result = interpolateTemplate(
      "{{#if tmuxSession}}tmux: {{tmuxSession}}{{/if}}",
      payload,
    );
    expect(result).toBe("");
  });

  it("hides content when variable is falsy (empty string)", () => {
    const payload = makePayload({ reason: "" });
    const result = interpolateTemplate(
      "{{#if reason}}Reason: {{reason}}{{/if}}",
      payload,
    );
    expect(result).toBe("");
  });

  it("handles incompleteTasks=0 as truthy (distinguishable from undefined)", () => {
    const payload = makePayload({ incompleteTasks: 0 });
    const result = interpolateTemplate(
      "{{#if incompleteTasks}}Tasks: {{incompleteTasks}}{{/if}}",
      payload,
    );
    expect(result).toBe("Tasks: 0");
  });

  it("handles incompleteTasks=undefined as falsy", () => {
    const payload = makePayload({ incompleteTasks: undefined });
    const result = interpolateTemplate(
      "{{#if incompleteTasks}}Tasks: {{incompleteTasks}}{{/if}}",
      payload,
    );
    expect(result).toBe("");
  });

  it("handles incompleteTasks>0 as truthy", () => {
    const payload = makePayload({ incompleteTasks: 5 });
    const result = interpolateTemplate(
      "{{#if incompleteTasks}}Tasks: {{incompleteTasks}}{{/if}}",
      payload,
    );
    expect(result).toBe("Tasks: 5");
  });

  it("handles multiline conditional content", () => {
    const payload = makePayload({ contextSummary: "did work" });
    const result = interpolateTemplate(
      "{{#if contextSummary}}\n**Summary:** {{contextSummary}}{{/if}}",
      payload,
    );
    expect(result).toBe("\n**Summary:** did work");
  });
});

describe("computed variables", () => {
  it("duration formats milliseconds", () => {
    const payload = makePayload({ durationMs: 323000 });
    const vars = computeTemplateVariables(payload);
    expect(vars.duration).toBe("5m 23s");
  });

  it("duration handles hours", () => {
    const payload = makePayload({ durationMs: 7323000 });
    const vars = computeTemplateVariables(payload);
    expect(vars.duration).toBe("2h 2m 3s");
  });

  it("duration handles zero/undefined as unknown", () => {
    expect(computeTemplateVariables(makePayload({ durationMs: 0 })).duration).toBe("unknown");
    expect(computeTemplateVariables(makePayload({ durationMs: undefined })).duration).toBe("unknown");
  });

  it("time formats timestamp", () => {
    const payload = makePayload({ timestamp: "2026-02-25T10:30:00.000Z" });
    const vars = computeTemplateVariables(payload);
    // Just check it's non-empty (locale-dependent)
    expect(vars.time).toBeTruthy();
  });

  it("modesDisplay joins modes", () => {
    const payload = makePayload({ modesUsed: ["ralph", "ultrawork"] });
    const vars = computeTemplateVariables(payload);
    expect(vars.modesDisplay).toBe("ralph, ultrawork");
  });

  it("modesDisplay is empty when no modes", () => {
    const payload = makePayload({ modesUsed: [] });
    const vars = computeTemplateVariables(payload);
    expect(vars.modesDisplay).toBe("");
  });

  it("iterationDisplay formats X/Y", () => {
    const payload = makePayload({ iteration: 3, maxIterations: 10 });
    const vars = computeTemplateVariables(payload);
    expect(vars.iterationDisplay).toBe("3/10");
  });

  it("iterationDisplay is empty when either is null", () => {
    expect(
      computeTemplateVariables(makePayload({ iteration: 3 })).iterationDisplay,
    ).toBe("");
    expect(
      computeTemplateVariables(makePayload({ maxIterations: 10 }))
        .iterationDisplay,
    ).toBe("");
  });

  it("agentDisplay formats completed/total", () => {
    const payload = makePayload({
      agentsSpawned: 5,
      agentsCompleted: 3,
    });
    const vars = computeTemplateVariables(payload);
    expect(vars.agentDisplay).toBe("3/5 completed");
  });

  it("agentDisplay defaults completed to 0", () => {
    const payload = makePayload({ agentsSpawned: 5 });
    const vars = computeTemplateVariables(payload);
    expect(vars.agentDisplay).toBe("0/5 completed");
  });

  it("agentDisplay is empty when agentsSpawned is undefined", () => {
    const payload = makePayload();
    const vars = computeTemplateVariables(payload);
    expect(vars.agentDisplay).toBe("");
  });

  it("projectDisplay uses projectName", () => {
    const payload = makePayload({ projectName: "my-proj" });
    const vars = computeTemplateVariables(payload);
    expect(vars.projectDisplay).toBe("my-proj");
  });

  it("projectDisplay falls back to basename of projectPath", () => {
    const payload = makePayload({
      projectName: undefined,
      projectPath: "/home/user/workspace/cool-project",
    });
    const vars = computeTemplateVariables(payload);
    expect(vars.projectDisplay).toBe("cool-project");
  });

  it("projectDisplay defaults to unknown", () => {
    const payload = makePayload({
      projectName: undefined,
      projectPath: undefined,
    });
    const vars = computeTemplateVariables(payload);
    expect(vars.projectDisplay).toBe("unknown");
  });

  it("footer includes tmux and project", () => {
    const payload = makePayload({
      tmuxSession: "omc-1",
      projectName: "proj",
    });
    const vars = computeTemplateVariables(payload);
    expect(vars.footer).toBe("**tmux:** `omc-1` | **project:** `proj`");
  });

  it("footer omits tmux when not set", () => {
    const payload = makePayload({ projectName: "proj" });
    const vars = computeTemplateVariables(payload);
    expect(vars.footer).toBe("**project:** `proj`");
  });

  it("tmuxTailBlock formats with code fence", () => {
    const payload = makePayload({ tmuxTail: "line1\nline2" });
    const vars = computeTemplateVariables(payload);
    expect(vars.tmuxTailBlock).toContain("**Recent output:**");
    expect(vars.tmuxTailBlock).toContain("```");
  });

  it("tmuxTailBlock is empty when no tmuxTail", () => {
    const payload = makePayload();
    const vars = computeTemplateVariables(payload);
    expect(vars.tmuxTailBlock).toBe("");
  });

  it("reasonDisplay falls back to unknown", () => {
    const payload = makePayload({ reason: undefined });
    const vars = computeTemplateVariables(payload);
    expect(vars.reasonDisplay).toBe("unknown");
  });

  it("reasonDisplay uses reason when present", () => {
    const payload = makePayload({ reason: "user_request" });
    const vars = computeTemplateVariables(payload);
    expect(vars.reasonDisplay).toBe("user_request");
  });
});

describe("lastAssistantMessage template variable", () => {
  it("renders the last assistant reply", () => {
    const payload = makePayload({ event: "session-idle", lastAssistantMessage: "Gotowe: 3 pliki" });
    expect(interpolateTemplate("Reply: {{lastAssistantMessage}}", payload)).toBe("Reply: Gotowe: 3 pliki");
  });

  it("is a known variable and is empty when there is no reply", () => {
    expect(validateTemplate("{{lastAssistantMessage}}").unknownVars).toEqual([]);
    expect(computeTemplateVariables(makePayload()).lastAssistantMessage).toBe("");
  });
});

describe("validateTemplate", () => {
  it("valid template has no unknown vars", () => {
    const result = validateTemplate("Hello {{projectName}} at {{time}}");
    expect(result.valid).toBe(true);
    expect(result.unknownVars).toEqual([]);
  });

  it("detects unknown variables", () => {
    const result = validateTemplate("{{typoVariable}} and {{sessionId}}");
    expect(result.valid).toBe(false);
    expect(result.unknownVars).toContain("typoVariable");
    expect(result.unknownVars).not.toContain("sessionId");
  });

  it("detects unknown vars in conditionals", () => {
    const result = validateTemplate("{{#if badVar}}content{{/if}}");
    expect(result.valid).toBe(false);
    expect(result.unknownVars).toContain("badVar");
  });

  it("does not duplicate unknown vars", () => {
    const result = validateTemplate("{{bad}} and {{bad}}");
    expect(result.unknownVars).toEqual(["bad"]);
  });
});

describe("post-processing", () => {
  it("preserves consecutive newlines (no collapsing)", () => {
    const payload = makePayload({ projectName: "proj" });
    const template = "Line1\n\n\n\nLine2";
    const result = interpolateTemplate(template, payload);
    expect(result).toBe("Line1\n\n\n\nLine2");
  });

  it("trims trailing whitespace", () => {
    const payload = makePayload({ projectName: "proj" });
    const template = "Content\n\n";
    const result = interpolateTemplate(template, payload);
    expect(result).toBe("Content");
  });
});

describe("reply channel template variables", () => {
  it("includes replyChannel, replyTarget, replyThread in computed variables", () => {
    const payload = makePayload({
      replyChannel: "#general",
      replyTarget: "@bot",
      replyThread: "thread-123",
    });
    const vars = computeTemplateVariables(payload);
    expect(vars.replyChannel).toBe("#general");
    expect(vars.replyTarget).toBe("@bot");
    expect(vars.replyThread).toBe("thread-123");
  });

  it("returns empty string for reply channel fields when not set", () => {
    const payload = makePayload();
    const vars = computeTemplateVariables(payload);
    expect(vars.replyChannel).toBe("");
    expect(vars.replyTarget).toBe("");
    expect(vars.replyThread).toBe("");
  });

  it("validates replyChannel, replyTarget, replyThread as known variables", () => {
    const result = validateTemplate("{{replyChannel}} {{replyTarget}} {{replyThread}}");
    expect(result.valid).toBe(true);
    expect(result.unknownVars).toEqual([]);
  });

  it("supports {{#if replyChannel}} conditional", () => {
    const withChannel = makePayload({ replyChannel: "#general" });
    const without = makePayload();

    const template = "{{#if replyChannel}}Channel: {{replyChannel}}{{/if}}";
    expect(interpolateTemplate(template, withChannel)).toBe("Channel: #general");
    expect(interpolateTemplate(template, without)).toBe("");
  });
});

describe("unknown inherited template variable names", () => {
  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'isPrototypeOf'])(
    'replaces unknown inherited %s with empty text and hides its conditional', name => {
      const payload = makePayload({ projectName: 'known-project' });
      expect.soft(interpolateTemplate(`before{{${name}}}after`, payload)).toBe('beforeafter');
      expect(interpolateTemplate(`{{#if ${name}}}unexpected{{/if}}{{projectName}}`, payload)).toBe('known-project');
    },
  );
});

describe("renderBodyTemplate", () => {
  const projectName = 'a "b"\nc\\d';
  const payload = makePayload({ projectName, agentsSpawned: 3 });

  it("fills string values and keeps keys, numbers, booleans and array layout", () => {
    const template = {
      text: "{{projectName}}: {{agentsSpawned}}",
      chat_id: 42,
      on: true,
      list: [{ t: "{{projectName}}" }],
    };
    const before = JSON.stringify(template);
    const result = renderBodyTemplate(template, payload);
    expect(result).toEqual({
      text: `${projectName}: 3`,
      chat_id: 42,
      on: true,
      list: [{ t: projectName }],
    });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(JSON.stringify(template)).toBe(before);
  });

  it("replaces an unknown variable with empty text", () => {
    expect(renderBodyTemplate({ a: "{{nieznana}}" }, payload)).toEqual({ a: "" });
  });

  it("hides a conditional whose variable is missing", () => {
    expect(renderBodyTemplate({ a: "{{#if reason}}R: {{reason}}{{/if}}" }, payload)).toEqual({ a: "" });
  });

  it("does not fill a variable value a second time", () => {
    const result = renderBodyTemplate(
      { a: "{{projectName}}" },
      makePayload({ projectName: "{{sessionId}}", sessionId: "s1" }),
    );
    expect(result).toEqual({ a: "{{sessionId}}" });
  });

  it("leaves keys unchanged even when they look like variables", () => {
    expect(renderBodyTemplate({ "{{event}}": "x" }, payload)).toEqual({ "{{event}}": "x" });
  });

  it("passes each variable value through mapValue", () => {
    const result = renderBodyTemplate(
      { a: "stały {{projectName}}" },
      makePayload({ projectName: "p" }),
      (text) => text.toUpperCase(),
    );
    expect(result).toEqual({ a: "stały P" });
  });
});
