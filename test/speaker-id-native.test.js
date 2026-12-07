import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const fixtures = process.env.SPEAKER_ID_NATIVE_TEST_DIR;

// Supply three generated, continuous-speech PCM16/16 kHz WAVs (a.wav, b.wav, c.wav).
// The build and Speaker Lab dependencies/models must be available locally.
it.runIf(Boolean(fixtures))("streams real PCM through the native worker and matches the lab prefix scores", async () => {
  const { SpeakerProcess } = await import("../dist/adapters/outbound/speaker-id/speaker-process.js");
  const { SpeakerSession } = await import("../dist/application/live-gateway/speaker-session.js");
  const { EMBEDDING_PIPELINE } = await import("../dist/adapters/outbound/speaker-id/embedding.mjs");
  const { analyzeAudio } = await import("../experiments/speaker-id/inference.mjs");
  const { modelDirectory, models, silero } = await import("../experiments/speaker-id/models.mjs");
  const { readPcmBytes } = await import("../experiments/speaker-id/wave.mjs");
  const profiles = await Promise.all(["a", "b"].map(async (name) => {
    const wav = await readFile(join(fixtures, `${name}.wav`));
    const prefix = analyzeAudio({ wav, mode: "windows", modelId: "cam" }).rows.find(({ window }) => window === "1.5");
    expect(prefix?.embedding).toHaveLength(192);
    return { name, pcm: readPcmBytes(wav), prefix };
  }));
  const guest = readPcmBytes(await readFile(join(fixtures, "c.wav")));
  const directory = await mkdtemp(join(tmpdir(), "hlv-native-speaker-"));
  const ids = ["ab200937-48df-4955-84af-c2f737812d80", "ae7dbd62-2edd-4af0-8213-3e75b242a890"];
  const catalog = join(directory, "profiles.json");
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const worker = new SpeakerProcess({
    model: join(modelDirectory, models[0].file), vadModel: join(modelDirectory, silero.file),
    profiles: catalog, checkpoints: [{ seconds: 1.5, cosine: 0.99, margin: 0.001 }],
    maxPendingFrames: 24, maxBufferMs: 16_000, jobTimeoutMs: 1500,
  }, 2, logger);
  try {
    await writeFile(catalog, JSON.stringify({
      fingerprint: EMBEDDING_PIPELINE,
      profiles: profiles.map(({ name, prefix }, index) => ({ id: ids[index], name, vectors: [prefix.embedding] })),
    }), { mode: 0o600 });
    worker.start();
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith("Speaker ID ready", { profiles: 2 }), { timeout: 10_000 });
    const session = new SpeakerSession(worker, "native-session", logger, true);
    let streamBytes = 0;
    const send = async (pcm) => {
      // Intentionally split across Silero's window boundaries.
      const frameBytes = 1920;
      for (let offset = 0; offset < pcm.length; offset += frameBytes) {
        session.push(pcm.subarray(offset, offset + frameBytes));
        await new Promise((resolve) => setTimeout(resolve, 12));
      }
      streamBytes += pcm.length;
    };
    const streamMs = () => streamBytes / 32;
    try {
      for (const [index, { pcm, prefix }] of profiles.entries()) {
        const checkpoints = logger.debug.mock.calls.filter(([, entry]) => entry.embeddingMs !== undefined);
        const segmentStartMs = (prefix.audioSeconds - prefix.speechSeconds) * 1000;
        session.providerStart(streamMs() + segmentStartMs);
        await send(pcm.subarray(0, Math.ceil((prefix.audioSeconds + 0.35) * 16_000) * 2));
        await vi.waitFor(() => {
          const events = logger.debug.mock.calls.filter(([, entry]) => entry.embeddingMs !== undefined);
          expect(events).toHaveLength(checkpoints.length + 1);
          expect(events.at(-1)[1].cosine, `lab cosine for fixture ${index + 1}`).toBeCloseTo(1, 6);
        });
        expect(session.snapshot()).toEqual({ status: "unknown" });
        session.providerEnd(streamMs());
        expect(session.snapshot()).toMatchObject({ status: "identified", id: ids[index] });
      }
      session.providerStart(streamMs());
      await send(guest.subarray(0, 64_000));
      await vi.waitFor(() => expect(logger.debug.mock.calls.filter(([, entry]) => entry.embeddingMs !== undefined))
        .toHaveLength(3));
      session.providerEnd(streamMs());
      expect(session.snapshot()).toEqual({ status: "unknown" });

      await send(Buffer.alloc(9600));
      session.providerStart(streamMs());
      await send(profiles[0].pcm.subarray(0, 9600));
      session.providerEnd(streamMs());
      expect(session.snapshot()).toEqual({ status: "unknown" });
      expect(logger.warn).not.toHaveBeenCalled();
      expect(JSON.stringify(logger.debug.mock.calls)).not.toContain(ids[0]);
      const receive = vi.fn();
      const overloaded = worker.open("overload", receive, vi.fn());
      try {
        const frame = profiles[0].pcm.subarray(0, 1920);
        for (let index = 0; index < 4; index++) expect(overloaded.push(frame)).toBe(true);
        expect(overloaded.push(frame)).toBe(false);
        overloaded.reset();
        await vi.waitFor(() => expect(overloaded.push(frame)).toBe(true));
        expect(receive).not.toHaveBeenCalled();
      } finally {
        overloaded.close();
      }
    } finally {
      session.close();
    }
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
