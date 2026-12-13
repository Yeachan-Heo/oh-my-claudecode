#!/usr/bin/env node
/**
 * Validate project playbook extensions under .omc/playbooks/.
 *
 * Mechanism credit: the extends/anchor-check pattern derives from pstack's
 * check-playbooks validator (https://github.com/cursor/plugins/tree/main/pstack,
 * ported at https://github.com/michael-denyer/pstack-claude), reimplemented
 * for OMC's skills tree.
 *
 * A project playbook is a Markdown file at .omc/playbooks/<name>.md whose
 * frontmatter declares:
 *   extends: <bundled-skill-name>[, <bundled-skill-name>...]
 *   when: <one sentence naming the requests it serves>
 * Its body may carry change items of the form **After** "<quoted text>",
 * **Before**, **Replace**, or **In**, where the quoted text must appear in
 * the extended skill's SKILL.md. A pstack upgrade that rewrites a step
 * breaks the anchor, and this script names it instead of letting the change
 * float loose.
 *
 * Usage: node scripts/check-omc-playbooks.mjs [project-root] [--skills-root <path>]
 * Skills root resolution: --skills-root > $OMC_PLUGIN_ROOT/skills > $CLAUDE_PLUGIN_ROOT/skills >
 * ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills. Exit 0 valid (or no playbooks),
 * exit 1 with one line per problem.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { resolveOmcStateRoot } from "./lib/state-root.mjs";
import { stripLeadingUtf8Bom } from "./lib/utf8-bom.mjs";

const args = process.argv.slice(2);
const allowArchiveOnly = args.includes("--allow-archive-only");
const skillsRootFlag = readFlagValue("--skills-root");
const projectRoot = resolve(
  args.find(
    (a) => !a.startsWith("--") && a !== readFlagValue("--skills-root"),
  ) ?? ".",
);

function readFlagValue(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function resolveSkillsRoot() {
  if (skillsRootFlag) return resolve(skillsRootFlag);
  // Local `--plugin-dir` mode (documented in CONTRIBUTING) sets OMC_PLUGIN_ROOT
  // instead of CLAUDE_PLUGIN_ROOT and copies nothing into the config dir —
  // bundled skills live only under that root, so it must be honored.
  if (process.env.OMC_PLUGIN_ROOT)
    return join(process.env.OMC_PLUGIN_ROOT, "skills");
  if (process.env.CLAUDE_PLUGIN_ROOT)
    return join(process.env.CLAUDE_PLUGIN_ROOT, "skills");
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  return join(configDir, "skills");
}

const ANCHOR_RE = /\*\*(After|Before|Replace|In)\*\*\s+"((?:\\.|[^"\\])*)"/g;

function unescapeAnchor(value) {
  return value.replace(/\\(["\\])/g, "$1");
}

/**
 * Resolve a bundled skill's full body. Marketplace/plugin installs compact
 * `skills/<name>/SKILL.md` into registry shims and archive the full text
 * under `skill-bodies/<name>/SKILL.md`; anchors must validate against the
 * full body, so prefer the archive when it exists and fall back to the
 * skills tree for source and standalone layouts.
 */
function resolveSkillBodyPath(skillsRoot, base) {
  // Installer layout: `omc setup` archives full bodies in `skill-bodies/`
  // as a SIBLING of `skills/` inside the plugin root; self-contained roots
  // may also nest it under `skills/`. Probe both, prefer an archive over
  // the compact shim.
  for (const archived of [
    join(skillsRoot, "skill-bodies", base, "SKILL.md"),
    join(dirname(resolve(skillsRoot)), "skill-bodies", base, "SKILL.md"),
  ]) {
    if (existsSync(archived)) return archived;
  }
  return join(skillsRoot, base, "SKILL.md");
}

// Only normalized playbooks allow trailing blanks on delimiters. Skill names
// must come from fences recognized by src/utils/frontmatter.ts.
const PLAYBOOK_FENCE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;
const SKILL_FENCE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const INVALID_BASE_INDENT = Symbol("invalid base indentation");

