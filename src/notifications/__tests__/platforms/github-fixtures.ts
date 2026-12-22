import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * A temporary directory with fake `gh` and `claude` commands and JSON fixtures for the GitHub REST paths.
 * `gh api <path>` answers with the fixture named after the path without its query, so
 * `repos/acme/app/issues/12/comments?since=...` reads `repos_acme_app_issues_12_comments`. A list fixture honors
 * `since` (against updated_at, submitted_at or created_at, whichever the item has) and `per_page`/`page`, as GitHub
 * does. A PATCH marks the thread read, and without `all=true` a read thread is left out, as on GitHub. A missing
 * fixture is a failed call. Writes are logged for the assertions.
 */
export interface GithubFixture {
  /** Root of the fixture; the state root for the channel lives under it */
  readonly dir: string;
  /** Directory holding the fake `gh` and `claude`: prepend it to PATH for commands that name them */
  readonly bin: string;
  setFixture(apiPath: string, value: unknown): void;
  /** Text the claude stub prints; `undefined` restores "stub answer" */
  setAnswer(text: string | undefined): void;
  setClaudeFails(fails: boolean): void;
  /** While on, the claude stub sleeps until its run is killed */
  setClaudeHangs(hangs: boolean): void;
  /** Path of the fixture file that setFixture writes for apiPath */
  fixturePath(apiPath: string): string;
  setPostFails(fails: boolean): void;
  /** One entry per claude run: its argument vector, oldest first */
  claudeCalls(): string[][];
  /** Body of every comment POST that reached the stub, oldest first */
  posts(): string[];
  /** Every `gh api` invocation, oldest first */
  ghCalls(): string[];
  dispose(): void;
}

export interface GithubThreadFixture {
  id: string;
  reason: string;
  last_read_at: string | null;
  updated_at: string;
  subject: { title: string; url: string; type: "Issue" | "PullRequest" };
  repository: { full_name: string };
}

export interface GithubCommentFixture {
  id: number;
  body: string;
  user: { login: string; type: string };
  created_at: string;
}

/** A notification for an issue or a pull request of acme/app. `reason` is the notification reason. */
export function githubThread(
  id: string,
  reason: string,
  number: number,
  collection: "issues" | "pulls" = "issues",
): GithubThreadFixture {
  return {
    id,
    reason,
    last_read_at: null,
    updated_at: "2026-12-19T00:00:00Z",
    subject: {
      title: "Fixture",
      url: `https://api.github.com/repos/acme/app/${collection}/${number}`,
      type: collection === "pulls" ? "PullRequest" : "Issue",
    },
    repository: { full_name: "acme/app" },
  };
}

export function githubComment(
  id: number,
  login: string,
  type: string,
  body: string,
  createdAt = "2026-12-19T00:00:00Z",
): GithubCommentFixture {
  return { id, body, user: { login, type }, created_at: createdAt };
}

/**
 * The fake gh. Written as plain JavaScript run by the node binary of the test; `cfg` is prepended to it.
 * Kept free of backticks and of template placeholders, so the text can sit in a template literal unchanged.
 */
