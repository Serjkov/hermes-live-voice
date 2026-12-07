import { setTimeout as delay } from "node:timers/promises";
import type { LiveServerMessage, SessionResumptionConfig } from "@google/genai";
import { isQuietPcm16 } from "../../../domain/audio/pcm.js";
import type {
  LiveModelAudio, LiveModelCallbacks, LiveModelEvent, LiveModelResumePoint, LiveModelSession, LiveTaskNotification,
  LiveToolCall, LiveToolResponseOptions,
} from "../../../application/live-gateway/ports/realtime-model.port.js";

const SETUP_TIMEOUT_MS = 5_000;
const INITIAL_SETUP_TIMEOUT_MS = 15_000;
const ALREADY_CONNECTED_RETRY_MS = 1_500;
const RESUMED_SETTLE_MS = 350;
const GO_AWAY_CHECK_MS = 250;
const MAX_GO_AWAY_MS = 2_147_483_647;
const MAX_KNOWN_TOOL_CALLS = 4_096;
const MAX_RESUME_HANDLE_CHARS = 4_096;

export interface GeminiConnectionCallbacks extends LiveModelCallbacks {
  resumption?: SessionResumptionConfig;
  signal?: AbortSignal;
  acceptMessage?(message: LiveServerMessage, activity?: "ACTIVITY_START" | "ACTIVITY_END"): boolean;
}

type OpenConnection = (callbacks: GeminiConnectionCallbacks) => Promise<LiveModelSession>;
type FailureReason = "transient" | "already_connected" | "handle_rejected" | "unsafe_output" | "terminal";
type ResumeOutcome = "restored" | "provider_rejected" | "unavailable";

class ConnectionFailure extends Error {
  constructor(readonly reason: FailureReason) {
    super("Gemini Live connection did not become usable.");
  }
}

interface Connection {
  namespace: number;
  resumed: boolean;
  isAwaitingUserInput: boolean;
  isUnchanged: boolean;
  hasUnsettledAudio: boolean;
  hasTentativeAudio: boolean;
  hasUserEvidence: boolean;
  isTurnOpen: boolean;
  needsCleanTurn: boolean;
  isEndingInterruptedTurn: boolean;
  hasCleanInput: boolean;
  isLedgerFull: boolean;
  hasSettledTurn: boolean;
  hasAssistantOutput: boolean;
  expectsToolOutput: boolean;
  turnRevision: number;
  pendingCalls: Set<string>;
  knownCalls: Set<string>;
  callTurnRevisions: Map<string, number>;
  checkpoint?: string;
  tentativeCheckpoint?: string;
  session?: LiveModelSession;
  failure?: ConnectionFailure;
  abort: AbortController;
  goAwayAt?: number;
  goAwayTimer?: ReturnType<typeof setTimeout>;
}

type ResumePoint = Pick<Connection, "namespace" | "knownCalls" | "isUnchanged"> & { handle: string };

/** Owns transport changes within one Gemini conversation. Explicit streaming
 * cancellation closes this object and constructs a separate conversation. */
export class GeminiRecoveringSession implements LiveModelSession {
  private readonly lifetime = new AbortController();
  private current?: Connection;
  private namespace = 0;
  private isRecovering = false;
  private readonly calls = new WeakMap<LiveToolCall, {
    connection: Connection; original: LiveToolCall; turnRevision: number;
  }>();

  private readonly inheritedCalls: ReadonlySet<string>;

  private constructor(
    private readonly open: OpenConnection,
    private readonly callbacks: LiveModelCallbacks,
    private readonly setupFingerprint?: string,
    initial?: LiveModelResumePoint,
  ) {
    this.inheritedCalls = new Set(initial?.knownCalls);
    this.namespace = initial ? initial.namespace + 1 : 0;
  }

  static async connect(
    open: OpenConnection, callbacks: LiveModelCallbacks, setupTimeoutMs = INITIAL_SETUP_TIMEOUT_MS,
    setupFingerprint?: string, initial?: LiveModelResumePoint, startupSignal?: AbortSignal,
  ): Promise<GeminiRecoveringSession> {
    const logical = new GeminiRecoveringSession(open, callbacks, setupFingerprint, initial);
    try {
      const outcome = initial && await logical.tryResume({
        handle: initial.handle, namespace: initial.namespace, knownCalls: new Set(initial.knownCalls), isUnchanged: true,
      }, startupSignal, Math.floor(setupTimeoutMs / 2));
      startupSignal?.throwIfAborted();
      if (outcome) callbacks.onInitialResumption?.(outcome);
      if (outcome !== "restored") await logical.connectSocket(undefined, setupTimeoutMs, startupSignal);
      startupSignal?.throwIfAborted();
      callbacks.onOpen?.();
      return logical;
    } catch (error) {
      await logical.close().catch(() => undefined);
      throw error;
    }
  }

