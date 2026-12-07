import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { SpeakerSession, type SpeakerAudio, type SpeakerEvent } from "../src/application/live-gateway/speaker-session.js";
import { editProfile, importCatalog, listProfiles, loadGallery } from "../src/adapters/outbound/speaker-id/profiles.js";
import { scoreCheckpoint } from "../src/adapters/outbound/speaker-id/scoring.js";
import { EMBEDDING_PIPELINE } from "../src/adapters/outbound/speaker-id/embedding.mjs";
import { buildGeminiLiveConnectConfig } from "../src/adapters/outbound/realtime/gemini-live.adapter.js";
import type { SpeakerContext } from "../src/domain/speaker.js";

const first = { status: "identified", id: "ab200937-48df-4955-84af-c2f737812d80", name: "First" } as const;
const second = { status: "identified", id: "ae7dbd62-2edd-4af0-8213-3e75b242a890", name: "Second" } as const;
const unknown = { status: "unknown" };
const vector = (index: number) => Array.from({ length: 192 }, (_, i) => Number(i === index));

it("opts in explicitly and validates ascending, bounded checkpoints", () => {
  expect(loadConfig({}).speakerId).toBeUndefined();
  expect(loadConfig({ SPEAKER_ID_ENABLED: "false", SPEAKER_ID_MODEL: "invalid" }).speakerId).toBeUndefined();
  const config = loadConfig({ SPEAKER_ID_ENABLED: "true" }).speakerId!;
  expect(config.checkpoints.map(({ seconds }) => seconds)).toEqual([1.5, 2.5, 4]);
  expect(() => loadConfig({ SPEAKER_ID_ENABLED: "true", SPEAKER_ID_CHECKPOINTS: "[]" })).toThrow("SPEAKER_ID_CHECKPOINTS");
  expect(() => loadConfig({ SPEAKER_ID_ENABLED: "true", SPEAKER_ID_MAX_BUFFER_MS: "3000" })).toThrow("MAX_BUFFER");
});

it("accepts each checkpoint only when both cosine and margin pass", () => {
  const gallery = [{ ...first, vector: vector(0) }, { ...second, vector: vector(1) }];
  const { checkpoints } = loadConfig({ SPEAKER_ID_ENABLED: "true" }).speakerId!;
  for (const point of checkpoints) {
    expect(scoreCheckpoint(gallery, vector(0), point, 1, 5, 24000)).toMatchObject({
      speechSeconds: point.seconds, top1: first.id, top2: second.id, context: first, reason: "accepted",
    });
  }
  const [point] = checkpoints;
  expect(scoreCheckpoint(gallery, vector(2), point!, 1, 5, 24000)).toMatchObject({ reason: "cosine" });
  expect(scoreCheckpoint(gallery, [0.71, 0.70, ...vector(0).slice(2)], point!, 1, 5, 24000)).toMatchObject({ reason: "margin" });
  expect(scoreCheckpoint([], vector(0), point!, 1, 5, 24000)).toMatchObject({ reason: "insufficient_gallery" });
});

function createSpeakerHarness() {
  const listeners = new Map<string, { event: (event: SpeakerEvent) => void; fail: () => void }>();
  const push = vi.fn(() => true);
  const reset = vi.fn();
  const source: SpeakerAudio = { open(id, event, fail) {
    listeners.set(id, { event, fail });
    return { push, reset, close: () => { listeners.delete(id); } };
  } };
  const logger = createLogger("error");
  return { listeners, push, reset, make: (id: string) => new SpeakerSession(source, id, logger, false) };
}

function checkpoint(utterance: number, context: SpeakerContext = first): SpeakerEvent {
  return { type: "checkpoint", utterance, speechSeconds: 1.5, endSample: 24000, embeddingMs: 20, context, reason: "accepted" };
}

function pushSilence(speaker: SpeakerSession, milliseconds: number): void {
  for (let remaining = milliseconds; remaining > 0; remaining -= 500) {
    speaker.push(Buffer.alloc(Math.min(remaining, 500) * 32));
  }
}

