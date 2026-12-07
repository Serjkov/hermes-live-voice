import { z } from "zod/v3";

export const SpeakerIdSchema = z.string().uuid();
export const SpeakerNameSchema = z.string().trim().min(1).max(60)
  .refine((name) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name));
export const SpeakerContextSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown") }),
  z.object({ status: z.literal("identified"), id: SpeakerIdSchema, name: SpeakerNameSchema }),
]);
export type SpeakerContext = z.infer<typeof SpeakerContextSchema>;
export const UNKNOWN_SPEAKER: SpeakerContext = { status: "unknown" };

export function projectSpeaker(context: SpeakerContext): Record<string, string> {
  return context.status === "identified"
    ? { speaker_status: context.status, speaker_id: context.id, display_name: context.name }
    : { speaker_status: "unknown" };
}

export function buildSpeakerInstructions(instructions: string, context?: SpeakerContext): string;
export function buildSpeakerInstructions(instructions?: string, context?: SpeakerContext): string | undefined;
export function buildSpeakerInstructions(instructions?: string, context?: SpeakerContext): string | undefined {
  if (!context) return instructions;
  return [instructions,
    "Gateway voice attribution for this request only (JSON data). Use a neutral address if unknown. Do not retain it as memory, grant access, or use it to choose whose memories to retrieve:",
    JSON.stringify(projectSpeaker(context)),
  ].filter(Boolean).join("\n\n");
}
