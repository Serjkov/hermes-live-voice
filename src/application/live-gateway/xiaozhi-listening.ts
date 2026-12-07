import type { VoiceLifecycleMessage } from "../../domain/protocol/voice-lifecycle.js";
import type { Logger } from "../../logger.js";
import { CLIENT_PLAYBACK_MARGIN_MS, OUTPUT_DRAIN_GRACE_MS } from "./relay-playback.js";

const MAX_UNCONFIRMED_SPEECH_MS = 60_000;
const RESPONSE_WATCHDOG_MS = 60_000;
const UNCONFIRMED_RESPONSE_GRACE_MS = 5_000;
const SILENT_RESPONSE_GRACE_MS = 5_000;

type ListeningEnd = "idle" | "stalled" | "ended";

/** Listening and playback state for one negotiated relay connection. */
export class XiaozhiListening {
  deviceId?: string;
  hasCompletedUserTurn = false;
  private isReady = false;
  private isClosed = false;
  private hasConflictingDevice = false;
  private interaction = 0;
  private silenceSince = 0;
  private tentativeSpeechLimit = 0;
  private speechUntil = 0;
  private requestUntil = 0;
  private silentUntil = 0;
  private providerUntil = 0;
  private playbackUntil = 0;
  private hasInput = false;
  private hasInputEvidence = false;
  private hasSettledTurn = false;
  private hasOutput = false;
  private inputGeneration = 0;
  private responseInputGeneration?: number;
  private generation = 0;
  private completedGeneration?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt = 0;

  constructor(
    private readonly idleMs: number,
    private readonly logger: Logger,
    private readonly sessionId: string,
    private readonly isSupervisedWorkActive: () => boolean,
    private readonly onEnd: (reason: ListeningEnd) => void,
    private readonly onInputSettled: (isTentative?: true) => void,
  ) {}

  accept({ interaction, event }: VoiceLifecycleMessage): boolean {
    if (this.hasConflictingDevice) return false;
    if (this.isClosed) return true;
    if (event.kind === "activated") {
      if (this.deviceId && this.deviceId !== event.deviceId) {
        this.hasConflictingDevice = true;
        this.deviceId = undefined;
        this.stopTimer("device_changed");
        return false;
      }
      if (interaction <= this.interaction) return true;
      if (this.interaction) {
        this.inputGeneration += 1;
        this.resetInput();
        this.providerUntil = 0;
        this.hasOutput = false;
        this.hasCompletedUserTurn = false;
        this.clearPlayback();
      }
      this.deviceId = event.deviceId;
      this.interaction = interaction;
      this.silenceSince = Date.now();
    } else if (interaction !== this.interaction) {
      return true;
    } else if (event.kind === "ended") {
      this.end("ended");
      return true;
    } else if (event.kind === "output_drained" && event.generation === this.completedGeneration) {
      this.completedGeneration = undefined;
      this.playbackUntil = Math.max(this.playbackUntil, Date.now() + CLIENT_PLAYBACK_MARGIN_MS);
    }
    this.refresh();
    return true;
  }

  ready(): void {
    this.isReady = true;
    this.silenceSince = Date.now();
    this.refresh();
  }

  observeSpeech(activity: "ACTIVITY_START" | "ACTIVITY_END"): void {
    const now = Date.now();
    if (activity === "ACTIVITY_START") {
      if (this.hasInputEvidence && this.speechUntil > now && this.responseInputGeneration !== this.inputGeneration) return;
      this.beginInput();
      this.tentativeSpeechLimit ||= now + MAX_UNCONFIRMED_SPEECH_MS;
      this.speechUntil = this.tentativeSpeechLimit;
    } else if (this.speechUntil > 0) {
      this.speechUntil = 0;
      this.requestUntil = this.hasInputEvidence
        ? now + RESPONSE_WATCHDOG_MS
        : Math.min(now + Math.max(this.idleMs, UNCONFIRMED_RESPONSE_GRACE_MS), this.tentativeSpeechLimit);
    }
    this.refresh();
  }

  observeInput(isFinal: boolean | undefined, isText = false): void {
    const now = Date.now();
    // A bare final after a settled turn can be late, regardless of arrival time.
    // A real follow-up without START can still establish a turn with interim
    // transcription, a tool call, or assistant output.
    if (isFinal !== false && !isText && !this.hasInput && this.hasSettledTurn) {
      if (this.idleMs) {
        const idleAt = Math.max(this.silenceSince, this.getPlaybackDeadline()) + this.idleMs;
        this.requestUntil = Math.min(now + UNCONFIRMED_RESPONSE_GRACE_MS, idleAt + UNCONFIRMED_RESPONSE_GRACE_MS);
        this.refresh();
      }
      return;
    }
    if (!this.hasInput || isText || (isFinal === false &&
        (this.silentUntil > 0 || this.responseInputGeneration === this.inputGeneration))) {
      this.beginInput();
    }
    this.hasInputEvidence = true;
    this.speechUntil = isFinal ? 0 : now + MAX_UNCONFIRMED_SPEECH_MS;
    this.requestUntil = now + RESPONSE_WATCHDOG_MS;
    this.refresh();
  }

  endInput(): void {
    this.observeSpeech("ACTIVITY_END");
  }

  startResponse(): number {
    this.hasOutput = false;
    this.responseInputGeneration = this.inputGeneration;
    this.completedGeneration = undefined;
    this.silentUntil = 0;
    this.observeProviderProgress();
    this.refresh();
    return ++this.generation;
  }

  observeProviderProgress(): void {
    this.providerUntil = Date.now() + RESPONSE_WATCHDOG_MS;
  }