  async sendRealtimeAudio(audio: LiveModelAudio, onSubmit?: () => void): Promise<void | false> {
    const connection = this.current;
    if (!connection?.session) return false;
    if (!isQuietPcm16(audio)) {
      connection.hasUnsettledAudio = true;
      this.invalidateCheckpoint(connection);
    }
    if (await connection.session.sendRealtimeAudio(audio, onSubmit) === false || this.current !== connection) return false;
  }

  async sendText(text: string): Promise<void | false> {
    const connection = this.current;
    if (!connection?.session) return false;
    this.beginTurn(connection, true);
    if (await connection.session.sendText(text) === false || this.current !== connection) return false;
    this.confirmNewInput(connection);
  }

  async sendAudioStreamEnd(onSubmit?: () => void): Promise<boolean> {
    const connection = this.current;
    if (!connection?.session) return false;
    return connection.session.sendAudioStreamEnd(onSubmit);
  }

  settleTentativeAudio(): void {
    const connection = this.current;
    if (!connection?.hasTentativeAudio || connection.hasUserEvidence || connection.hasAssistantOutput ||
        connection.pendingCalls.size || connection.needsCleanTurn) return;
    connection.hasUnsettledAudio = false;
    connection.isTurnOpen = false;
    connection.hasTentativeAudio = false;
    connection.checkpoint = connection.tentativeCheckpoint;
    connection.tentativeCheckpoint = undefined;
  }

  async cancelResponse(): Promise<boolean> {
    const connection = this.current;
    if (connection) {
      this.blockInterruptedTurn(connection);
    }
    return connection?.session?.cancelResponse() ?? false;
  }

  async sendToolResponse(call: LiveToolCall, response: Record<string, unknown>, options?: LiveToolResponseOptions): Promise<void | false | "silent"> {
    const owner = this.calls.get(call);
    const connection = this.current;
    if (!connection?.session || owner?.connection !== connection) return false;
    if (owner.turnRevision === connection.turnRevision) this.invalidateCheckpoint(connection);
    if (response.cancelled === true && owner.turnRevision === connection.turnRevision) {
      this.blockInterruptedTurn(connection);
    }
    const sent = await connection.session.sendToolResponse(owner.original, response, options);
    if (sent !== false && call.id && !options?.willContinue) connection.pendingCalls.delete(call.id);
    if (sent === false || owner.turnRevision !== connection.turnRevision) return sent;
    if (sent === "silent" && !options?.willContinue && connection.pendingCalls.size === 0
      && !connection.hasAssistantOutput && !connection.expectsToolOutput && response.cancelled !== true) {
      this.finishTurn(connection);
    } else if (sent !== "silent" && !options?.silent) {
      connection.isTurnOpen = true;
      connection.expectsToolOutput = true;
    }
    return sent;
  }

  async sendTaskNotification(notification: LiveTaskNotification): Promise<void> {
    const connection = this.current;
    if (!connection?.session) throw new Error("Gemini notification could not be sent during recovery.");
    this.beginTurn(connection, false);
    await connection.session.sendTaskNotification!(notification);
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    const connection = this.current;
    if (!connection) return;
    this.retire(connection);
    await connection.session?.close();
  }

  getResumePoint(): LiveModelResumePoint | undefined {
    const connection = this.current;
    if (!this.setupFingerprint || !connection) return undefined;
    const checkpoint = this.getSafeCheckpoint(connection);
    return checkpoint && {
      handle: checkpoint.handle, namespace: checkpoint.namespace,
      knownCalls: [...checkpoint.knownCalls], setupFingerprint: this.setupFingerprint,
      ...(checkpoint.isUnchanged ? { isUnchanged: true } : {}),
    };
  }

