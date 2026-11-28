import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalVoiceHistory } from "../src/adapters/outbound/hermes/local-voice-history.js";
import { createGeminiLiveEventForwarder } from "../src/adapters/outbound/realtime/gemini-live.adapter.js";
import { VoiceTranscript } from "../src/application/live-gateway/voice-history.js";
import { loadConfig } from "../src/config.js";
import type { Logger } from "../src/logger.js";

const directories: string[] = [];
const histories: LocalVoiceHistory[] = [];
const logger: Logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

afterEach(async () => {
  histories.splice(0).forEach((history) => history.stop());
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

it("captures only opted-in audio transcripts, including trailing deltas, and excludes interrupted speech", () => {
  const transcript = new VoiceTranscript(() => undefined, () => undefined);
  const forward = createGeminiLiveEventForwarder((event) => transcript.accept(event), true);
  forward({ serverContent: { interimInputTranscription: { text: "Черно" } } });
  forward({ serverContent: { inputTranscription: { text: "Назови" } } });
  forward({ serverContent: { modelTurn: { parts: [{ text: "Internal provider text" }] } } });
  forward({ serverContent: { outputTranscription: { text: "Это" } } });
  forward({ serverContent: { turnComplete: true } });
  forward({ serverContent: {
    inputTranscription: { text: " образец", finished: true },
    outputTranscription: { text: " Снегоклён.", finished: true },
  } });
  forward({ serverContent: { inputTranscription: { text: "А время?", finished: true } } });
  forward({ serverContent: { outputTranscription: { text: "Незаконченный ответ.", finished: true } } });
  forward({ serverContent: { interrupted: true } });
  forward({ serverContent: { outputTranscription: { text: "Поздний фрагмент.", finished: true } } });
  forward({ serverContent: { turnComplete: true } });
  transcript.suppressNotification();
  forward({ serverContent: { outputTranscription: { text: "Задача закончилась.", finished: true }, turnComplete: true } });
  expect(transcript.finish().map(({ role, content }) => [role, content])).toEqual([
    ["user", "Назови образец"],
    ["assistant", "Это Снегоклён."],
    ["user", "А время?"],
  ]);
});

it("passes bounded new spoken context while keeping delegated speech in the full archive", () => {
  const transcript = new VoiceTranscript(() => undefined, () => undefined);
  const forward = createGeminiLiveEventForwarder((event) => transcript.accept(event), true);
  for (let turn = 1; turn <= 8; turn += 1) {
    forward({ serverContent: {
      inputTranscription: { text: `Earlier question ${turn}`, finished: true },
      outputTranscription: { text: `Earlier answer ${turn} ${"x".repeat(1_500)}`, finished: true },
      turnComplete: true,
    } });
  }
  forward({ serverContent: { inputTranscription: { text: "Current request", finished: true } } });
  const first = transcript.prepareDelegation("Current request");
  expect(first.context.length).toBeLessThanOrEqual(4_000);
  expect(first.context).toContain('user: "Earlier question 8"');
  expect(first.context).not.toMatch(/Earlier question 1|Current request/);
  first.acknowledge();
  transcript.markDelegatedReply();
  forward({ serverContent: { outputTranscription: { text: "Actually spoken.", finished: true }, turnComplete: true } });

  expect(transcript.prepareDelegation("Follow-up").context).toBe("");
  expect(transcript.finish().map(({ content }) => content)).toEqual(expect.arrayContaining([
    "Earlier question 1", "Current request", "Actually spoken.",
  ]));
});

it("separates standard input deltas across observed Gemini activities, retaining intentional repetition", () => {
  const transcript = new VoiceTranscript(() => undefined, () => undefined);
  const forward = createGeminiLiveEventForwarder((event) => transcript.accept(event), true, true, true);
  for (let repetition = 0; repetition < 2; repetition += 1) {
    forward({ voiceActivity: { type: "ACTIVITY_START" } });
    forward({ serverContent: { interimInputTranscription: { text: "Guess to discard" } } });
    forward({ serverContent: { inputTranscription: { text: "Снеж" } } });
    forward({ voiceActivity: { type: "ACTIVITY_END" } });
    forward({ serverContent: { inputTranscription: { text: "ный клён" } } });
  }
  expect(transcript.finish().map(({ role, content }) => [role, content])).toEqual([
    ["user", "Снежный клён"],
    ["user", "Снежный клён"],
  ]);
});

it("retains the exact checkpoint through a failed import and retries after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hermes-voice-history-"));
  directories.push(directory);
  const config = { hermesHome: directory };
  const stateFile = join(directory, "tasks.json");
  const importer = vi.fn().mockRejectedValueOnce(new Error("receipt lost")).mockResolvedValue(undefined);
  const initial = new LocalVoiceHistory(config, stateFile, logger, importer);
  histories.push(initial);
  initial.start();

  const empty = initial.capture();
  await empty.finish();
  expect(await readdir(directory)).toEqual([]);

  const capture = initial.capture();
  capture.accept({ type: "text", audioTranscript: true, speaker: "user", final: true, text: "Маяк Грушеград." });
  capture.accept({ type: "text", audioTranscript: true, speaker: "assistant", final: true, text: "Не проиграно." });
  await capture.finish();
  await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
    "Voice history import unconfirmed; checkpoint retained", expect.anything(),
  ));
  const [checkpointDirectory] = await readdir(directory);
  const [filename] = await readdir(join(directory, checkpointDirectory));
  const checkpoint = JSON.parse(await readFile(join(directory, checkpointDirectory, filename), "utf8"));
  expect(checkpoint.messages).toEqual([
    { role: "user", content: "Маяк Грушеград.", timestamp: expect.any(Number) },
  ]);
  initial.stop();

  const restarted = new LocalVoiceHistory(config, stateFile, logger, importer);
  histories.push(restarted);
  restarted.start();
  await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(
    "Imported voice history into Hermes", { sessionId: checkpoint.id },
  ));
  expect(importer.mock.calls.map(([entry]) => entry)).toEqual([checkpoint, checkpoint]);
  expect(await readdir(join(directory, checkpointDirectory))).toEqual([]);
});

