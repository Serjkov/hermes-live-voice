import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const release = "https://github.com/k2-fsa/sherpa-onnx/releases/download/";
export const models = [
  { id: "cam", name: "CAM++", file: "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
    sha256: "53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b" },
  { id: "eres", name: "ERes2Net-base 200k", file: "3dspeaker_speech_eres2net_base_200k_sv_zh-cn_16k-common.onnx",
    sha256: "78d4730ad5a6dc1ed86914e2d76c796c6bfc6852f558dd1cbb9b16abd3c3f672" },
  { id: "eres-v2", name: "ERes2NetV2", file: "3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx",
    sha256: "eda0bf86422a9725a3523d5a1d3d75dedf340664e0ba65cfc1c7b2a78b6cf0b5" },
];
export const silero = { file: "silero_vad.onnx",
  sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6" };
export const modelDirectory = resolve(process.env.SPEAKER_LAB_MODELS ?? join(import.meta.dirname, "models"));
export const fingerprint = ["sherpa-2.0.3", "pcm16-16k", "silero-segments-v1",
  ...[silero, ...models].map(({ sha256 }) => sha256)].join(":");

async function matchesChecksum(path, expected) {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex") === expected;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function verifyModels({ download = false } = {}) {
  if (download) await mkdir(modelDirectory, { recursive: true, mode: 0o700 });
  for (const artifact of [silero, ...models]) {
    const path = join(modelDirectory, artifact.file);
    if (await matchesChecksum(path, artifact.sha256)) continue;
    if (!download) throw new Error(`Missing or unverified model: ${path}. Run npm run models.`);
    const tag = artifact === silero ? "asr-models" : "speaker-recongition-models";
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const response = await fetch(`${release}${tag}/${artifact.file}`, { signal: AbortSignal.timeout(180_000) });
      if (!response.ok || !response.body) throw new Error(`${artifact.file}: HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
      if (!await matchesChecksum(temporary, artifact.sha256)) throw new Error(`Checksum mismatch: ${artifact.file}`);
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    console.log(`Verified ${artifact.file}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await verifyModels({ download: true });
    console.log(`Verified all model files in ${modelDirectory}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
