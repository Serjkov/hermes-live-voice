import type { SpeakerConfig } from "../../../speaker-config.js";
import type { SpeakerEvent } from "../../../application/live-gateway/speaker-session.js";
import { cosine } from "./embedding.mjs";
import type { loadGallery } from "./profiles.js";

export function scoreCheckpoint(
  gallery: Awaited<ReturnType<typeof loadGallery>>, embedding: number[] | null, checkpoint: SpeakerConfig["checkpoints"][number],
  utterance: number, embeddingMs: number, endSample: number,
): Extract<SpeakerEvent, { type: "checkpoint" }> {
  const ranked = embedding ? gallery.map(({ id, name, vector }) => ({ id, name, score: cosine(vector, embedding) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)) : [];
  const [first, second] = ranked;
  const margin = first && second ? first.score - second.score : undefined;
  let reason = "accepted";
  if (!embedding) reason = "no_embedding";
  else if (!first || !second) reason = "insufficient_gallery";
  else if (first.score < checkpoint.cosine) reason = "cosine";
  else if (margin! < checkpoint.margin) reason = "margin";
  return {
    type: "checkpoint", utterance, speechSeconds: checkpoint.seconds, embeddingMs, endSample,
    top1: first?.id, top2: second?.id, cosine: first?.score, secondCosine: second?.score, margin, reason,
    ...(reason === "accepted" && first ? { context: { status: "identified", id: first.id, name: first.name } } : {}),
  };
}
