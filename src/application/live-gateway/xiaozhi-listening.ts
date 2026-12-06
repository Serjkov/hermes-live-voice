import type { VoiceLifecycleMessage } from "../../domain/protocol/voice-lifecycle.js";
import type { Logger } from "../../logger.js";

const CLIENT_PLAYBACK_MARGIN_MS = 500;
const MAX_UNCONFIRMED_SPEECH_MS = 60_000;
const RESPONSE_WATCHDOG_MS = 60_000;
const UNCONFIRMED_RESPONSE_GRACE_MS = 5_000;
const SILENT_RESPONSE_GRACE_MS = 5_000;
const LATE_TRANSCRIPT_GRACE_MS = 1_000;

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
  private playbackUntil = 0;
  private lastSpeechOffset?: number;
  private hasInput = false;
  private isInputConfirmed = false;
  private isProviderWorking = false;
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
    private readonly isBusy: () => boolean,
    private readonly onIdle: () => void,
    private readonly onFirstTurn: () => void,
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
      this.deviceId = event.deviceId;
      this.interaction = interaction;
      this.completedGeneration = undefined;
      this.silenceSince = Date.now();
    } else if (interaction !== this.interaction) {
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

  observeSpeech(activity: "ACTIVITY_START" | "ACTIVITY_END", offset?: number): void {
    if (offset !== undefined) {
      if (this.lastSpeechOffset !== undefined && offset <= this.lastSpeechOffset) return;
      this.lastSpeechOffset = offset;
    }
    const now = Date.now();
    if (activity === "ACTIVITY_START") {
      if (this.speechUntil > now) return;
      this.hasInput = true;
      this.inputGeneration += 1;
      this.tentativeSpeechLimit ||= now + MAX_UNCONFIRMED_SPEECH_MS;
      this.speechUntil = this.isInputConfirmed ? now + MAX_UNCONFIRMED_SPEECH_MS : this.tentativeSpeechLimit;
      this.silentUntil = 0;
    } else if (this.speechUntil > 0) {
      this.speechUntil = 0;
      this.requestUntil = Math.min(now + UNCONFIRMED_RESPONSE_GRACE_MS, this.tentativeSpeechLimit);
    }
    this.refresh();
  }

  observeInput(isFinal: boolean, isText = false): void {
    // A standalone final transcript can arrive after the turn boundary.
    const now = Date.now();
    if (isFinal && !isText && !this.hasInput && this.hasCompletedUserTurn && now - this.silenceSince < LATE_TRANSCRIPT_GRACE_MS) return;
    if (!this.hasInput || isText) this.inputGeneration += 1;
    this.hasInput = true;
    if (isFinal) this.isInputConfirmed = true;
    if (!isFinal) this.speechUntil = now + MAX_UNCONFIRMED_SPEECH_MS;
    this.requestUntil = now + RESPONSE_WATCHDOG_MS;
    this.refresh();
  }

  endInput(): void {
    this.observeSpeech("ACTIVITY_END");
    this.resetSpeechOffset();
  }

  resetSpeechOffset(): void {
    this.lastSpeechOffset = undefined;
  }

  startResponse(): number {
    this.hasOutput = false;
    this.responseInputGeneration = this.inputGeneration;
    this.completedGeneration = undefined;
    this.silentUntil = 0;
    this.stopTimer("response_started");
    return ++this.generation;
  }

  observeAudio(durationMs: number): void {
    this.hasOutput = true;
    this.playbackUntil = Math.max(Date.now(), this.playbackUntil - CLIENT_PLAYBACK_MARGIN_MS)
      + durationMs + CLIENT_PLAYBACK_MARGIN_MS;
  }

  completeResponse(generation: number | undefined, isInProgress: boolean): void {
    this.completedGeneration = this.hasOutput ? generation : undefined;
    this.silenceSince = Date.now();
    this.silentUntil = 0;
    this.isProviderWorking = isInProgress;
    if (isInProgress) {
      this.requestUntil = Date.now() + RESPONSE_WATCHDOG_MS;
    } else if (this.speechUntil <= Date.now() || this.responseInputGeneration === this.inputGeneration) {
      this.finishUserTurn();
    }
    this.responseInputGeneration = undefined;
    this.refresh();
  }

  observeSilentTool(): void {
    if (this.hasInput) {
      this.silentUntil = Date.now() + SILENT_RESPONSE_GRACE_MS;
      this.refresh();
    }
  }

  observeToolCall(): void {
    if (this.hasInput) this.isInputConfirmed = true;
  }

  cancelResponse(): void {
    if (this.responseInputGeneration === this.inputGeneration || this.speechUntil <= Date.now()) this.resetInput();
    this.hasOutput = false;
    this.responseInputGeneration = undefined;
    this.completedGeneration = undefined;
    this.playbackUntil = 0;
    this.silenceSince = Date.now();
  }

  resetInput(): void {
    this.hasInput = false;
    this.isInputConfirmed = false;
    this.lastSpeechOffset = undefined;
    this.isProviderWorking = false;
    this.speechUntil = this.requestUntil = this.silentUntil = this.tentativeSpeechLimit = 0;
  }

  isUnsettled(): boolean {
    return this.isInputConfirmed || this.isProviderWorking ||
      Math.max(this.speechUntil, this.requestUntil, this.playbackUntil, this.silentUntil) > Date.now();
  }

  getPlaybackDeadline(): number {
    return this.playbackUntil;
  }

  refresh(): void {
    if (!this.isReady || !this.deviceId || this.isClosed || this.isBusy() || this.isProviderWorking ||
        (this.isInputConfirmed && !this.silentUntil)) {
      this.stopTimer("voice_busy");
      return;
    }
    const now = Date.now();
    if (this.silentUntil && this.silentUntil <= now && this.speechUntil <= now) {
      this.silenceSince = this.silentUntil;
      this.finishUserTurn();
    }
    const inputSettledAt = Math.max(this.speechUntil, this.requestUntil);
    if (inputSettledAt && inputSettledAt <= now) this.resetInput();
    const idleAt = this.idleMs ? Math.max(this.silenceSince, this.playbackUntil) + this.idleMs : 0;
    const timeoutAt = this.silentUntil
      ? Math.max(this.silentUntil, this.speechUntil)
      : idleAt && Math.max(idleAt, inputSettledAt);
    if (timeoutAt > now) {
      if (this.timer && timeoutAt === this.timerAt) return;
      this.stopTimer("deadline_changed");
      this.timerAt = timeoutAt;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.refresh();
      }, timeoutAt - now);
      this.timer.unref?.();
      this.logger.debug("Xiaozhi listening timer started", { sessionId: this.sessionId, waitMs: timeoutAt - now });
    } else if (idleAt && !this.silentUntil) {
      this.close();
      this.logger.info("Xiaozhi listening timer expired", { sessionId: this.sessionId });
      this.onIdle();
    }
  }

  close(): void {
    this.isClosed = true;
    this.stopTimer("session_closed");
  }

  private finishUserTurn(): void {
    const isFirstTurn = this.hasInput && !this.hasCompletedUserTurn;
    this.speechUntil = this.requestUntil = this.silentUntil = this.tentativeSpeechLimit = 0;
    this.hasInput = this.isInputConfirmed = false;
    if (isFirstTurn) {
      this.hasCompletedUserTurn = true;
      this.onFirstTurn();
    }
  }

  private stopTimer(reason: string): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.logger.debug("Xiaozhi listening timer cancelled", { sessionId: this.sessionId, reason });
  }
}
