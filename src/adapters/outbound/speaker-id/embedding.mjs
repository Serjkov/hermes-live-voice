export const SAMPLE_RATE = 16_000;
export const VAD_WINDOW = 512;
export const VAD_MIN_SILENCE = 0.25;
export const VAD_MIN_SPEECH = 0.12;
export const CAM_HASH = "53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b";
export const VAD_HASH = "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6";
export const EMBEDDING_PIPELINE = ["sherpa-2.0.3", "pcm16-16k", "silero-segments-v1", VAD_HASH, CAM_HASH].join(":");

/** @param {any} sherpa @param {string} model @param {number} [maxSeconds] */
export function createVad(sherpa, model, maxSeconds = 20) {
  return new sherpa.Vad({
    sileroVad: { model, threshold: 0.5, windowSize: VAD_WINDOW,
      minSilenceDuration: VAD_MIN_SILENCE, minSpeechDuration: VAD_MIN_SPEECH, maxSpeechDuration: maxSeconds },
    sampleRate: SAMPLE_RATE, numThreads: 1, provider: "cpu",
  }, maxSeconds + 1);
}

/** @param {any} sherpa @param {string} model */
export function createExtractor(sherpa, model) {
  return new sherpa.SpeakerEmbeddingExtractor({ model, numThreads: 1, provider: "cpu" });
}

/** @param {any} extractor @param {Float32Array} samples */
export function computeEmbedding(extractor, samples) {
  if (samples.length < SAMPLE_RATE * 0.25) return { embedding: null, embeddingMs: 0 };
  const started = performance.now();
  const stream = extractor.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
  if (!extractor.isReady(stream)) return { embedding: null, embeddingMs: performance.now() - started };
  const vector = /** @type {Float32Array} */ (extractor.compute(stream, false));
  const norm = Math.hypot(...vector);
  if (!(norm > 0) || !Number.isFinite(norm)) throw new Error("Invalid speaker embedding.");
  return { embedding: Array.from(vector, (value) => value / norm), embeddingMs: performance.now() - started };
}

/** @param {readonly (readonly number[])[]} vectors */
export function makeCentroid(vectors) {
  if (!vectors.length) return null;
  const centroid = vectors[0].map((_, index) => vectors.reduce((sum, vector) => sum + vector[index], 0));
  const norm = Math.hypot(...centroid);
  return norm > 0 ? centroid.map((value) => value / norm) : null;
}

/** @param {readonly number[]} vector @param {readonly number[]} embedding */
export function cosine(vector, embedding) {
  return Math.max(-1, Math.min(1, vector.reduce((sum, value, index) => sum + value * embedding[index], 0)));
}
