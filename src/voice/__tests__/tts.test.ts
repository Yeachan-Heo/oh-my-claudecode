import { describe, expect, it } from "vitest";
import { engineEnv, splitArgv } from "../tts.js";

describe("splitArgv and engineEnv", () => {
  it("groups quoted tokens and refuses an unclosed quote", () => {
    expect(splitArgv(`say -v "Zosia Premium" -f '{text_path}'`)).toEqual(["say", "-v", "Zosia Premium", "-f", "{text_path}"]);
    expect(() => splitArgv('say "unclosed')).toThrow("unclosed quote");
  });

  it("drops OMC_* variables and credential-looking names, and keeps ordinary ones", () => {
    expect(
      engineEnv({
        PATH: "/bin",
        HOME: "/home/u",
        LANG: "en_US.UTF-8",
        FOO_API_KEY: "x",
        DB_SECRET: "y",
        DB_PASSWORD: "z",
        GITHUB_TOKEN: "t",
        AWS_SECRET_ACCESS_KEY: "access",
        AWS_ACCESS_KEY_ID: "id",
        MY_PRIVATE_KEY: "pem",
        OMC_TELEGRAM_BOT_TOKEN: "o",
      }),
    ).toEqual({ PATH: "/bin", HOME: "/home/u", LANG: "en_US.UTF-8" });
  });

  it("keeps ordinary names that only contain a credential word", () => {
    expect(engineEnv({ MONKEY: "m", KEYBOARD_LAYOUT: "us", TOKENIZER_MODEL: "t" })).toEqual({
      MONKEY: "m",
      KEYBOARD_LAYOUT: "us",
      TOKENIZER_MODEL: "t",
    });
  });
});
