import { z } from "zod/v3";

export const VOICE_LIFECYCLE_HEADER = "x-hermes-live-voice-lifecycle";
export const VOICE_LIFECYCLE_VERSION = "1";
export const RELAY_RESPONSE_FENCING_HEADER = "x-hermes-live-response-fencing";
export const VoiceDeviceIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u);
export const VoiceGenerationSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const VoiceLifecycleMessageSchema = z.object({
  type: z.literal("voice.lifecycle"),
  interaction: VoiceGenerationSchema,
  event: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("activated"),
      deviceId: VoiceDeviceIdSchema,
      source: z.enum(["detect", "start", "wake_word_detected"]),
      relayDelayMs: z.number().int().nonnegative().max(120_000).optional(),
    }).strict(),
    z.object({ kind: z.literal("output_drained"), generation: VoiceGenerationSchema }).strict(),
    z.object({ kind: z.literal("ended") }).strict(),
  ]),
}).strict();

export type VoiceLifecycleMessage = z.infer<typeof VoiceLifecycleMessageSchema>;
