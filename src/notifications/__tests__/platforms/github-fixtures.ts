import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * A temporary directory with fake `gh` and `claude` commands (POSIX shell) and JSON fixtures for the GitHub REST
 * paths. `gh api <path>` answers with the fixture named after the path, so `repos/acme/app/issues/12/comments`
 * reads `repos_acme_app_issues_12_comments`. Writes are logged for the assertions.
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
  last_read_at: null;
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

/** A notification for an issue of acme/app. `reason` is the notification reason; `number` the issue number. */
export function githubThread(id: string, reason: string, number: number): GithubThreadFixture {
  return {
    id,
    reason,
    last_read_at: null,
    updated_at: "2026-12-19T00:00:00Z",
    subject: { title: "Fixture", url: `https://api.github.com/repos/acme/app/issues/${number}`, type: "Issue" },
    repository: { full_name: "acme/app" },
  };
}

export function githubComment(id: number, login: string, type: string, body: string): GithubCommentFixture {
  return { id, body, user: { login, type }, created_at: "2026-12-19T00:00:00Z" };
}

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
  const postFail = join(dir, "post.fail");

  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    [
      `#!${process.execPath}`,
      "const fs = require('fs');",
      "const path = require('path');",
      "const args = process.argv.slice(2);",
      "if (args[0] !== 'api') { process.stderr.write('unexpected gh call\\n'); process.exit(2); }",
      `fs.appendFileSync(${JSON.stringify(ghLog)}, args.join(' ') + '\\n');`,
      "const methodIndex = args.indexOf('--method');",
      "const method = methodIndex >= 0 ? args[methodIndex + 1] : undefined;",
      "if (method === 'PATCH') process.exit(0);",
      "if (method === 'POST') {",
      "  const body = fs.readFileSync(0, 'utf8');",
      `  fs.appendFileSync(${JSON.stringify(postsLog)}, body + '\\n');`,
      `  if (fs.existsSync(${JSON.stringify(postFail)})) { process.stderr.write('refused\\n'); process.exit(1); }`,
      "  process.stdout.write('{}');",
      "  process.exit(0);",
      "}",
      "let apiPath = '';",
      "for (let i = 1; i < args.length; i++) {",
      "  if (args[i] === '--method') { i++; continue; }",
      "  if (args[i].startsWith('-')) continue;",
      "  apiPath = args[i];",
      "  break;",
      "}",
      "const [pathname, query = ''] = apiPath.split('?');",
      "const name = pathname.replace(/\\//g, '_');",
      `const fixtureFile = path.join(${JSON.stringify(fixtures)}, name);`,
      "if (!fs.existsSync(fixtureFile)) { process.stderr.write('no fixture ' + name + '\\n'); process.exit(1); }",
      "const params = new URLSearchParams(query);",
      "const page = Number(params.get('page') ?? '1');",
      "const perPage = Number(params.get('per_page') ?? '0');",
      "let value = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));",
      "if (Array.isArray(value) && Number.isInteger(page) && page > 0 && Number.isInteger(perPage) && perPage > 0) {",
      "  value = value.slice((page - 1) * perPage, page * perPage);",
      "}",
      "process.stdout.write(JSON.stringify(value));",
      "",
    ].join("\n"),
  );
  chmodSync(gh, 0o755);

  const claude = join(bin, "claude");
  writeFileSync(
    claude,
    [
      "#!/bin/sh",
      `printf '%s\\0' "$@" >> '${claudeLog}'`,
      `printf '\\036' >> '${claudeLog}'`,
      `if [ -f '${claudeFail}' ]; then echo boom >&2; exit 1; fi`,
      `if [ -f '${answerFile}' ]; then cat '${answerFile}'; else echo "stub answer"; fi`,
      "",
    ].join("\n"),
  );
  chmodSync(claude, 0o755);

  return {
    dir,
    bin,
    setFixture(apiPath, value) {
      writeFileSync(join(fixtures, apiPath.replace(/\//g, "_")), JSON.stringify(value));
    },
    setAnswer(text) {
      if (text === undefined) rmSync(answerFile, { force: true });
      else writeFileSync(answerFile, text);
    },
    setClaudeFails(fails) {
      if (fails) writeFileSync(claudeFail, "");
      else rmSync(claudeFail, { force: true });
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