it("recovers a checkpoint written before an unclean gateway exit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hermes-voice-recovery-"));
  directories.push(directory);
  const config = { hermesHome: directory };
  const stateFile = join(directory, "tasks.json");
  const importer = vi.fn().mockResolvedValue(undefined);
  const initial = new LocalVoiceHistory(config, stateFile, logger, importer);
  histories.push(initial);
  const capture = initial.capture();
  capture.accept({ type: "text", audioTranscript: true, speaker: "user", final: true, text: "Клён" });
  await vi.waitFor(async () => {
    const [pending] = await readdir(directory);
    expect((await readdir(join(directory, pending))).some((name) => name.endsWith(".json"))).toBe(true);
  });
  initial.stop();
  expect(importer).not.toHaveBeenCalled();

  const restarted = new LocalVoiceHistory(config, stateFile, logger, importer);
  histories.push(restarted);
  restarted.start();
  await vi.waitFor(() => expect(logger.info).toHaveBeenCalled());
  expect(importer).toHaveBeenCalledTimes(1);
  expect(importer).toHaveBeenCalledWith(
    expect.objectContaining({ messages: [expect.objectContaining({ content: "Клён" })] }),
    expect.anything(),
  );
});

it("keeps capture off by default and resolves the configured profile home", () => {
  expect(loadConfig({}).voiceHistory).toBeUndefined();
  const home = join(tmpdir(), "sunny-profile");
  expect(loadConfig({ HERMES_LIVE_SAVE_VOICE_HISTORY: "true", HERMES_HOME: home }).voiceHistory)
    .toMatchObject({ hermesHome: home });
});