  private async connectSocket(previous?: ResumePoint, timeoutMs = SETUP_TIMEOUT_MS, startupSignal?: AbortSignal): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    startupSignal?.throwIfAborted();
    const connection: Connection = {
      namespace: previous?.namespace ?? this.namespace++,
      resumed: Boolean(previous), isAwaitingUserInput: Boolean(previous),
      isUnchanged: previous?.isUnchanged ?? false,
      hasUnsettledAudio: false, hasTentativeAudio: false, hasUserEvidence: false,
      isTurnOpen: false, needsCleanTurn: false, isEndingInterruptedTurn: false, hasCleanInput: false,
      isLedgerFull: false, checkpoint: previous?.handle,
      hasSettledTurn: false, hasAssistantOutput: false, expectsToolOutput: false, turnRevision: 0,
      pendingCalls: new Set(), knownCalls: previous?.knownCalls ?? new Set(),
      callTurnRevisions: new Map(), abort: new AbortController(),
    };
    this.current = connection;
    const signal = startupSignal ? AbortSignal.any([connection.abort.signal, startupSignal]) : connection.abort.signal;
    let stopWaiting!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      stopWaiting = () => reject(connection.failure ?? new ConnectionFailure("transient"));
      signal.addEventListener("abort", stopWaiting, { once: true });
    });
    const timeout = setTimeout(() => connection.abort.abort(), timeoutMs);
    timeout.unref();
    const opening = this.open({
      resumption: previous ? { handle: previous.handle } : {},
      signal,
      acceptMessage: (message, activity) => this.acceptMessage(connection, message, activity),
      onEvent: (event) => this.forwardEvent(connection, event),
      onClose: (event) => this.onClose(connection, classifyClose(event, connection.isAwaitingUserInput)),
      onError: (event) => {
        // ws follows transport errors with a close; it may carry a more useful
        // provider reason. HTTP handshake refusal has no Live close reason.
        const failure = classifyHandshakeError(event, connection.resumed);
        if (failure) this.onClose(connection, failure);
      },
    });
    void opening.then((session) => {
      if (signal.aborted) void session.close().catch(() => undefined);
    }, () => undefined);
    let opened: LiveModelSession | undefined;
    try {
      // In SDK 2.28.0 live.connect resolves after setupComplete, not onopen.
      opened = await Promise.race([opening, stopped]);
      clearTimeout(timeout);
      if (previous) await delay(RESUMED_SETTLE_MS, undefined, { signal });
      if (signal.aborted) throw connection.failure ?? new ConnectionFailure("transient");
      connection.session = opened;
      this.checkGoAway(connection);
    } catch (error) {
      const failure = connection.failure ?? (error instanceof ConnectionFailure ? error : new ConnectionFailure("terminal"));
      if (this.current === connection) this.retire(connection);
      if (opened) await opened.close().catch(() => undefined);
      throw failure;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stopWaiting);
    }
    if (this.isRecovering) this.finishRecovery(connection.resumed);
  }

  private acceptMessage(connection: Connection, message: LiveServerMessage, activity?: "ACTIVITY_START" | "ACTIVITY_END"): boolean {
    if (this.current !== connection || connection.abort.signal.aborted) return false;
    const timeLeft = message.goAway?.timeLeft;
    const goAwayMs = parseGoAwayMs(timeLeft);
    if (goAwayMs !== undefined) {
      const expiresAt = Date.now() + goAwayMs;
      connection.goAwayAt = Math.min(connection.goAwayAt ?? expiresAt, expiresAt);
    }
    const content = message.serverContent;
    const hasSpeechBoundary = activity === "ACTIVITY_START";
    const cancellation = message.toolCallCancellation;
    const cancelsCurrentTurn = !!cancellation && (!Array.isArray(cancellation.ids) || !cancellation.ids.length ||
      cancellation.ids.some((id) => {
        const scopedId = `${connection.namespace}:${id}`;
        if (this.inheritedCalls.has(scopedId)) return false;
        const revision = connection.callTurnRevisions.get(scopedId);
        if (revision === undefined) return !connection.knownCalls.has(scopedId);
        return revision === connection.turnRevision && !hasSpeechBoundary;
      }));
    const hasOutput = Boolean(content?.modelTurn || content?.outputTranscription?.text
      || content?.generationComplete || content?.interrupted || content?.turnComplete
      || message.toolCall || cancelsCurrentTurn);
    const hasTranscript = Boolean(content?.interimInputTranscription?.text || content?.inputTranscription?.text);
    if (connection.isAwaitingUserInput) {
      if (hasOutput) {
        this.onClose(connection, "unsafe_output", true);
        return false;
      }
      if (hasSpeechBoundary && connection.session && connection.hasUnsettledAudio) {
        this.confirmNewInput(connection);
      } else if (hasTranscript || activity) {
        return false;
      }
    }
    const isUserActivity = hasSpeechBoundary || (hasTranscript && (
      Boolean(content?.interimInputTranscription?.text) || content?.inputTranscription?.finished === false ||
      connection.isTurnOpen || connection.hasUnsettledAudio || !connection.hasSettledTurn
    ));
    const hasAssistantOutput = Boolean(content?.modelTurn || content?.outputTranscription?.text ||
      content?.generationComplete || message.toolCall);
    if (hasSpeechBoundary || (!connection.isTurnOpen && (isUserActivity || message.toolCall))) {
      this.beginTurn(connection, isUserActivity);
      connection.hasTentativeAudio = hasSpeechBoundary;
    }
    if (isUserActivity && hasTranscript) connection.hasUserEvidence = true;
    if (hasAssistantOutput || cancelsCurrentTurn) {
      connection.isUnchanged = false;
      this.invalidateCheckpoint(connection);
    }
    if (content?.interrupted || cancelsCurrentTurn) {
      // VAD can announce the new input before Gemini finishes the old response.
      const hasBargeIn = connection.hasTentativeAudio && !connection.hasAssistantOutput;
      this.blockInterruptedTurn(connection);
      connection.hasCleanInput = hasBargeIn;
    } else if (connection.hasCleanInput && hasAssistantOutput) {
      connection.isEndingInterruptedTurn = false;
    }
    if (content?.turnComplete) {
      if (connection.isEndingInterruptedTurn) {
        connection.isEndingInterruptedTurn = false;
        if (!connection.hasCleanInput) this.finishTurn(connection);
      } else {
        connection.isTurnOpen = content.interactionStatus === "IN_PROGRESS";
        if (!connection.isTurnOpen) {
          if (connection.hasCleanInput || hasAssistantOutput) connection.isUnchanged = false;
          this.finishTurn(connection);
        }
      }
    } else if (hasOutput || isUserActivity) {
      connection.isTurnOpen = true;
      if (hasAssistantOutput && !message.toolCall) connection.hasAssistantOutput = true;
    }
    if (message.sessionResumptionUpdate) this.updateCheckpoint(connection, message.sessionResumptionUpdate);
    this.checkGoAway(connection);
    return Boolean(connection.session);
  }

  private forwardEvent(connection: Connection, event: LiveModelEvent): void {
    if (this.current !== connection || connection.abort.signal.aborted) return;
    const scope = (id: string) => `${connection.namespace}:${id}`;
    if (event.type === "tool_call") {
      const original = event.call;
      const call = { ...original, id: original.id ? scope(original.id) : original.id };
      if (call.id && this.inheritedCalls.has(call.id)) return;
      const inherited = call.id !== undefined && connection.knownCalls.has(call.id)
        && !connection.callTurnRevisions.has(call.id);
      if (call.id && !connection.knownCalls.has(call.id)) {
        connection.pendingCalls.add(call.id);
        if (connection.knownCalls.size < MAX_KNOWN_TOOL_CALLS) {
          connection.knownCalls.add(call.id);
          connection.callTurnRevisions.set(call.id, connection.turnRevision);
        }
        else connection.isLedgerFull = true;
      }
      this.calls.set(call, { connection, original, turnRevision: connection.turnRevision });
      event = { ...event, call, ...(inherited ? { inherited: true } : {}) };
    } else if (event.type === "tool_call_cancelled") {
      const callIds = event.callIds.map(scope).filter((id) => !this.inheritedCalls.has(id));
      if (!callIds.length) return;
      for (const id of callIds) connection.pendingCalls.delete(id);
      event = { ...event, callIds };
    }
    this.callbacks.onEvent(event);
  }

  private beginTurn(connection: Connection, hasUserInput: boolean): void {
    this.invalidateCheckpoint(connection);
    connection.turnRevision += 1;
    connection.isTurnOpen = true;
    if (hasUserInput) connection.hasCleanInput = true;
    connection.hasTentativeAudio = connection.hasUserEvidence = false;
    connection.hasAssistantOutput = false;
    connection.expectsToolOutput = false;
  }

  private finishTurn(connection: Connection): void {
    if (connection.hasCleanInput && !connection.isEndingInterruptedTurn) connection.needsCleanTurn = false;
    connection.isTurnOpen = false;
    connection.hasSettledTurn = true;
    connection.hasCleanInput = connection.hasUnsettledAudio = false;
    connection.hasTentativeAudio = connection.hasUserEvidence = false;
    connection.hasAssistantOutput = false;
    connection.expectsToolOutput = false;
  }

  private invalidateCheckpoint(connection: Connection): void {
    connection.checkpoint = connection.tentativeCheckpoint = undefined;
  }

  private blockInterruptedTurn(connection: Connection): void {
    connection.isUnchanged = false;
    this.invalidateCheckpoint(connection);
    connection.needsCleanTurn = connection.isEndingInterruptedTurn = true;
    connection.hasCleanInput = false;
    connection.isTurnOpen = true;
  }

  private updateCheckpoint(connection: Connection, update: NonNullable<LiveServerMessage["sessionResumptionUpdate"]>): void {
    const { resumable, newHandle } = update;
    this.invalidateCheckpoint(connection);
    if (resumable !== true || typeof newHandle !== "string" || !newHandle || newHandle.length > MAX_RESUME_HANDLE_CHARS ||
        connection.needsCleanTurn || connection.isLedgerFull) return;
    if (!connection.isTurnOpen && !connection.hasUnsettledAudio && !connection.pendingCalls.size) {
      connection.checkpoint = newHandle;
    } else if (connection.hasTentativeAudio && !connection.hasUserEvidence && !connection.hasAssistantOutput &&
        !connection.pendingCalls.size) {
      connection.tentativeCheckpoint = newHandle;
    }
  }

  private confirmNewInput(connection: Connection): void {
    if (this.current !== connection || !connection.isAwaitingUserInput) return;
    connection.isAwaitingUserInput = false;
    this.callbacks.onResumedInput?.();
  }

  private onClose(connection: Connection, reason: FailureReason, shouldClose = false): void {
    if (this.current !== connection || connection.abort.signal.aborted) return;
    if (!connection.session) {
      connection.failure = new ConnectionFailure(reason);
      connection.abort.abort();
    } else if (reason === "terminal") {
      this.retire(connection);
      this.callbacks.onClose?.();
    } else {
      this.startRecovery(connection, shouldClose,
        reason === "unsafe_output" || reason === "handle_rejected" || reason === "already_connected");
    }
  }

  private checkGoAway(connection: Connection): void {
    if (connection.goAwayAt === undefined || connection.goAwayTimer) return;
    const remaining = connection.goAwayAt - Date.now();
    // Run after the current provider message reaches Gateway bookkeeping.
    connection.goAwayTimer = setTimeout(() => {
      connection.goAwayTimer = undefined;
      if (this.current !== connection || connection.abort.signal.aborted) return;
      const expiresAt = connection.goAwayAt ?? 0;
      if (connection.session && (this.getSafeCheckpoint(connection) || Date.now() >= expiresAt)) {
        this.startRecovery(connection, true);
      } else if (Date.now() < expiresAt) {
        this.checkGoAway(connection);
      }
    }, Math.max(0, Math.min(remaining, GO_AWAY_CHECK_MS)));
    connection.goAwayTimer.unref();
  }

  private isSettled(connection: Connection): boolean {
    return !connection.isTurnOpen && !connection.hasUnsettledAudio && connection.pendingCalls.size === 0
      && this.callbacks.canResume?.() !== false;
  }

  private getSafeCheckpoint(connection: Connection): ResumePoint | undefined {
    if (!connection.session || !connection.checkpoint || !this.isSettled(connection)) return undefined;
    return {
      handle: connection.checkpoint, namespace: connection.namespace,
      knownCalls: connection.knownCalls, isUnchanged: connection.isUnchanged,
    };
  }

  private startRecovery(connection: Connection, shouldClose: boolean, forceFresh = false): void {
    if (this.isRecovering || this.lifetime.signal.aborted) return;
    const isSettled = this.isSettled(connection);
    const previous = forceFresh ? undefined : this.getSafeCheckpoint(connection);
    this.isRecovering = true;
    this.retire(connection);
    const interrupted = !isSettled || connection.needsCleanTurn;
    const audioInterrupted = connection.hasUnsettledAudio || connection.hasTentativeAudio;
    if (audioInterrupted) this.callbacks.onRecovering?.(true, true);
    else this.callbacks.onRecovering?.(interrupted);
    void this.reconnect(shouldClose ? connection.session : undefined, previous).catch(() => {
      this.isRecovering = false;
      if (!this.lifetime.signal.aborted) this.callbacks.onClose?.();
    });
  }

  private async reconnect(retired?: LiveModelSession, previous?: ResumePoint): Promise<void> {
    await retired?.close().catch(() => undefined);
    this.lifetime.signal.throwIfAborted();
    if (previous && await this.tryResume(previous) === "restored") return;
    this.lifetime.signal.throwIfAborted();
    await this.connectSocket();
  }

  private async tryResume(
    previous: ResumePoint, startupSignal?: AbortSignal, budgetMs = SETUP_TIMEOUT_MS * 2 + ALREADY_CONNECTED_RETRY_MS,
  ): Promise<ResumeOutcome> {
    const deadline = Date.now() + budgetMs;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const timeoutMs = Math.min(SETUP_TIMEOUT_MS, deadline - Date.now() - RESUMED_SETTLE_MS);
      if (timeoutMs <= 0) return "unavailable";
      try {
        await this.connectSocket(previous, timeoutMs, startupSignal);
        return "restored";
      } catch (error) {
        startupSignal?.throwIfAborted();
        const reason = error instanceof ConnectionFailure ? error.reason : "terminal";
        if (reason === "terminal") throw error;
        if (reason === "handle_rejected" || reason === "unsafe_output") return "provider_rejected";
        if (reason !== "already_connected" || attempt > 0 ||
            deadline - Date.now() <= ALREADY_CONNECTED_RETRY_MS + RESUMED_SETTLE_MS) return "unavailable";
        const signal = startupSignal ? AbortSignal.any([this.lifetime.signal, startupSignal]) : this.lifetime.signal;
        await delay(ALREADY_CONNECTED_RETRY_MS, undefined, { signal });
      }
    }
    return "unavailable";
  }

  private finishRecovery(resumed: boolean): void {
    this.isRecovering = false;
    if (!this.lifetime.signal.aborted) this.callbacks.onRecovered?.(resumed);
  }

  private retire(connection: Connection): void {
    this.current = undefined;
    this.invalidateCheckpoint(connection);
    clearTimeout(connection.goAwayTimer);
    connection.abort.abort();
  }
}