it("isolates sessions and rejects late matches on short, ended, interrupted and failed turns", () => {
  const harness = createSpeakerHarness();
  const one = harness.make("one");
  const two = harness.make("two");
  const feed = harness.listeners.get("one")!;
  expect(one.snapshot()).toEqual(unknown);
  pushSilence(one, 1500);
  feed.event({ type: "start", utterance: 1, startSample: 0 });
  one.providerStart(0);
  feed.event(checkpoint(1));
  expect(one.snapshot()).toEqual(unknown);
  one.providerEnd(1500);
  expect(one.snapshot()).toEqual(first);
  expect(two.snapshot()).toEqual(unknown);

  one.providerStart(1500);
  one.push(Buffer.alloc(16000));
  feed.event({ type: "start", utterance: 2, startSample: 0 });
  feed.event({ type: "segment", utterance: 2, speechSeconds: 0.5 });
  one.providerEnd(2000);
  feed.event(checkpoint(2)); // IPC arrived after Gemini's end.
  expect(one.snapshot()).toEqual(unknown);

  one.providerStart(2000);
  pushSilence(one, 1500);
  feed.event({ type: "start", utterance: 3, startSample: 0 });
  feed.event(checkpoint(1));
  expect(one.snapshot()).toEqual(unknown);
  feed.event(checkpoint(3, second));
  one.providerEnd(3500);
  expect(one.snapshot()).toEqual(second);
  one.reset("client_cancel");
  feed.event(checkpoint(3));
  expect(one.snapshot()).toEqual(unknown);

  feed.fail();
  harness.push.mockReturnValueOnce(false);
  one.push(Buffer.alloc(2));
  expect(one.snapshot()).toEqual(unknown);
  one.close();
  expect(harness.listeners.has("one")).toBe(false);
});

it("rejects a future checkpoint, a second onset in one turn, and new mic activity before delayed VAD", () => {
  const { make, listeners } = createSpeakerHarness();
  const speaker = make("one");
  const { event } = listeners.get("one")!;
  pushSilence(speaker, 1500);
  event({ type: "start", utterance: 1, startSample: 0 });
  event(checkpoint(1));
  speaker.providerStart(0);
  speaker.providerEnd(1200);
  expect(speaker.snapshot()).toEqual(unknown);

  pushSilence(speaker, 2000);
  speaker.providerStart(1500);
  event({ type: "start", utterance: 2, startSample: 0 });
  event(checkpoint(2));
  event({ type: "start", utterance: 2, startSample: 28000 });
  speaker.providerEnd(3500);
  expect(speaker.snapshot()).toEqual(unknown);

  pushSilence(speaker, 1500);
  speaker.providerStart(3500);
  event({ type: "start", utterance: 3, startSample: 0 });
  event(checkpoint(3));
  speaker.providerEnd(5000);
  expect(speaker.snapshot()).toEqual(first);
  speaker.push(Buffer.alloc(1920));
  expect(speaker.snapshot()).toEqual(first);
  speaker.push(Buffer.from([0, 1]));
  expect(speaker.snapshot()).toEqual(unknown);
});

it("never guesses a boundary without offsets or after losing alignment, and resumes on a fresh stream", () => {
  const { make, listeners } = createSpeakerHarness();
  const speaker = make("one");
  const { event } = listeners.get("one")!;
  speaker.providerStart();
  pushSilence(speaker, 1500);
  event({ type: "start", utterance: 1, startSample: 0 });
  event(checkpoint(1));
  speaker.providerEnd(1500);
  expect(speaker.snapshot()).toEqual(unknown);

  speaker.loseClock("replayed_audio");
  speaker.providerStart(1500);
  pushSilence(speaker, 1500);
  event({ type: "start", utterance: 2, startSample: 0 });
  event(checkpoint(2));
  speaker.providerEnd(3000);
  expect(speaker.snapshot()).toEqual(unknown);

  speaker.streamEnd();
  pushSilence(speaker, 1500);
  speaker.providerStart(0);
  event({ type: "start", utterance: 3, startSample: 0 });
  event(checkpoint(3));
  speaker.streamEnd();
  expect(speaker.snapshot()).toEqual(unknown);
  pushSilence(speaker, 1500);
  speaker.providerStart(0);
  event({ type: "start", utterance: 4, startSample: 0 });
  event(checkpoint(4));
  speaker.providerEnd(1500);
  speaker.streamEnd();
  expect(speaker.snapshot()).toEqual(first);
  speaker.push(Buffer.alloc(2));
  expect(speaker.snapshot()).toEqual(unknown);
});

