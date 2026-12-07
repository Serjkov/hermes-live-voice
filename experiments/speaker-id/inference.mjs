import { join } from "node:path";
import sherpa from "sherpa-onnx-node";
import addon from "sherpa-onnx-node/addon.js";
import { modelDirectory, models, silero } from "./models.mjs";
import { readPcmBytes, sampleRate } from "./wave.mjs";
import {
  computeEmbedding, createExtractor, createVad, VAD_WINDOW as vadWindow,
} from "../../src/adapters/outbound/speaker-id/embedding.mjs";

export const windows = [0.5, 0.75, 1, 1.5, 2, 2.5, 4, 6, 8, 10];
const extractors = new Map();
let vad;

function extractSpeech(samples) {
  vad ??= createVad(sherpa, join(modelDirectory, silero.file));
  vad.reset();
  for (let offset = 0; offset < samples.length; offset += vadWindow) {
    vad.acceptWaveform(samples.subarray(offset, offset + vadWindow));
  }
  // Give an abrupt recording end the same trailing-silence handling as a pause.
  const silence = new Float32Array(vadWindow);
  for (let offset = 0; offset < sampleRate * 0.5; offset += vadWindow) vad.acceptWaveform(silence);
  vad.flush();
  const speech = new Float32Array(samples.length);
  const timeline = [];
  let length = 0;
  let lastEnd = 0;
  while (!vad.isEmpty()) {
    const segment = vad.front(false);
    vad.pop();
    const start = Math.max(lastEnd, segment.start);
    const end = Math.min(samples.length, segment.start + segment.samples.length);
    if (end <= start) continue;
    lastEnd = end;
    speech.set(samples.subarray(start, end), length);
    timeline.push({ start, end, offset: length });
    length += end - start;
  }
  return { speech: speech.subarray(0, length), timeline };
}

function getExtractor(model) {
  if (!extractors.has(model.id)) {
    extractors.set(model.id, createExtractor(sherpa, join(modelDirectory, model.file)));
  }
  return extractors.get(model.id);
}

function buildWindows(speech, timeline, mode) {
  const slices = [{ window: "full", samples: speech, audioSeconds: (timeline.at(-1)?.end ?? 0) / sampleRate }];
  const targets = mode === "windows" ? windows : mode === "benchmark" ? [2.5] : [];
  for (const duration of targets) {
    const length = duration * sampleRate;
    if (speech.length < length) continue;
    const segment = timeline.find(({ start, end, offset }) => offset + end - start >= length);
    const audioSeconds = (segment.start + length - segment.offset) / sampleRate;
    slices.push({ window: String(duration), samples: speech.subarray(0, length), audioSeconds });
  }
  return mode === "benchmark" ? [slices.at(-1)] : slices;
}

export function analyzeAudio({ wav, mode, modelId }) {
  const source = Buffer.from(wav);
  readPcmBytes(source);
  const started = performance.now();
  const audio = addon.readWaveFromBinary(source, false);
  if (!audio?.samples?.length || audio.sampleRate !== sampleRate) throw new Error("Cannot decode WAV.");
  const { speech, timeline } = extractSpeech(audio.samples);
  const vadMs = performance.now() - started;
  const slices = buildWindows(speech, timeline, mode);
  const selected = modelId ? models.filter(({ id }) => id === modelId) : models;
  if (!selected.length) throw new Error("Unknown model.");
  const rows = selected.flatMap((model) => slices.map(({ window, samples, audioSeconds }) => ({
    model: model.id, window, speechSeconds: samples.length / sampleRate, audioSeconds,
    ...computeEmbedding(samples.length ? getExtractor(model) : undefined, samples),
  })));
  return {
    rows, vadMs, wallSeconds: audio.samples.length / sampleRate, workerMs: performance.now() - started,
    runtime: { sherpa: sherpa.version, onnx: sherpa.onnxruntimeVersion },
  };
}
