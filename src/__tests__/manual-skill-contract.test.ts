import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Skills that run only when the user asks (disable-model-invocation). One entry per line, sorted by name.
 * maxBytes bounds SKILL.md itself.
 */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: "follow-through", maxBytes: 4096 },
];

const SKILLS_DIR = fileURLToPath(new URL("../../skills/", import.meta.url));

function skillPath(name: string): string {
  return join(SKILLS_DIR, name, "SKILL.md");
}

describe("manual skill contract", () => {
  it.each(MANUAL_SKILLS)("$name is manual, small, and links only existing files", ({ name, maxBytes }) => {
    const path = skillPath(name);
    const text = readFileSync(path, "utf8");

    expect(text).toMatch(/^disable-model-invocation: true$/m);
    expect(statSync(path).size).toBeLessThan(maxBytes);

    const links = text.match(/(?:references|scripts)\/[^\s)`"'>]+/g) ?? [];
    for (const link of links) {
      expect(existsSync(join(SKILLS_DIR, name, link)), `missing ${link} in ${name}`).toBe(true);
    }
  });
});