it.runIf(process.platform !== "win32")("activates managed dependencies before discovery, then retries the same import", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hermes-history-rpc-"));
  directories.push(directory);
  const modules = join(directory, "hermes_cli");
  await mkdir(modules);
  await writeFile(join(modules, "__init__.py"), "");
  await writeFile(join(modules, "gateway_runtime.py"), `
from types import SimpleNamespace
def discover_gateway_endpoint(home, timeout):
    import sunny_test_managed_yaml
    return SimpleNamespace(endpoint=SimpleNamespace(profile_id=str(home)))
def attachable(discovery):
    return discovery.endpoint is not None
`);
  await writeFile(join(modules, "gateway_client.py"), `
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path

class GatewayRPCError(ValueError):
    pass

class Client:
    async def rpc(self, method, **params):
        home = Path(os.environ["HERMES_HOME"])
        request = home / "request.json"
        body = json.dumps([method, params])
        if request.exists() and request.read_text() != body:
            raise RuntimeError("Retry changed")
        request.write_text(body)
        if (home / "reject").exists():
            raise GatewayRPCError("fixture secret and " + params["payload"]["sessions"][0]["messages"][0]["content"])
        sid = params["session_id"]
        confirmed = (home / "confirmed").exists()
        return dict(ok=True, operation="import", session_id=sid,
                    imported=int(confirmed), imported_ids=[sid] if confirmed else [],
                    skipped=int(not confirmed), skipped_ids=[] if confirmed else [sid], errors=[])

@asynccontextmanager
async def connect_gateway(endpoint=None):
    assert Path(endpoint.profile_id) == Path(os.environ["HERMES_HOME"]).resolve()
    yield Client()
`);
  const settings = { hermesHome: directory, hermesRoot: directory };
  const stateFile = join(directory, "tasks.json");
  const first = new LocalVoiceHistory(settings, stateFile, logger);
  histories.push(first);
  const capture = first.capture();
  capture.accept({ type: "text", speaker: "user", audioTranscript: true, final: true, text: "Луножабрекс" });
  await capture.finish();
  await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
    "Voice history import unconfirmed; checkpoint retained", expect.objectContaining({ reason: "dependency_missing" }),
  ));
  await expect(readFile(join(directory, "request.json"))).rejects.toMatchObject({ code: "ENOENT" });
  const pending = (await readdir(directory)).find((name) => name.startsWith("voice-history-"))!;
  const [checkpoint] = await readdir(join(directory, pending));
  const checkpointPath = join(directory, pending, checkpoint);
  const originalCheckpoint = await readFile(checkpointPath, "utf8");

  const pm = join(directory, "pm");
  const sitePackages = join(directory, "committed-dependencies");
  await mkdir(pm);
  await mkdir(sitePackages);
  await writeFile(join(sitePackages, "sunny_test_managed_yaml.py"), "");
  await writeFile(join(pm, "__init__.py"), "");
  await writeFile(join(pm, "environments.py"), `
import sys
def activate_dependencies(project_root):
    sys.path.append(str(project_root / "committed-dependencies"))
`);
  first.stop();
  const activated = new LocalVoiceHistory(settings, stateFile, logger);
  histories.push(activated);
  activated.start();
  await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
    "Voice history import unconfirmed; checkpoint retained", expect.objectContaining({ reason: "session_exists_unconfirmed" }),
  ));
  expect(await readFile(checkpointPath, "utf8")).toBe(originalCheckpoint);
  expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("Луножабрекс");
  const [method, parameters] = JSON.parse(await readFile(join(directory, "request.json"), "utf8"));
  expect(method).toBe("session.mutate");
  expect(parameters).toMatchObject({
    operation: "import",
    expected_revision: 0,
    request_id: JSON.parse(originalCheckpoint).requestId,
    payload: { sessions: [{
      id: parameters.session_id,
      source: "cli",
      title: `Voice · ${parameters.session_id}`,
      started_at: expect.any(Number),
      ended_at: expect.any(Number),
      messages: [{ role: "user", content: "Луножабрекс", timestamp: expect.any(Number), active: 1 }],
    }] },
  });
  activated.stop();

  await writeFile(join(directory, "reject"), "");
  const rejected = new LocalVoiceHistory(settings, stateFile, logger);
  histories.push(rejected);
  rejected.start();
  await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
    "Voice history import unconfirmed; checkpoint retained", expect.objectContaining({ reason: "gateway_import_rejected" }),
  ));
  expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toMatch(/fixture secret|Луножабрекс/u);
  expect(await readFile(checkpointPath, "utf8")).toBe(originalCheckpoint);
  rejected.stop();
  await rm(join(directory, "reject"));

  await writeFile(join(directory, "confirmed"), "");
  const retry = new LocalVoiceHistory(settings, stateFile, logger);
  histories.push(retry);
  retry.start();
  await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(
    "Imported voice history into Hermes", { sessionId: parameters.session_id },
  ));
  expect(await readdir(join(directory, pending))).toEqual([]);
});
