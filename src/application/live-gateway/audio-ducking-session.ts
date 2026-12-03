import type { AppConfig } from "../../config.js";
import type { VoiceLifecycleMessage } from "../../domain/protocol/voice-lifecycle.js";
import type { Logger } from "../../logger.js";
import type { AudioDuckingController } from "./audio-ducking-controller.js";

const CLIENT_PLAYBACK_MARGIN_MS = 500;
type Settings = Pick<NonNullable<AppConfig["audioDucking"]>, "players" | "idleMs" | "timeoutMs">;
type InputSource = "gemini_vad" | "transcript" | "text" | "openai" | "local";

export class AudioDuckingSession {
  private readonly owner = Symbol();
  private deviceId?: string;
  private playerId?: string;
  private interaction = 0;
  private isInteractionOpen = false;
  private isHolding = false;
  private generation = 0;
  private response?: { generation: number; acceptsDrain: boolean };
  private isSilentCompletionSuppressed = false;
  private hasTurnInput = false;
  private speechStartedAt?: number;
  private lastSpeechOffsetMs?: number;
  private lastSpeechEndedAt?: number;
  private isInputStreamEnded = false;
  private isDrainDeferred = false;
  private lastIdleReleaseAt?: number;
  private completedGeneration?: number;
  private outputUntil = 0;
  private watchdogAt = 0;
  private watchdog?: ReturnType<typeof setTimeout>;
  private idle?: ReturnType<typeof setTimeout>;
  private lastRelease?: Promise<void>;

  constructor(
    private readonly controller: Pick<AudioDuckingController, "acquire" | "release">,
    private readonly settings: Settings,
    private readonly logger: Logger,
    private readonly sessionId: string,
  ) {}

  accept({ interaction, event }: VoiceLifecycleMessage): void {
    if (event.kind === "activated") {
      if (interaction <= this.interaction || (this.deviceId && this.deviceId !== event.deviceId)) return;
      this.deviceId = event.deviceId;
      this.playerId = Object.hasOwn(this.settings.players, event.deviceId) ? this.settings.players[event.deviceId] : undefined;
      this.interaction = interaction;
      this.isInteractionOpen = true;
      this.hasTurnInput = false;
      this.trace("activated", { source: event.source, playerId: this.playerId, interaction, relayDelayMs: event.relayDelayMs });
      this.acquire("activation", event.relayDelayMs);
      this.interrupt();
      return;
    }
    if (interaction !== this.interaction || !this.isInteractionOpen) return;
    if (event.kind === "ended") {
      this.isInteractionOpen = false;
      this.release("interaction_ended");
    } else if (event.generation === this.completedGeneration && this.isHolding) {
      this.completedGeneration = undefined;
      this.trace("finished sending audio", { interaction, generation: event.generation });
      if (this.speechStartedAt === undefined) this.waitForFollowUp("output_drained");
      else {
        this.isDrainDeferred = true;
        this.trace("deferred restore during speech", { generation: event.generation });
      }
    } else {
      this.trace("ignored drain", { interaction, generation: event.generation, expectedGeneration: this.completedGeneration });
    }
  }

  observeInputTranscript(isFinal: boolean): void {
    if (!isFinal) {
      if (this.speechStartedAt !== undefined || (this.lastSpeechEndedAt !== undefined && this.hasTurnInput)) this.touch();
      else this.observeInput(false, "transcript");
      return;
    }
    // A final transcript can arrive after the corresponding response boundary.
    // It may help before a response, but cannot supersede a drain or extend the idle window.
    if (this.response || this.completedGeneration !== undefined || this.idle) return;
    if (this.isHolding) {
      this.hasTurnInput = true;
      this.touch();
    }
  }

  observeInput(isSpeechStart = false, source: InputSource = "transcript"): void {
    this.acquire(source);
    this.hasTurnInput = true;
    if (isSpeechStart && this.isHolding) this.trace("input started", { interaction: this.interaction, source });
    if (isSpeechStart || this.idle || this.completedGeneration !== undefined) this.interrupt(source);
    else this.touch();
  }

