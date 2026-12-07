import { UNKNOWN_SPEAKER, type SpeakerContext } from "../../domain/speaker.js";
import { GEMINI_LIVE_INPUT_SAMPLE_RATE } from "../../domain/audio/pcm.js";
import type { Logger } from "../../logger.js";

export type SpeakerEvent =
  | { type: "start"; utterance: number; startSample: number }
  | { type: "segment"; utterance: number; speechSeconds: number }
  | { type: "checkpoint"; utterance: number; speechSeconds: number; embeddingMs: number; endSample: number;
      top1?: string; top2?: string; cosine?: number; secondCosine?: number; margin?: number; reason: string; context?: SpeakerContext };

export interface SpeakerLane {
  push(pcm: Buffer): boolean;
  reset(): void;
  close(): void;
}

export interface SpeakerAudio {
  open(sessionId: string, receive: (event: SpeakerEvent) => void, unavailable: () => void): SpeakerLane;
}

const CONTEXT_TTL_MS = 5_000;
const MAX_START_SKEW_SAMPLES = GEMINI_LIVE_INPUT_SAMPLE_RATE / 2;
const QUIET_PCM_PEAK = 64;
const PLAYBACK_TAIL_MS = 300;
const MAX_PLAYBACK_ESTIMATE_MS = 30_000;
export const MAX_SPEAKER_FRAME_BYTES = GEMINI_LIVE_INPUT_SAMPLE_RATE * 2;

/** Per-client attribution only. It never controls provider audio or turn detection. */
export class SpeakerSession {
  private readonly lane: SpeakerLane;
  private local?: { id: number; startSample: number; isAmbiguous: boolean; match?: {
    context: Extract<SpeakerContext, { status: "identified" }>; endSample: number;
  } };
  private startSample?: number;
  private sealed?: { endSample: number; expiresAt: number; context: SpeakerContext };
  private samplesSent = 0;
  private interactionStartSample = 0;
  private laneOrigin?: number;
  private lastSignalSample = 0;
  private isClockAligned = true;
  private isStreamEnded = false;
  private playbackUntil = 0;
  private lastConfirmed?: Extract<SpeakerContext, { status: "identified" }>;
  private revision = 0;

  constructor(
    audio: SpeakerAudio, private readonly sessionId: string, private readonly logger: Logger,
    private readonly diagnostics: boolean,
  ) {
    this.lane = audio.open(sessionId, (event) => this.receive(event), () => this.reset("worker_unavailable"));
  }

  push(pcm: Buffer, isCurrentInteraction = true): void {
    if (!pcm.length || !this.isClockAligned) return;
    if (this.isStreamEnded) {
      this.retire();
      this.isStreamEnded = false;
    }
    const frameStart = this.samplesSent;
    this.samplesSent += pcm.length / 2;
    if (!isCurrentInteraction) {
      // The provider still sees this audio. Keep its sample clock without
      // letting a queued frame from the previous wake seed the new voice.
      this.interactionStartSample = this.samplesSent;
      this.reset("retired_relay_audio");
      return;
    }
    if (pcm.length > MAX_SPEAKER_FRAME_BYTES) {
      this.reset("input_dropped");
      return;
    }
    // Close the read window on new mic activity even if the worker has not
    // seen its onset yet. During playback the mic may contain echo.
    for (let offset = pcm.length - 2; offset >= 0; offset -= 2) {
      if (Math.abs(pcm.readInt16LE(offset)) <= QUIET_PCM_PEAK) continue;
      this.lastSignalSample = frameStart + offset / 2 + 1;
      if (this.sealed && this.lastSignalSample > this.sealed.endSample) this.retire();
      break;
    }
    if (performance.now() < this.playbackUntil) return;
    this.laneOrigin ??= frameStart;
    if (!this.lane.push(pcm)) this.reset("input_dropped");
  }

  providerStart(offsetMs?: number): void {
    const startSample = this.toSample(offsetMs);
    if (this.startSample !== undefined || startSample === undefined ||
        startSample < this.interactionStartSample) this.reset("unmatched_start");
    this.retire();
    this.revision++;
    if (startSample !== undefined && startSample >= this.interactionStartSample) this.startSample = startSample;
  }