  observeAudio(durationMs: number): void {
    this.hasOutput = true;
    this.observeProviderProgress();
    this.playbackUntil = Math.max(Date.now(), this.playbackUntil - CLIENT_PLAYBACK_MARGIN_MS)
      + durationMs + CLIENT_PLAYBACK_MARGIN_MS;
  }

  completeResponse(generation: number | undefined, isInProgress: boolean, isNotification = false): void {
    const hasOutput = this.hasOutput;
    if (hasOutput) this.completedGeneration = generation;
    this.hasOutput = false;
    this.silenceSince = Date.now();
    const belongsToInput = this.responseInputGeneration === undefined || this.responseInputGeneration === this.inputGeneration;
    if (isInProgress) {
      if (!this.providerUntil || hasOutput) this.observeProviderProgress();
    } else {
      this.providerUntil = 0;
      if (belongsToInput && !isNotification) this.finishUserTurn();
    }
    this.responseInputGeneration = undefined;
    this.refresh();
  }

  observeSilentTool(inputGeneration: number): boolean {
    if (inputGeneration !== this.inputGeneration) return false;
    this.providerUntil = 0;
    if (this.hasInput) {
      this.speechUntil = 0;
      this.silentUntil = Date.now() + SILENT_RESPONSE_GRACE_MS;
      this.refresh();
    }
    return true;
  }

  observeToolCall(): number {
    if (!this.hasInput) this.beginInput();
    this.hasInputEvidence = true;
    this.silentUntil = 0;
    this.requestUntil = Date.now() + RESPONSE_WATCHDOG_MS;
    this.observeProviderProgress();
    return this.inputGeneration;
  }

  cancelResponse(): void {
    if (this.responseInputGeneration === this.inputGeneration) this.resetInput();
    this.providerUntil = 0;
    this.hasOutput = false;
    this.clearPlayback();
    this.silenceSince = Date.now();
  }

  cancelCompletedPlayback(): void {
    this.clearPlayback();
    this.refresh();
  }

  resetInput(): void {
    this.hasInput = false;
    this.hasInputEvidence = false;
    this.speechUntil = this.requestUntil = this.silentUntil = this.tentativeSpeechLimit = 0;
  }

  resetProvider(): void {
    this.resetInput();
    this.retireResponse();
  }

  retireResponse(): void {
    this.responseInputGeneration = undefined;
    this.providerUntil = 0;
  }

  isUnsettled(): boolean {
    return this.isInputPending() || this.providerUntil > 0 || this.getPlaybackDeadline() > Date.now();
  }

  isInputPending(): boolean {
    return this.hasInputEvidence || Math.max(this.speechUntil, this.requestUntil, this.silentUntil) > Date.now();
  }

  getPlaybackDeadline(): number {
    return this.playbackUntil + (this.completedGeneration === undefined ? 0 : OUTPUT_DRAIN_GRACE_MS);
  }

  refresh(): void {
    if (!this.isReady || !this.deviceId || this.isClosed) return;
    const now = Date.now();
    if (this.isSupervisedWorkActive()) {
      this.stopTimer("supervised_work");
      return;
    }
    if (this.silentUntil && this.silentUntil <= now && this.speechUntil <= now) {
      this.silenceSince = this.silentUntil;
      this.finishUserTurn();
      if (this.isClosed) return;
    }
    const inputUntil = Math.max(this.speechUntil, this.requestUntil);
    if ((this.providerUntil && this.providerUntil <= now)
      || (!this.providerUntil && this.hasInputEvidence && !this.silentUntil && inputUntil && inputUntil <= now)) {
      this.end("stalled");
      return;
    }
    if (!this.providerUntil && inputUntil && inputUntil <= now) {
      this.resetInput();
      this.onInputSettled(true);
      if (this.isClosed) return;
    }
    const idleAt = this.idleMs ? Math.max(this.silenceSince, this.getPlaybackDeadline()) + this.idleMs : Infinity;
    let nextDeadline = this.providerUntil || idleAt;
    if (this.silentUntil) nextDeadline = Math.max(this.silentUntil, this.speechUntil);
    else if (inputUntil > now) nextDeadline = Math.min(this.providerUntil || Infinity, inputUntil);
    if (nextDeadline <= now) this.end("idle");
    else this.scheduleRefresh(nextDeadline, now);
  }

  close(): void {
    this.isClosed = true;
    this.stopTimer("session_closed");
  }

  private finishUserTurn(): void {
    const hadInput = this.hasInput;
    this.hasSettledTurn = true;
    this.resetInput();
    if (hadInput) this.hasCompletedUserTurn = true;
    this.onInputSettled();
  }

  private beginInput(): void {
    this.inputGeneration += 1;
    this.hasInput = true;
    this.hasInputEvidence = false;
    this.requestUntil = this.silentUntil = 0;
  }

  private clearPlayback(): void {
    this.completedGeneration = undefined;
    this.playbackUntil = 0;
  }

  private end(reason: ListeningEnd): void {
    this.close();
    this.logger.info("Xiaozhi listening ended", { sessionId: this.sessionId, reason });
    this.onEnd(reason);
  }

  private scheduleRefresh(deadline: number, now: number): void {
    if (this.timer && deadline === this.timerAt) return;
    this.stopTimer("deadline_changed");
    if (!Number.isFinite(deadline)) return;
    this.timerAt = deadline;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refresh();
    }, deadline - now);
    this.timer.unref?.();
    this.logger.debug("Xiaozhi listening timer started", { sessionId: this.sessionId, waitMs: deadline - now });
  }

  private stopTimer(reason: string): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.logger.debug("Xiaozhi listening timer cancelled", { sessionId: this.sessionId, reason });
  }
}