  observeSpeechActivity(activity: "ACTIVITY_START" | "ACTIVITY_END", audioOffsetMs?: number): void {
    if (!this.isInteractionOpen || !this.playerId) return;
    const fields = { source: "gemini_vad", activity, audioOffsetMs };
    if (this.isInputStreamEnded) {
      this.trace("ignored speech activity", { ...fields, reason: "input_stream_ended" });
      return;
    }
    const previousOffset = this.lastSpeechOffsetMs;
    if (audioOffsetMs !== undefined && previousOffset !== undefined && audioOffsetMs <= previousOffset) {
      this.trace("ignored speech activity", { ...fields, reason: "stale_or_duplicate_offset", previousOffsetMs: previousOffset });
      return;
    }
    if (audioOffsetMs !== undefined) this.lastSpeechOffsetMs = audioOffsetMs;

    if (activity === "ACTIVITY_END") {
      if (this.speechStartedAt === undefined) {
        this.trace("ignored speech activity", { ...fields, reason: "no_active_speech" });
        return;
      }
      this.trace("speech activity", { ...fields, sinceSpeechStartMs: Date.now() - this.speechStartedAt });
      this.finishSpeech();
      return;
    }
    if (this.speechStartedAt !== undefined && (audioOffsetMs === undefined || previousOffset === undefined)) {
      this.trace("ignored speech activity", { ...fields, reason: "already_speaking" });
      return;
    }
    this.speechStartedAt = Date.now();
    this.lastSpeechEndedAt = undefined;
    this.trace("speech activity", {
      ...fields, ...(this.lastIdleReleaseAt === undefined || this.isHolding ? {} : { sinceIdleReleaseMs: Date.now() - this.lastIdleReleaseAt }),
    });
    this.observeInput(true, "gemini_vad");
  }

  observeSpeechEnd(source: "openai" | "local"): void {
    if (this.isHolding) this.trace("input speech ended", { interaction: this.interaction, source });
  }

  resetSpeechOffset(): void {
    this.lastSpeechOffsetMs = undefined;
  }

  observeInputAudio(): void {
    if (!this.isInputStreamEnded) return;
    this.isInputStreamEnded = false;
    this.resetSpeechOffset();
  }

  observeInputEnd(): void {
    // Gemini may still report a boundary for submitted audio after stream end.
    this.isInputStreamEnded = true;
    this.finishSpeech();
    if (!this.isHolding) return;
    this.trace("input stream ended", { hasTurnInput: this.hasTurnInput });
    if (!this.hasTurnInput && !this.response && this.completedGeneration === undefined && !this.idle) {
      this.waitForFollowUp("input_ended_without_activity");
    }
  }

  beginResponse(): number {
    this.acquire("response");
    this.cancelIdle("new_response");
    this.completedGeneration = undefined;
    this.isDrainDeferred = false;
    this.touch();
    this.isSilentCompletionSuppressed = false;
    this.response = { generation: ++this.generation, acceptsDrain: true };
    if (this.isHolding) this.trace("response started", {
      generation: this.generation,
      ...(this.lastSpeechEndedAt === undefined ? {} : { sinceSpeechEndMs: Date.now() - this.lastSpeechEndedAt }),
    });
    return this.generation;
  }

  observeOutput(durationMs: number): void {
    if (!this.isSilentCompletionSuppressed) this.acquire("audio_output");
    if (!this.isHolding) return;
    this.outputUntil = Math.max(Date.now(), this.outputUntil) + durationMs;
    this.touch();
  }

  completeResponse(): number | undefined {
    if (!this.response) {
      if (this.isSilentCompletionSuppressed) return undefined;
      if (!this.isHolding) return undefined;
      this.beginResponse(); // Silent tool success and other turns without media.
    }
    const response = this.response!;
    this.response = undefined;
    this.hasTurnInput = false;
    this.lastSpeechEndedAt = undefined;
    if (response.acceptsDrain) {
      this.completedGeneration = response.generation;
      if (this.isHolding) this.trace("awaiting relay drain", { generation: response.generation });
    }
    return response.acceptsDrain ? response.generation : undefined;
  }

  observeToolCall(): void {
    this.isSilentCompletionSuppressed = false;
    this.touch();
  }

  prepareNotification(): void {
    this.acquire("task_notification");
    this.cancelIdle("task_notification");
    this.completedGeneration = undefined;
    this.isDrainDeferred = false;
    this.touch();
  }