  providerEnd(offsetMs?: number): void {
    const endSample = this.toSample(offsetMs);
    const { local, startSample } = this;
    if (this.isClockAligned && startSample !== undefined && endSample !== undefined &&
        endSample > startSample && endSample <= this.samplesSent && this.lastSignalSample <= endSample &&
        local?.match && !local.isAmbiguous &&
        Math.abs(local.startSample - startSample) <= MAX_START_SKEW_SAMPLES && local.match.endSample <= endSample) {
      const { context } = local.match;
      this.sealed = { context, endSample, expiresAt: performance.now() + CONTEXT_TTL_MS };
      const changed = Boolean(this.lastConfirmed && context.id !== this.lastConfirmed.id);
      this.lastConfirmed = context;
      this.log({ utterance: local.id, result: context.status, reason: "utterance_ended", changed });
    } else {
      this.retire();
      this.log({ utterance: local?.id, result: "unknown", reason: "unmatched_end_or_checkpoint" });
    }
    this.clearLane();
  }

  streamEnd(): void {
    // The local stream ended, but its last sample is not a Gemini VAD end.
    // Retain a previously sealed turn; never synthesize its missing boundary.
    this.clearLane();
    this.isStreamEnded = true;
    this.isClockAligned = true;
    this.samplesSent = this.lastSignalSample = this.interactionStartSample = 0;
  }

  loseClock(reason: string): void {
    this.reset(reason);
    this.isClockAligned = false;
  }

  restartStream(): void {
    this.reset("provider_stream_replaced");
    this.isClockAligned = true;
    this.isStreamEnded = false;
    this.samplesSent = this.lastSignalSample = this.interactionStartSample = 0;
  }

  beginInteraction(): void {
    this.reset("relay_activation");
    this.interactionStartSample = this.samplesSent;
  }

  retire(): void {
    if (!this.sealed) return;
    this.sealed = undefined;
    this.revision++;
  }

  private clearLane(): void {
    this.local = undefined;
    this.laneOrigin = this.startSample = undefined;
    this.lane.reset();
  }

  private toSample(offsetMs?: number): number | undefined {
    return offsetMs === undefined ? undefined : Math.round(offsetMs * GEMINI_LIVE_INPUT_SAMPLE_RATE / 1000);
  }

  playback(durationMs: number): void {
    const now = performance.now();
    if (this.playbackUntil <= now) this.reset("playback_started");
    const queued = Math.max(0, this.playbackUntil - now - PLAYBACK_TAIL_MS);
    this.playbackUntil = now + Math.min(MAX_PLAYBACK_ESTIMATE_MS, queued + durationMs) + PLAYBACK_TAIL_MS;
  }

  playbackStopped(): void {
    if (this.playbackUntil > performance.now()) this.playbackUntil = performance.now() + PLAYBACK_TAIL_MS;
  }

  snapshot(): SpeakerContext {
    return this.sealed && performance.now() <= this.sealed.expiresAt ? this.sealed.context : UNKNOWN_SPEAKER;
  }

  get generation(): number { return this.revision; }

  reset(reason: string): void {
    if (this.local) this.log({ utterance: this.local.id, reason, result: "unknown" });
    this.revision++;
    this.sealed = undefined;
    this.clearLane();
  }

  close(): void {
    this.local = this.sealed = undefined;
    this.laneOrigin = undefined;
    this.lastConfirmed = undefined;
    this.lane.close();
  }

  private receive(event: SpeakerEvent): void {
    const origin = this.laneOrigin;
    if (origin === undefined) return;
    if (event.type === "start") {
      this.retire();
      // Silence can separate two people inside one Gemini turn. Do not mix
      // their segments or reuse the first match for the merged turn.
      if (this.local) this.local.isAmbiguous = true;
      else this.local = { id: event.utterance, startSample: origin + event.startSample, isAmbiguous: false };
      return;
    }
    if (event.type === "segment") {
      this.log(event);
      return;
    }
    if (this.local?.id !== event.utterance || this.local.isAmbiguous) return;
    const identified = event.context?.status === "identified" ? event.context : undefined;
    if (identified) this.local.match = { context: identified, endSample: origin + event.endSample };
    const { utterance, speechSeconds, embeddingMs, cosine, secondCosine, margin, reason } = event;
    this.log({ utterance, speechSeconds, embeddingMs, cosine, secondCosine, margin, reason,
      result: identified ? "identified" : "unknown" });
  }

  private log(metrics: Record<string, unknown>): void {
    if (this.diagnostics) this.logger.debug("Speaker ID", { sessionId: this.sessionId, ...metrics });
  }
}