it("rejects a provider turn starting inside a retired relay interaction", () => {
  const { make, listeners, push } = createSpeakerHarness();
  const speaker = make("one");
  const { event } = listeners.get("one")!;
  speaker.beginInteraction();
  speaker.push(Buffer.alloc(1920), false);
  expect(push).not.toHaveBeenCalled();

  speaker.providerStart(0);
  pushSilence(speaker, 1500);
  event({ type: "start", utterance: 1, startSample: 0 });
  event(checkpoint(1));
  speaker.providerEnd(1560);
  expect(speaker.snapshot()).toEqual(unknown);

  speaker.providerStart(1560);
  pushSilence(speaker, 1500);
  event({ type: "start", utterance: 2, startSample: 0 });
  event(checkpoint(2, second));
  speaker.providerEnd(3060);
  expect(speaker.snapshot()).toEqual(second);
});

it("does not feed assistant playback or its acoustic tail into the speaker lane", () => {
  const { make, push } = createSpeakerHarness();
  const speaker = make("one");
  speaker.push(Buffer.alloc(2));
  speaker.playback(300);
  speaker.push(Buffer.alloc(2));
  expect(push).toHaveBeenCalledTimes(1);
});

it("imports existing CAM++ vectors and stable IDs, edits atomically and rejects wrong formats", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hlv-speakers-"));
  try {
    const catalog = join(directory, "catalog.json");
    const source = join(directory, "lab.json");
    const fingerprint = `${EMBEDDING_PIPELINE}:78d4730ad5a6dc1ed86914e2d76c796c6bfc6852f558dd1cbb9b16abd3c3f672:eda0bf86422a9725a3523d5a1d3d75dedf340664e0ba65cfc1c7b2a78b6cf0b5`;
    await writeFile(source, JSON.stringify({ fingerprint, profiles: [{ ...first, samples: [
      { embeddings: { cam: vector(0) } }, { embeddings: { cam: vector(0) } },
    ] }] }));
    expect(await importCatalog(catalog, source)).toBe(1);
    expect(await loadGallery(catalog)).toEqual([{ id: first.id, name: first.name, vector: vector(0) }]);
    if (process.platform !== "win32") expect((await stat(catalog)).mode & 0o777).toBe(0o600);
    await editProfile(catalog, first.id, "Renamed");
    expect(await listProfiles(catalog)).toEqual([{ id: first.id, name: "Renamed", samples: 2 }]);
    await writeFile(source, JSON.stringify({ fingerprint: "wrong", profiles: [] }));
    await expect(importCatalog(catalog, source)).rejects.toThrow("compatible");
    expect((await listProfiles(catalog))[0]?.name).toBe("Renamed");
    await editProfile(catalog, first.id);
    expect(await loadGallery(catalog)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("adds only a correlated read tool to the Gemini config when explicitly selected", () => {
  const names = (config: ReturnType<typeof buildGeminiLiveConnectConfig>) =>
    config.tools?.flatMap((tool) => tool.functionDeclarations.map(({ name }) => name));
  expect(names(buildGeminiLiveConnectConfig("test"))).not.toContain("get_current_speaker");
  expect(names(buildGeminiLiveConnectConfig("test", ["get_current_speaker"]))).toEqual(["get_current_speaker"]);
});
