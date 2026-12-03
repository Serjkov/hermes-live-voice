import type { AppConfig } from "../../config.js";
import type { VoiceLifecycleMessage } from "../../domain/protocol/voice-lifecycle.js";
import type { Logger } from "../../logger.js";
import type { AudioDuckingController } from "./audio-ducking-controller.js";

const CLIENT_PLAYBACK_MARGIN_MS = 500;
type Settings = Pick<NonNullable<AppConfig["audioDucking"]>, "players" | "idleMs" | "timeoutMs">;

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
      this.waitForFollowUp("output_drained");
    } else {
      this.trace("ignored drain", { interaction, generation: event.generation, expectedGeneration: this.completedGeneration });
    }
  }

  observeFinalInputTranscript(): void {
    // A final transcript can arrive after the corresponding response boundary.
    // It may help before a response, but cannot supersede a drain or extend the idle window.
    if (this.response || this.completedGeneration !== undefined || this.idle) return;
    if (this.isHolding) {
      this.hasTurnInput = true;
      this.touch();
    }
  }

  observeInput(isSpeechStart = false): void {
    this.acquire();
    this.hasTurnInput = true;
    if (isSpeechStart && this.isHolding) this.trace("input started", { interaction: this.interaction });
    if (isSpeechStart || this.idle || this.completedGeneration !== undefined) this.interrupt();
    else this.touch();
  }

  observeSpeechEnd(): void {
    if (this.isHolding) this.trace("input speech ended", { interaction: this.interaction });
  }

  observeInputEnd(): void {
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
    this.touch();
    this.isSilentCompletionSuppressed = false;
    this.response = { generation: ++this.generation, acceptsDrain: true };
    if (this.isHolding) this.trace("response started", { generation: this.generation });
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
    this.touch();
  }

  interrupt(): void {
    this.cancelIdle("new_input_or_interruption");
    this.completedGeneration = undefined;
    this.outputUntil = 0;
    if (this.response) this.response.acceptsDrain = false;
    this.touch();
  }

  cancelResponse(shouldWaitForFollowUp = true): void {
    this.interrupt();
    this.response = undefined;
    this.isSilentCompletionSuppressed = true;
    if (shouldWaitForFollowUp && this.isHolding) this.waitForFollowUp("response_cancelled");
  }

  failResponse(): void {
    const outputUntil = this.outputUntil;
    this.cancelResponse(false);
    if (this.isHolding) this.waitForFollowUp("response_failed", outputUntil);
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
    this.cancelIdle(reason);
    const now = Date.now();
    this.outputUntil = Math.max(now, outputUntil) + CLIENT_PLAYBACK_MARGIN_MS + this.settings.idleMs;
    this.touch();
    const waitMs = this.outputUntil - now;
    this.trace("waiting for follow-up", { reason, waitMs });
    this.idle = setTimeout(() => {
      this.idle = undefined;
      this.release("idle");
    }, waitMs);
    this.idle.unref?.();
  }

  private cancelIdle(reason: string): void {
    if (!this.idle) return;
    clearTimeout(this.idle);
    this.idle = undefined;
    this.trace("cancelled pending restore", { reason });
  }

  private release(reason: string): void {
    this.cancelIdle(reason);
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
    this.outputUntil = 0;
    this.completedGeneration = undefined;
    this.hasTurnInput = false;
    if (!this.isHolding || !this.playerId) return;
    this.isHolding = false;
    this.lastRelease = this.controller.release(this.playerId, this.owner);
    this.trace("released", { reason, playerId: this.playerId });
  }

  private trace(message: string, fields: Record<string, unknown>): void {
    this.logger.debug(`Audio ducking ${message}`, { sessionId: this.sessionId, ...fields });
  }
}