const GH_STUB = `const fs = require("fs");
const args = process.argv.slice(2);
if (args[0] !== "api") {
  console.error("unexpected gh call");
  process.exit(2);
}
const path = args[1];
const methodAt = args.indexOf("--method");
const method = methodAt < 0 ? "GET" : args[methodAt + 1];
fs.appendFileSync(cfg.ghLog, args.join(" ") + "\\n");
if (method === "PATCH") {
fs.writeFileSync(cfg.fixtures + "/read_" + path.split("/").pop(), "");
process.exit(0);
}
if (method === "POST") {
  fs.appendFileSync(cfg.postsLog, fs.readFileSync(0, "utf8") + "\\n");
  if (fs.existsSync(cfg.postFail)) {
    console.error("refused");
    process.exit(1);
  }
  console.log("{}");
  process.exit(0);
}
const parts = path.split("?");
const name = parts[0].split("/").join("_");
const file = cfg.fixtures + "/" + name;
if (!fs.existsSync(file)) {
  console.error("no fixture " + name);
  process.exit(1);
}
let value = JSON.parse(fs.readFileSync(file, "utf8"));
if (Array.isArray(value)) {
  const params = new URLSearchParams(parts[1] || "");
  const since = params.get("since");
  if (since !== null) {
    const floor = Date.parse(since);
    value = value.filter((item) => Date.parse(item.updated_at || item.submitted_at || item.created_at) >= floor);
  }
  if (name === "notifications" && params.get("all") !== "true") {
    value = value.filter((item) => !fs.existsSync(cfg.fixtures + "/read_" + item.id));
  }
  const perPage = Number(params.get("per_page") || 30);
  const page = Number(params.get("page") || 1);
  value = value.slice((page - 1) * perPage, page * perPage);
}
console.log(JSON.stringify(value));
`;

export function createGithubFixture(): GithubFixture {
  const dir = mkdtempSync(join(tmpdir(), "omc-github-"));
  const bin = join(dir, "bin");
  const fixtures = join(dir, "fixtures");
  mkdirSync(bin);
  mkdirSync(fixtures);
  const ghLog = join(dir, "gh.log");
  const claudeLog = join(dir, "claude.log");
  const postsLog = join(dir, "posts.jsonl");
  const answerFile = join(dir, "answer.txt");
  const claudeFail = join(dir, "claude.fail");
  const claudeHang = join(dir, "claude.hang");
  const postFail = join(dir, "post.fail");

  const gh = join(bin, "gh");
  const config = JSON.stringify({ ghLog, postsLog, postFail, fixtures });
  writeFileSync(gh, "#!" + process.execPath + "\nconst cfg = " + config + ";\n" + GH_STUB);
  chmodSync(gh, 0o755);

  const claude = join(bin, "claude");
  writeFileSync(
    claude,
    [
      "#!/bin/sh",
      `printf '%s\\0' "$@" >> '${claudeLog}'`,
      `printf '\\036' >> '${claudeLog}'`,
      `if [ -f '${claudeFail}' ]; then echo boom >&2; exit 1; fi`,
      `if [ -f '${claudeHang}' ]; then exec sleep 30; fi`,
      `if [ -f '${answerFile}' ]; then cat '${answerFile}'; else echo "stub answer"; fi`,
      "",
    ].join("\n"),
  );
  chmodSync(claude, 0o755);

  const fixturePath = (apiPath: string): string => join(fixtures, apiPath.replace(/\//g, "_"));

  return {
    dir,
    bin,
    setFixture(apiPath, value) {
      writeFileSync(fixturePath(apiPath), JSON.stringify(value));
    },
    fixturePath,
    setAnswer(text) {
      if (text === undefined) rmSync(answerFile, { force: true });
      else writeFileSync(answerFile, text);
    },
    setClaudeFails(fails) {
      if (fails) writeFileSync(claudeFail, "");
      else rmSync(claudeFail, { force: true });
    },
    setClaudeHangs(hangs) {
      if (hangs) writeFileSync(claudeHang, "");
      else rmSync(claudeHang, { force: true });
    },
    setPostFails(fails) {
      if (fails) writeFileSync(postFail, "");
      else rmSync(postFail, { force: true });
    },
    claudeCalls() {
      if (!existsSync(claudeLog)) return [];
      return readFileSync(claudeLog, "utf-8")
        .split("\x1e")
        .filter((record) => record !== "")
        .map((record) => record.split("\0").slice(0, -1));
    },
    posts() {
      if (!existsSync(postsLog)) return [];
      return readFileSync(postsLog, "utf-8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => (JSON.parse(line) as { body: string }).body);
    },
    ghCalls() {
      if (!existsSync(ghLog)) return [];
      return readFileSync(ghLog, "utf-8").split("\n").filter((line) => line !== "");
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