function classifyClose(event: unknown, isResuming: boolean): FailureReason {
  const close = event as { code?: number; reason?: string } | undefined;
  const reason = typeof close?.reason === "string" ? close.reason : "";
  if (close?.code === 1008 && /already connected/iu.test(reason)) return "already_connected";
  if (/quota|resource.exhausted|rate.limit|permission|authenticat|api.key|unauthoriz|forbidden/iu.test(reason)) return "terminal";
  if (isResuming && (close?.code === 1008 || close?.code === 1007 ||
      /session not found|(?:invalid|expired|unknown).*(?:session handle|resumption)|(?:session handle|resumption).*(?:invalid|expired|unknown)/iu.test(reason))) {
    return "handle_rejected";
  }
  if ([1002, 1003, 1007, 1008, 1009].includes(close?.code ?? 0)) return "terminal";
  return "transient";
}

function classifyHandshakeError(event: unknown, isResuming: boolean): FailureReason | undefined {
  const error = event as { message?: string; error?: { message?: string } } | undefined;
  const message = error?.message ?? error?.error?.message ?? "";
  if (typeof message !== "string") return undefined;
  if (isResuming && /unexpected server response: 400\b/iu.test(message)) return "handle_rejected";
  if (/unexpected server response: (?:400|401|403|404|429)\b/iu.test(message)) return "terminal";
  return undefined;
}

function parseGoAwayMs(timeLeft: string | undefined): number | undefined {
  if (typeof timeLeft !== "string" || !/^\d+(?:\.\d{1,9})?s$/u.test(timeLeft)) return undefined;
  return Math.min(Math.ceil(Number(timeLeft.slice(0, -1)) * 1_000), MAX_GO_AWAY_MS);
}
