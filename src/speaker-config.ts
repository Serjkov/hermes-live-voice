import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod/v3";

const directory = join(homedir(), ".hermes", "hermes-live", "speaker-id");
const path = z.string().max(4096).refine((value) => isAbsolute(value) && !/[\u0000-\u001f\u007f]/u.test(value));
const points = z.array(z.object({
  seconds: z.number().min(1.5).max(10),
  cosine: z.number().min(0).max(1),
  margin: z.number().gt(0).max(2),
}).strict()).min(1).max(6).refine(
  (values) => values.every(({ seconds }, index) => !index || seconds > values[index - 1]!.seconds),
);
const defaultPoints = [
  { seconds: 1.5, cosine: 0.55, margin: 0.25 },
  { seconds: 2.5, cosine: 0.60, margin: 0.30 },
  { seconds: 4, cosine: 0.60, margin: 0.30 },
];

export const SpeakerSettings = z.object({
  SPEAKER_ID_ENABLED: z.string().optional(),
  SPEAKER_ID_DIAGNOSTICS: z.string().optional(),
  SPEAKER_ID_MODEL: path.default(join(directory, "cam.onnx")),
  SPEAKER_ID_VAD_MODEL: path.default(join(directory, "silero_vad.onnx")),
  SPEAKER_ID_PROFILES: path.default(join(directory, "profiles.json")),
  SPEAKER_ID_CHECKPOINTS: z.string().optional(),
  SPEAKER_ID_MAX_BUFFER_MS: z.coerce.number().int().min(2_000).max(30_000).default(16_000),
  SPEAKER_ID_MAX_PENDING_FRAMES: z.coerce.number().int().min(1).max(128).default(24),
  SPEAKER_ID_JOB_TIMEOUT_MS: z.coerce.number().int().min(200).max(10_000).default(1_500),
});

export interface SpeakerConfig {
  model: string;
  vadModel: string;
  profiles: string;
  checkpoints: z.infer<typeof points>;
  maxBufferMs: number;
  maxPendingFrames: number;
  jobTimeoutMs: number;
  diagnostics: boolean;
}

export function readSpeakerConfig(env: NodeJS.ProcessEnv, parseBool: (value?: string) => boolean): SpeakerConfig | undefined {
  if (!parseBool(env.SPEAKER_ID_ENABLED)) return undefined;
  const settings = SpeakerSettings.parse(env);
  let checkpoints = defaultPoints;
  if (settings.SPEAKER_ID_CHECKPOINTS !== undefined) {
    try {
      checkpoints = points.parse(JSON.parse(settings.SPEAKER_ID_CHECKPOINTS));
    } catch {
      throw new Error("SPEAKER_ID_CHECKPOINTS must be a JSON array with increasing seconds (1.5–10), cosine (0–1) and margin (>0–2).");
    }
  }
  if (checkpoints.at(-1)!.seconds * 1000 + 500 > settings.SPEAKER_ID_MAX_BUFFER_MS) {
    throw new Error("SPEAKER_ID_MAX_BUFFER_MS must exceed the last checkpoint by at least 500 ms.");
  }
  return {
    model: settings.SPEAKER_ID_MODEL, vadModel: settings.SPEAKER_ID_VAD_MODEL, profiles: settings.SPEAKER_ID_PROFILES,
    checkpoints, maxBufferMs: settings.SPEAKER_ID_MAX_BUFFER_MS, maxPendingFrames: settings.SPEAKER_ID_MAX_PENDING_FRAMES,
    jobTimeoutMs: settings.SPEAKER_ID_JOB_TIMEOUT_MS, diagnostics: parseBool(settings.SPEAKER_ID_DIAGNOSTICS),
  };
}
