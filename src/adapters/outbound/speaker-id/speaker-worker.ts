import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createRequire } from "node:module";
import type { SpeakerEvent } from "../../../application/live-gateway/speaker-session.js";
import type { SpeakerConfig } from "../../../speaker-config.js";
import {
  CAM_HASH, VAD_HASH, SAMPLE_RATE, VAD_MIN_SILENCE, VAD_MIN_SPEECH, VAD_WINDOW, computeEmbedding, createExtractor, createVad,
} from "./embedding.mjs";
import { loadGallery } from "./profiles.js";
import { scoreCheckpoint } from "./scoring.js";
import type { SpeakerWorkerInput, SpeakerWorkerOutput } from "./worker-protocol.js";

const START_PADDING = VAD_WINDOW * 2 + SAMPLE_RATE * VAD_MIN_SPEECH;
const END_PADDING = SAMPLE_RATE * VAD_MIN_SILENCE;
const WINDOW_SAMPLES = VAD_WINDOW;
type Analyze = (samples: Float32Array, point: SpeakerConfig["checkpoints"][number], utterance: number, endSample: number) =>
  Extract<SpeakerEvent, { type: "checkpoint" }>;

class SpeechStream {
  private readonly ring: Float32Array;
  private readonly block = new Float32Array(WINDOW_SAMPLES);
  private blockLength = 0;
  private tail = 0;
  private lastEnd = 0;
  private segmentStart?: number;
  private nextCheckpoint = 0;
  private hasFinishedSegment = false;

  constructor(private readonly vad: ReturnType<typeof createVad>, private readonly config: SpeakerConfig,
    private readonly analyze: Analyze, private readonly utterance: number) {
    this.ring = new Float32Array(Math.ceil(config.maxBufferMs * SAMPLE_RATE / 1000));
  }

  accept(pcm: Buffer): SpeakerEvent[] {
    const events: SpeakerEvent[] = [];
    for (let offset = 0; offset < pcm.length; offset += 2) {
      this.block[this.blockLength++] = pcm.readInt16LE(offset) / 32768;
      if (this.blockLength === WINDOW_SAMPLES) {
        this.processBlock(events);
        this.blockLength = 0;
      }
    }
    return events;
  }

  private processBlock(events: SpeakerEvent[]): void {
    for (const sample of this.block) this.ring[this.tail++ % this.ring.length] = sample;
    this.vad.acceptWaveform(this.block);
    if (this.vad.isDetected()) {
      if (this.segmentStart === undefined) {
        this.segmentStart = Math.max(this.lastEnd, this.tail - START_PADDING);
        events.push({ type: "start", utterance: this.utterance, startSample: this.segmentStart });
      }
      // Silero reports speech during the hangover. Exclude its trailing
      // silence before crossing a live checkpoint; use the exact end below.
      this.checkpoints(this.tail - END_PADDING, events);
    }
    while (!this.vad.isEmpty()) {
      const { start, samples } = this.vad.front(false) as { start: number; samples: Float32Array };
      this.vad.pop();
      const segmentStart = Math.max(this.lastEnd, start);
      const speech = samples.subarray(segmentStart - start);
      this.lastEnd = start + samples.length;
      this.segmentStart = segmentStart;
      this.checkpoints(this.lastEnd, events, speech);
      this.hasFinishedSegment = true;
      events.push({ type: "segment", utterance: this.utterance, speechSeconds: speech.length / SAMPLE_RATE });
      this.segmentStart = undefined;
    }
  }

  private checkpoints(end: number, events: SpeakerEvent[], finalized?: Float32Array): void {
    const start = this.segmentStart!;
    if (this.hasFinishedSegment || (!finalized && this.tail - start > this.ring.length)) return;
    for (; this.nextCheckpoint < this.config.checkpoints.length; this.nextCheckpoint++) {
      const point = this.config.checkpoints[this.nextCheckpoint]!;
      const length = Math.ceil(point.seconds * SAMPLE_RATE);
      if (end - start < length) break;
      const samples = new Float32Array(length);
      for (let index = 0; index < length; index++) {
        samples[index] = finalized?.[index] ?? this.ring[(start + index) % this.ring.length]!;
      }
      const result = this.analyze(samples, point, this.utterance, start + length);
      events.push(result);
      if (result.context) {
        this.nextCheckpoint = this.config.checkpoints.length;
        break;
      }
    }
  }
}

async function verifyHash(path: string, expected: string): Promise<void> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex") !== expected) throw new Error("Unverified speaker model.");
}

let accept: ((message: Exclude<SpeakerWorkerInput, { type: "configure" }>) => void) | undefined;
function send(message: SpeakerWorkerOutput): void {
  process.send?.(message);
}

async function configure(config: SpeakerConfig, maxSessions: number): Promise<void> {
  const gallery = await loadGallery(config.profiles);
  if (gallery.length < 2) {
    send({ type: "ready", profiles: gallery.length });
    return;
  }
  await Promise.all([verifyHash(config.model, CAM_HASH), verifyHash(config.vadModel, VAD_HASH)]);
  const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
  const extractor = createExtractor(sherpa, config.model);
  if (sherpa.version !== "2.0.3" || extractor.dim !== 192) throw new Error("Incompatible speaker runtime.");
  const streams = new Map<string, SpeechStream>();
  const analyze: Analyze = (samples, point, utterance, endSample) => {
    const { embedding, embeddingMs } = computeEmbedding(extractor, samples);
    return scoreCheckpoint(gallery, embedding, point, utterance, embeddingMs, endSample);
  };
  accept = (message) => {
    if (message.type === "reset") {
      streams.delete(message.session);
      return;
    }
    let stream = streams.get(message.session);
    if (!stream && streams.size < maxSessions) {
      stream = new SpeechStream(
        createVad(sherpa, config.vadModel, config.maxBufferMs / 1000), config, analyze, message.epoch + 1,
      );
      streams.set(message.session, stream);
    }
    send({ type: "result", session: message.session, epoch: message.epoch, frame: message.frame,
      events: stream?.accept(message.pcm) ?? [] });
  };
  send({ type: "ready", profiles: gallery.length });
}

process.on("disconnect", () => process.exit(0));
process.on("message", (message: SpeakerWorkerInput) => {
  if (message.type === "configure") {
    void configure(message.config, message.maxSessions).catch(() => send({ type: "failed" }));
    return;
  }
  try {
    accept?.(message);
  } catch {
    send({ type: "failed" });
  }
});
