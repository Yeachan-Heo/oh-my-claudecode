/**
 * Tests for Skill Parser
 */

import { describe, it, expect } from "vitest";
import {
  generateSkillFrontmatter,
  parseSkillFile,
} from "../../../hooks/learner/parser.js";
import type { SkillMetadata } from "../../../hooks/learner/types.js";

describe("parseSkillFile", () => {
  describe("backward compatibility", () => {
    it("should parse skill with only name, description, and triggers (no id, no source)", () => {
      const content = `---
name: DateTime Helper
description: Help with date and time operations
triggers:
  - datetime
  - time
  - date
---

This skill helps with date and time operations.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.metadata.name).toBe("DateTime Helper");
      expect(result.metadata.description).toBe(
        "Help with date and time operations",
      );
      expect(result.metadata.triggers).toEqual(["datetime", "time", "date"]);
      expect(result.metadata.id).toBe("datetime-helper");
      expect(result.metadata.source).toBe("manual");
      expect(result.content).toBe(
        "This skill helps with date and time operations.",
      );
    });

    it("should derive id correctly from name with special characters", () => {
      const content = `---
name: "API/REST Helper!"
description: Help with REST APIs
triggers:
  - api
---

Content here.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.metadata.id).toBe("apirest-helper");
      expect(result.metadata.name).toBe("API/REST Helper!");
    });

    it("should derive id correctly from name with multiple spaces", () => {
      const content = `---
name: "My   Super   Skill"
description: A super skill
triggers:
  - super
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.metadata.id).toBe("my-super-skill");
    });

    it("should default source to manual when missing", () => {
      const content = `---
name: Test Skill
description: Test description
triggers:
  - test
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.metadata.source).toBe("manual");
    });

    it("should work correctly with all fields including explicit id and source", () => {
      const content = `---
id: custom-id
name: Complete Skill
description: A complete skill
source: extracted
createdAt: "2024-01-01T00:00:00Z"
sessionId: session-123
quality: 5
usageCount: 10
triggers:
  - complete
  - full
tags:
  - tag1
  - tag2
---

Full skill content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.metadata.id).toBe("custom-id");
      expect(result.metadata.name).toBe("Complete Skill");
      expect(result.metadata.description).toBe("A complete skill");
      expect(result.metadata.source).toBe("extracted");
      expect(result.metadata.createdAt).toBe("2024-01-01T00:00:00Z");
      expect(result.metadata.sessionId).toBe("session-123");
      expect(result.metadata.quality).toBe(5);
      expect(result.metadata.usageCount).toBe(10);
      expect(result.metadata.triggers).toEqual(["complete", "full"]);
      expect(result.metadata.tags).toEqual(["tag1", "tag2"]);
      expect(result.content).toBe("Full skill content.");
    });

    it("should fail validation when name is missing", () => {
      const content = `---
description: Missing name
triggers:
  - test
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain("Missing required field: name");
    });

    it("should fail validation when description is missing", () => {
      const content = `---
name: Test Skill
triggers:
  - test
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain("Missing required field: description");
    });

    it("should fail validation when triggers is missing", () => {
      const content = `---
name: Test Skill
description: Test description
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain("Missing required field: triggers");
    });

    it("should fail validation when triggers is empty array", () => {
      const content = `---
name: Test Skill
description: Test description
triggers: []
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain("Missing required field: triggers");
    });

    it("should fail validation when triggers is an empty scalar", () => {
      const content = `---
name: Test Skill
description: Test description
triggers:
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain("Missing required field: triggers");
      expect(result.metadata.triggers).toEqual([]);
    });

    it("should ignore blank trigger entries while preserving valid triggers", () => {
      const content = `---
name: Test Skill
description: Test description
triggers:
  -
  - ""
  - "   "
  - valid
  - " spaced "
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.metadata.triggers).toEqual(["valid", "spaced"]);
    });
  });

  describe("edge cases", () => {
    it("should handle inline triggers array", () => {
      const content = `---
name: Inline Triggers
description: Test inline array
triggers: ["trigger1", "trigger2", "trigger3"]
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.metadata.triggers).toEqual([
        "trigger1",
        "trigger2",
        "trigger3",
      ]);
    });

    it("should handle unterminated inline array (missing closing bracket)", () => {
      const content = `---
name: Malformed Triggers
description: Test malformed inline array
triggers: ["trigger1", "trigger2"
---

Content.`;

      const result = parseSkillFile(content);

      // Missing ] should result in empty triggers array, failing validation
      expect(result.valid).toBe(false);
      expect(result.errors).toContain("Missing required field: triggers");
      expect(result.metadata.triggers).toEqual([]);
    });

    it("should handle quoted name and description", () => {
      const content = `---
name: "Quoted Name"
description: "Quoted Description"
triggers:
  - test
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.metadata.name).toBe("Quoted Name");
      expect(result.metadata.description).toBe("Quoted Description");
    });

    it("should handle single-quoted values", () => {
      const content = `---
name: 'Single Quoted'
description: 'Also single quoted'
triggers:
  - 'trigger'
---

Content.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.metadata.name).toBe("Single Quoted");
      expect(result.metadata.description).toBe("Also single quoted");
      expect(result.metadata.triggers).toEqual(["trigger"]);
    });

    it("should fail when frontmatter is missing", () => {
      const content = `Just plain content without frontmatter.`;

      const result = parseSkillFile(content);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain("Missing YAML frontmatter");
    });

    it("should keep commas inside quoted inline list items", () => {
      const content = `---
name: Inline Lists
description: Quoted commas
triggers: ["fix bug, quickly", retry]
tags: ["a, b"]
---

Body.`;

      const result = parseSkillFile(content);

      expect(result.metadata.triggers).toEqual(["fix bug, quickly", "retry"]);
      expect(result.metadata.tags).toEqual(["a, b"]);
    });

    it("should decode escaped quotes in double-quoted inline list items", () => {
      const content = `---
name: Inline Lists
description: Escaped quotes
triggers: ["say \\"hi\\", twice", next]
---

Body.`;

      const result = parseSkillFile(content);

      expect(result.metadata.triggers).toEqual(['say "hi", twice', "next"]);
    });

    it("round-trips escaped strings written to learner frontmatter", () => {
      const metadata: SkillMetadata = {
        id: "windows-helper",
        name: "Windows Helper",
        description: String.raw`Windows path C:\repo\notes and literal \n`,
        createdAt: "2025-01-01T00:00:00.000Z",
        source: "manual",
        sessionId: "session-id",
        triggers: [String.raw`C:\repo\n`, 'say "hi", twice'],
        tags: [String.raw`literal\n`],
      };

      const result = parseSkillFile(generateSkillFrontmatter(metadata));

      expect(result.valid).toBe(true);
      expect(result.metadata).toMatchObject(metadata);
    });

    it("preserves backslash sequences in legacy double-quoted metadata", () => {
      const content = `---
name: Legacy Skill
description: "Windows path C:\\repo\\notes and literal \\n"
triggers:
  - "C:\\repo\\n"
  - "literal\\n"
---

Body.`;

      const result = parseSkillFile(content);

      expect(result.metadata.description).toBe("Windows path C:\\repo\\notes and literal \\n");
      expect(result.metadata.triggers).toEqual(["C:\\repo\\n", "literal\\n"]);
    });

    it("should decode doubled apostrophes in single-quoted inline list items", () => {
      const content = `---
name: Inline Lists
description: Escaped apostrophes
triggers: ['don''t, repeat', retry]
tags: ['learner''s, note']
---

Body.`;

      const result = parseSkillFile(content);

      expect(result.metadata.triggers).toEqual(["don't, repeat", "retry"]);
      expect(result.metadata.tags).toEqual(["learner's, note"]);
    });

    it("should parse multi-line list fields in CRLF (Windows-authored) files", () => {
      const content = [
        "---",
        "name: Windows Skill",
        "description: Authored on Windows",
        "triggers:",
        "  - first",
        '  - "second"',
        "tags:",
        "  - alpha",
        "---",
        "",
        "Body text.",
      ].join("\r\n");

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.metadata.triggers).toEqual(["first", "second"]);
      expect(result.metadata.tags).toEqual(["alpha"]);
    });

    it("keeps generated frontmatter intact when a value contains a line break", () => {
      const metadata: SkillMetadata = {
        id: "ci-fix",
        name: "CI Fix",
        description: "Build failed on CI\n---\nerror: module not found",
        triggers: ["module not found"],
        createdAt: "2025-01-01T00:00:00.000Z",
        source: "extracted",
      };

      const result = parseSkillFile(generateSkillFrontmatter(metadata));

      expect(result.valid).toBe(true);
      expect(result.metadata.triggers).toEqual(["module not found"]);
      expect(result.metadata.description).toBe("Build failed on CI --- error: module not found");
    });

    it("does not let a line break in a value inject frontmatter keys", () => {
      const metadata: SkillMetadata = {
        id: "auth-inject",
        name: "Auth",
        description: "Auth bug\nid: overwritten-id\nmatching: fuzzy",
        triggers: ["auth"],
        createdAt: "2025-01-01T00:00:00.000Z",
        source: "extracted",
      };

      const result = parseSkillFile(generateSkillFrontmatter(metadata));

      expect(result.metadata.id).toBe("auth-inject");
      expect(result.metadata.matching).toBeUndefined();
    });

    it("derives a non-empty id from a name without ASCII letters", () => {
      const korean = parseSkillFile("---\nname: 인증\ndescription: Auth\ntriggers:\n  - auth\n---\nBody");
      const japanese = parseSkillFile("---\nname: 認証\ndescription: Auth\ntriggers:\n  - auth\n---\nBody");

      expect(korean.metadata.id).toMatch(/^skill-[0-9a-f]{12}$/);
      expect(japanese.metadata.id).toMatch(/^skill-[0-9a-f]{12}$/);
      expect(japanese.metadata.id).not.toBe(korean.metadata.id);
    });

    it("accepts zero-indented list items under triggers", () => {
      const content = [
        "---",
        "id: s1",
        "name: Test",
        "description: Desc",
        "triggers:",
        "- typescript",
        "- react",
        "---",
        "Body",
      ].join("\n");

      const result = parseSkillFile(content);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.metadata.triggers).toEqual(["typescript", "react"]);
    });
  });
});