function parseFrontmatter(source, fence) {
  const match = source.match(fence);
  if (!match) return {};
  const fields = {};
  let collectingBases = false;
  let itemIndent;
  let quote;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!quote && /^[ \t]*#/.test(line)) continue;
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv) {
      // A separated comment leaves the mapping value empty.
      collectingBases = fence === PLAYBOOK_FENCE && /^extends:(?:[ \t]+(?:#.*)?)?$/.test(line);
      itemIndent = undefined;
      quote = undefined;
      fields[kv[1]] = collectingBases ? [] : kv[2];
    } else if (collectingBases) {
      const item = !quote && line.match(/^( *)-(?:[ \t]+(.*))?$/);
      const startsItem = item && (itemIndent === undefined || item[1] === itemIndent);
      // A bare marker's value must start deeper than the marker itself.
      if (!startsItem && fields.extends.at(-1) === "" && !line.startsWith(itemIndent + " ")) {
        fields[INVALID_BASE_INDENT] = true;
        collectingBases = false;
        continue;
      }
      let text = (startsItem ? item[2] ?? "" : line).replace(/^[ \t]+|[ \t]+$/g, "");
      // A separated hash starts a comment only outside a quoted scalar.
      // Carry the quote across folded lines, including literal hash lines.
      const opensQuote = (startsItem || fields.extends.at(-1) === "") && /^["']/.test(text);
      if (opensQuote) quote = text[0];
      for (let i = opensQuote ? 1 : 0; i < text.length; i++) {
        if (quote) {
          if (quote === '"' && text[i] === "\\") i++;
          else if (quote === "'" && text.startsWith("''", i)) i++;
          else if (text[i] === quote) quote = undefined;
        } else if (text[i] === "#" && (!i || /[ \t]/.test(text[i - 1]))) {
          text = text.slice(0, i).trimEnd();
          break;
        }
      }
      if (startsItem) {
        itemIndent = item[1];
        fields.extends.push(text);
      } else if (fields.extends.length) {
        // Fold continuations before validating the name, without losing later items.
        fields.extends[fields.extends.length - 1] += ` ${text}`;
      } else {
        collectingBases = false;
      }
    }
  }
  return fields;
}

// A frontmatter value as YAML reads a one-line scalar: trimmed, one pair of
// matching quotes removed.
const yamlScalar = (value) =>
  typeof value === "string"
    ? value.trim().replace(/^(["'])(.*)\1$/, "$2").trim()
    : value;

function buildSkillIndex(skillsRoot) {
  const index = new Map();
  if (!existsSync(skillsRoot)) return index;
  for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const bodyPath = resolveSkillBodyPath(skillsRoot, entry.name);
    if (!existsSync(bodyPath)) continue;
    index.set(entry.name, bodyPath);
    // A checked-out or copied SKILL.md may carry a UTF-8 BOM; strip it before
    // parsing so the registered name still joins the index. Decode matching
    // YAML quotes the way the runtime frontmatter parser does, or a quoted
    // `name: "omc-plan"` indexes under the quoted scalar and rejects extends
    // targets the runtime would accept. Preserve trimming for registered skill
    // names so a name with trailing blanks like name: "omc-plan"   still
    // indexes under the trimmed key.
    const raw = parseFrontmatter(
      stripLeadingUtf8Bom(readFileSync(bodyPath, "utf8")),
      SKILL_FENCE,
    ).name;
    const registeredName = yamlScalar(raw);
    if (registeredName) index.set(registeredName, bodyPath);
  }
  return index;
}

async function main() {
  // Reject a nonexistent project root before state resolution: otherwise a
  // typo resolves through an ancestor's canonical state root and validates
  // unrelated playbooks instead of failing.
  // Reject both a missing path and a plain file: either would let
  // state-root resolution walk to an ancestor (a file's containing Git
  // root, or a missing path's canonical root) and silently validate an
  // unrelated project.
  if (!statSync(projectRoot, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(
      `check-omc-playbooks: project root does not exist or is not a directory: ${projectRoot}`,
    );
    return 1;
  }
  // Producers resolve the directory through the checker so a playbook lands
  // where validation looks, even when OMC_STATE_DIR or a workspace marker
  // redirects state away from the checkout's literal .omc/.
  if (args.includes("--print-playbooks-dir")) {
    console.log(join(await resolveOmcStateRoot(projectRoot), "playbooks"));
    return 0;
  }
  const playbooksDir = join(
    await resolveOmcStateRoot(projectRoot),
    "playbooks",
  );
  // A user-level playbook (pstack #454's idea) extends a bundled skill in
  // every repository without a copy per project. It lives beside the
  // user-level skills tree this checker already reads, under the same
  // ${CLAUDE_CONFIG_DIR:-$HOME/.claude} resolver.
  // Normalize CLAUDE_CONFIG_DIR: expand ~ and resolve to absolute path.
  let configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  if (configDir.startsWith("~")) {
    configDir = join(homedir(), configDir.slice(1));
  }
  configDir = resolve(configDir);
  const userPlaybooksDir = join(configDir, "omc", "playbooks");
  const hasProjectPlaybooks = existsSync(playbooksDir);
  const hasUserPlaybooks = existsSync(userPlaybooksDir);
  if (!hasProjectPlaybooks && !hasUserPlaybooks) {
    console.log(
      `check-omc-playbooks: no playbooks to check — neither ${playbooksDir} nor ${userPlaybooksDir} exists`,
    );
    return 0;
  }
  const skillsRoot = resolveSkillsRoot();
  const problems = [];
  // Each source is one playbook directory: the project's, then the user's.
  // User-dir problems carry a `user/` prefix so a shared playbook's issues
  // are attributable when the same name exists in both scopes.
  const sources = [];
  for (const [dir, label, present] of [
    [playbooksDir, "", hasProjectPlaybooks],
    [userPlaybooksDir, "user/", hasUserPlaybooks],
  ]) {
    if (!present) continue;
    try {
      const dirents = readdirSync(dir, { withFileTypes: true });
      // A symlinked playbook would otherwise vanish from this filter and the
      // checker could exit 0 with "nothing to check" while an invalid target
      // sits behind the link — reject it instead of skipping silently.
      sources.push({
        dir,
        label,
        symlinked: dirents
          .filter((e) => e.isSymbolicLink() && e.name.endsWith(".md"))
          .map((e) => e.name),
        files: dirents
          .filter((e) => e.isFile() && e.name.endsWith(".md"))
          .map((e) => e.name)
          .sort(),
      });
    } catch (error) {
      if (error && error.code === "ENOTDIR") {
        console.error(`check-omc-playbooks: ${dir} is not a directory`);
        return 1;
      }
      throw error;
    }
  }
  const skillIndex = buildSkillIndex(skillsRoot);
  for (const source of sources) {
    for (const name of source.symlinked) {
      problems.push(
        `${source.label}${name}: is a symlink; playbooks must be regular files`,
      );
    }
  }

  const totalCount = sources.reduce(
    (n, s) => n + s.files.length + s.symlinked.length,
    0,
  );
  if (totalCount === 0) {
    console.log("check-omc-playbooks: no playbooks — nothing to check");
    return 0;
  }

  for (const source of sources) {
    for (const file of source.files) {
      // Project playbooks can carry a UTF-8 BOM and CRLF line endings just
      // like bundled skills; normalize both before parsing or the
      // frontmatter delimiters are invisible.
      const fileLabel = `${source.label}${file}`;
      const playbookSource = readFileSync(join(source.dir, file), "utf8")
        .replace(/^\uFEFF/, "")
        .replaceAll("\r\n", "\n");
      const fields = parseFrontmatter(playbookSource, PLAYBOOK_FENCE);
      const extendsValue = fields.extends;
      // One error per problem: record both missing required fields before
      // deciding whether anchor validation can run at all.
      const missingExtends = !extendsValue || extendsValue.length === 0;
      if (missingExtends) {
        problems.push(
          `${fileLabel}: frontmatter is missing an "extends:" field`,
        );
      }
      const whenValue = yamlScalar(fields.when);
      if (!whenValue) {
        problems.push(`${fileLabel}: frontmatter is missing a "when:" field`);
      }
      if (missingExtends) continue;
      if (fields[INVALID_BASE_INDENT]) {
        problems.push(`${fileLabel}: "extends:" must indent the skill name beyond the bare "-" marker`);
        continue;
      }
      // A YAML one-line flow list `extends: [tdd, verify]` reads as one
      // scalar: strip the brackets before splitting, then read each item as
      // a scalar. A quoted value like `extends: "tdd, verify"` must be
      // unquoted first to preserve the comma-separated items; decode as the
      // runtime frontmatter parser does. Trim before bracket matching so
      // lists with trailing whitespace are recognized correctly.
      // For ["tdd", "verify"], bracket stripping yields "tdd", "verify";
      // split first, then unquote each item individually so "tdd" becomes tdd,
      // not leaving tdd" and "verify by incorrectly unquoting the bracket-stripped
      // list as a whole.
      // Check for explicitly quoted values: if quoted, unquote and split by comma
      // only (do not reinterpret brackets within the quoted content, and do not
      // apply yamlScalar again since the value is already decoded).
      let baseNames;
      if (Array.isArray(extendsValue)) {
        baseNames = extendsValue.map(yamlScalar).filter(Boolean);
      } else {
        const trimmedValue = extendsValue.trim();
        const isQuoted =
          trimmedValue.length > 1 &&
          ((trimmedValue.startsWith('"') && trimmedValue.endsWith('"')) ||
            (trimmedValue.startsWith("'") && trimmedValue.endsWith("'")));
        if (isQuoted) {
          // Explicitly quoted value: unquote, split by comma, and trim each item
          // (do not apply yamlScalar again, since it would double-unquote)
          const unquoted = trimmedValue.slice(1, -1);
          baseNames = unquoted
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        } else if (trimmedValue.startsWith("[") && trimmedValue.endsWith("]")) {
          // Bracket-enclosed list (not quoted): strip brackets, split by comma, then unquote each
          baseNames = trimmedValue
            .slice(1, -1)
            .split(",")
            .map(yamlScalar)
            .filter(Boolean);
        } else {
          // Plain CSV is one YAML scalar. Quotes inside it are literal.
          baseNames = extendsValue
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        }
      }
      if (baseNames.length === 0) {
        problems.push(
          `${fileLabel}: "extends:" lists no skills (empty or separators only)`,
        );
        continue;
      }
      // Collect every base body first: an anchor belongs to whichever extended
      // skill contains it, so each anchor is checked against the union — an
      // anchor quoting one base must not be demanded of the others.
      const baseBodies = new Map();
      let allBasesFound = true;
      for (const base of baseNames) {
        // A canonical bundled-skill name only — no separators, no dots, so the
        // resolved path cannot leave the skills root.
        if (!/^[a-z0-9][a-z0-9-]*$/.test(base)) {
          problems.push(
            `${fileLabel}: invalid extended skill name "${base}" (must be a bundled skill name, not a path)`,
          );
          allBasesFound = false;
          continue;
        }
        const skillPath = skillIndex.get(base);
        if (!skillPath || !existsSync(skillPath)) {
          problems.push(
            `${fileLabel}: extends "${base}" but no bundled skill named "${base}" exists (skills root: ${skillsRoot})`,
          );
          allBasesFound = false;
          continue;
        }
        const resolvedBody = readFileSync(skillPath, "utf8");
        if (
          resolvedBody.includes("<!-- OMC:COMPACT-PLUGIN-SKILL -->") &&
          !allowArchiveOnly
        ) {
          problems.push(
            `${fileLabel}: extends "${base}" resolves to an archive-only compact shim (no editable source at this install); extend the source skill tree or pass --allow-archive-only if this install is intentionally archive-only`,
          );
          allBasesFound = false;
          continue;
        }
        baseBodies.set(base, resolvedBody);
      }
      if (allBasesFound) {
        ANCHOR_RE.lastIndex = 0;
        // The source is already BOM-stripped and CRLF-normalized; remove the
        // frontmatter fence (with the delimiter-blank tolerance from #455)
        // before scanning the anchors.
        const body = playbookSource.replace(PLAYBOOK_FENCE, "");
        let anchor;
        while ((anchor = ANCHOR_RE.exec(body)) !== null) {
          const quoted = unescapeAnchor(anchor[2]);
          if (!quoted.trim()) {
            problems.push(
              `${fileLabel}: ${anchor[1]} anchor must not be empty`,
            );
            continue;
          }
          const presentIn = [...baseBodies.entries()]
            .filter(([, body]) => body.includes(quoted))
            .map(([name]) => name);
          if (presentIn.length === 0) {
            problems.push(
              `${fileLabel}: ${anchor[1]} anchor "${quoted}" does not appear in any extended skill (${baseNames.join(", ")}) — the bundled step text changed; re-anchor the change`,
            );
          }
        }
        for (const [lineNo, line] of body.split("\n").entries()) {
          const m = line.match(
            /\*\*(After|Before|Replace|In)\*\*\s+"(?:\\.|[^"\\])*$/,
          );
          if (m) {
            problems.push(
              `${fileLabel}:${lineNo + 1}: malformed ${m[1]} anchor marker — opening quote without a closing quote on the same line`,
            );
          }
        }
      }
    }
  }

  if (problems.length > 0) {
    for (const problem of problems)
      console.error(`check-omc-playbooks: ${problem}`);
    return 1;
  }
  const projectCount = sources
    .filter((s) => !s.label)
    .reduce((n, s) => n + s.files.length, 0);
  const userCount = sources
    .filter((s) => s.label)
    .reduce((n, s) => n + s.files.length, 0);
  const summary =
    userCount > 0
      ? `${projectCount} project + ${userCount} user playbook(s) valid against ${skillsRoot}`
      : `${projectCount} project playbook(s) valid against ${skillsRoot}`;
  console.log(`check-omc-playbooks: ${summary}`);
  return 0;
}

process.exit(await main());
