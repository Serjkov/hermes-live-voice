import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { previewOriginalInstruction } from "../src/cli/dashboard-sunny.js";
import { readManagedConfig, writeManagedConfig } from "../src/cli/managed-config.js";

describe("Sunny Dashboard settings", () => {
  it("updates only Sunny fields and retains saved settings when restart is unavailable", async () => {
    const home = await mkdtemp(join(tmpdir(), "hermes-live-sunny-settings-"));
    try {
      const path = await writeManagedConfig({
        HERMES_LIVE_PROVIDER: "gemini",
        GEMINI_API_KEY: "test-provider-key",
        SUNNY_PROMPT_FILE: join(home, "private-prompt.txt"),
      }, { path: join(home, "config.env") });
      const callCli = (operation: string, input?: unknown) => execFileSync(
        process.execPath,
        ["--import", "tsx", "src/cli.ts", "dashboard-sunny", operation],
        {
          env: { PATH: process.env.PATH, HOME: home, HERMES_LIVE_CONFIG_FILE: path },
          input: input === undefined ? undefined : JSON.stringify(input),
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      expect(JSON.parse(callCli("read"))).toMatchObject({
        can_edit: true, can_restart: false, uses_prompt_file: true, prompt_text: null,
      });
      await writeFile(join(home, "private-prompt.txt"), "Привет, я Sunny.\n");
      expect(JSON.parse(callCli("read"))).toMatchObject({
        uses_prompt_file: true, prompt_text: "Привет, я Sunny.\n", restart_block: "unavailable",
      });
      expect(callCli("read")).not.toContain("test-provider-key");
      const settings = { prompt_mode: "custom", gemini_voice: "Charon", prompt_text: null, restart: true };
      expect(JSON.parse(callCli("save", settings))).toEqual({ restart_result: "unavailable" });
      expect((await readManagedConfig({ path })).values.SUNNY_PROMPT_TEXT).toBeUndefined();
      expect(JSON.parse(callCli("save", { ...settings, prompt_text: "Привет.\nI am Sunny.", restart: false })))
        .toEqual({ restart_result: "not_requested" });
      expect((await readManagedConfig({ path })).values).toEqual({
        HERMES_LIVE_PROVIDER: "gemini",
        GEMINI_API_KEY: "test-provider-key",
        SUNNY_PROMPT_FILE: join(home, "private-prompt.txt"),
        SUNNY_PROMPT_MODE: "custom",
        SUNNY_GEMINI_VOICE: "Charon",
        SUNNY_PROMPT_TEXT: "Привет.\nI am Sunny.",
      });
      expect(() => callCli("save", { ...settings, config_path: "not allowed" })).toThrow();
      expect(JSON.parse(callCli("read"))).toMatchObject({
        prompt_mode: "custom", prompt_text: "Привет.\nI am Sunny.", uses_prompt_file: false,
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "linux")("can restart a stopped managed service and report a missing user bus", async () => {
    const home = await mkdtemp(join(tmpdir(), "hermes-live-sunny-service-"));
    try {
      const path = await writeManagedConfig({ HERMES_LIVE_PROVIDER: "gemini" }, { path: join(home, "config.env") });
      const unitDirectory = join(home, ".config", "systemd", "user");
      await mkdir(unitDirectory, { recursive: true });
      await writeFile(join(unitDirectory, "dev.hermes-live-voice.gateway.service"), "");
      await writeFile(join(home, "systemctl"), [
        "#!/bin/sh",
        'test "$1" = --user && test "$3" = dev.hermes-live-voice.gateway || exit 1',
        'if test "$TEST_MISSING_BUS" = yes; then',
        '  echo "Failed to connect to bus: No medium found" >&2',
        "  exit 1",
        "fi",
        'case "$2" in',
        '  restart) touch "$HOME/restarted" ;;',
        '  is-active) if test -f "$HOME/restarted"; then echo active; else echo inactive; exit 3; fi ;;',
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n"), { mode: 0o700 });
      const callCli = (operation: string, missingBus: boolean) => JSON.parse(execFileSync(
        process.execPath,
        ["--import", "tsx", "src/cli.ts", "dashboard-sunny", operation],
        {
          env: {
            PATH: `${home}:${process.env.PATH}`, HOME: home, HERMES_LIVE_CONFIG_FILE: path,
            TEST_MISSING_BUS: missingBus ? "yes" : "no",
          },
          input: JSON.stringify({ prompt_mode: "custom", gemini_voice: "Charon", prompt_text: null, restart: true }),
          encoding: "utf8",
        },
      ));
      expect(callCli("read", true)).toMatchObject({ can_restart: false, restart_block: "user_bus_unavailable" });
      expect(callCli("save", true)).toEqual({ restart_result: "user_bus_unavailable" });
      expect(callCli("read", false)).toMatchObject({ can_restart: true, restart_block: null });
      expect(callCli("save", false)).toEqual({ restart_result: "restarted" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each([
    [false, "fcccfe092aab0bcc40a6984a2e9be23cbbb17083837994f600234ab4340f7386"],
    [true, "065746a4eca405dc9c480f081fd6dd0f5d2ab01c8f7aa48334711445505498a8"],
  ] as const)("keeps the translation aligned with the original prompt (read-only trust=%s)", (trust, hash) => {
    const { en, ru } = previewOriginalInstruction(trust);
    // A change to the upstream wording requires reviewing the matching Russian translation.
    expect(createHash("sha256").update(en).digest("hex")).toBe(hash);
    expect(ru.split("\n")).toHaveLength(en.split("\n").length);
    expect(ru).toContain(trust ? "execution_mode=parallel_read_only" : "execution_mode=exclusive");
    expect(ru).toContain("Соблюдайте явное языковое предпочтение пользователя");
    expect(ru).toContain("Если есть spoken_response, передайте его смысл один раз");
    expect(ru).toContain("Укажите дату старого результата");
    expect(ru).toContain("include_output=true");
    expect(ru).not.toContain("дословно");
    for (const text of [en, ru]) {
      expect(text).toContain("[HERMES_LIVE_TASK_EVENT_V1:<скрыто>]");
      expect(text).not.toMatch(/[a-f0-9]{32}/u);
    }
  });
});