  interrupt(reason = "new_input_or_interruption"): void {
    this.cancelIdle(reason);
    this.completedGeneration = undefined;
    this.isDrainDeferred = false;
    this.outputUntil = 0;
    if (this.response) this.response.acceptsDrain = false;
    this.touch();
  }

  cancelResponse(shouldWaitForFollowUp = true): void {
    const wasSupersededBySpeech = this.response?.acceptsDrain === false && this.lastSpeechEndedAt !== undefined;
    this.interrupt();
    this.response = undefined;
    this.isSilentCompletionSuppressed = true;
    if (shouldWaitForFollowUp && this.isHolding && !wasSupersededBySpeech) this.waitForFollowUp("response_cancelled");
  }

  failResponse(): void {
    const outputUntil = this.outputUntil;
    this.cancelResponse(false);
    if (this.isHolding) this.waitForFollowUp("response_failed", outputUntil);
  }

  private finishSpeech(): void {
    if (this.speechStartedAt === undefined) return;
    this.speechStartedAt = undefined;
    this.lastSpeechEndedAt = Date.now();
    if (this.isDrainDeferred) {
      this.isDrainDeferred = false;
      this.waitForFollowUp("speech_ended_after_drain");
    } else this.touch();
  }

  close(): Promise<void> | undefined {
    this.isInteractionOpen = false;
    this.release("session_closed");
    return this.lastRelease;
  }

  private acquire(reason = "input", relayDelayMs = 0): void {
    if (!this.isInteractionOpen || !this.playerId || this.isHolding) return;
    this.isHolding = true;
    this.controller.acquire(this.playerId, this.owner, Date.now() - relayDelayMs);
    this.trace("acquired", { reason, playerId: this.playerId, interaction: this.interaction });
  }

  private touch(): void {
    if (!this.isHolding) return;
    this.watchdogAt = Math.max(Date.now(), this.outputUntil) + this.settings.timeoutMs;
    this.watchdog ??= setTimeout(() => this.checkWatchdog(), this.settings.timeoutMs);
    this.watchdog.unref?.();
  }

  private checkWatchdog(): void {
    const remaining = this.watchdogAt - Date.now();
    if (remaining > 0) {
      this.watchdog = setTimeout(() => this.checkWatchdog(), remaining);
      this.watchdog.unref?.();
    } else {
      this.logger.warn("Audio ducking watchdog expired", { sessionId: this.sessionId, playerId: this.playerId });
      // Releasing volume is independent of the still-connected conversation and its task notices.
      this.release("watchdog");
    }
  }

  private waitForFollowUp(reason: string, outputUntil = 0): void {
    if (this.speechStartedAt !== undefined) return;
    this.cancelIdle(reason);
    const now = Date.now();
    this.outputUntil = Math.max(now, outputUntil) + CLIENT_PLAYBACK_MARGIN_MS + this.settings.idleMs;
    this.touch();
    const waitMs = this.outputUntil - now;
    this.trace("waiting for follow-up", { reason, waitMs });
    this.idle = setTimeout(() => {
      this.idle = undefined;
      if (this.speechStartedAt !== undefined) return;
      this.lastIdleReleaseAt = Date.now();
      this.release("idle");
    }, waitMs);
    this.idle.unref?.();
  }

  private cancelIdle(reason: string): void {
    if (!this.idle) return;
    clearTimeout(this.idle);
    this.idle = undefined;
    this.trace("cancelled pending restore", { reason, remainingMs: Math.max(0, this.outputUntil - Date.now()) });
  }

  private release(reason: string): void {
    this.cancelIdle(reason);
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
    this.outputUntil = 0;
    this.completedGeneration = undefined;
    this.hasTurnInput = false;
    this.speechStartedAt = undefined;
    this.lastSpeechEndedAt = undefined;
    this.isDrainDeferred = false;
    if (!this.isHolding || !this.playerId) return;
    this.isHolding = false;
    this.lastRelease = this.controller.release(this.playerId, this.owner);
    this.trace("released", { reason, playerId: this.playerId });
  }

  private trace(message: string, fields: Record<string, unknown>): void {
    this.logger.debug(`Audio ducking ${message}`, { sessionId: this.sessionId, ...fields });
  }
}
