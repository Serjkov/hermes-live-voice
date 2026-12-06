import { setTimeout as delay } from "node:timers/promises";
import type { LiveServerMessage, SessionResumptionConfig } from "@google/genai";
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
type FailureReason = "transient" | "already_connected" | "session_not_found" | "unsafe_output" | "terminal";

class ConnectionFailure extends Error {
  constructor(readonly reason: FailureReason) {
    super("Gemini Live connection did not become usable.");
  }
}

interface Connection {
  namespace: number;
  resumed: boolean;
  isAwaitingUserInput: boolean;
  hasNewAudio: boolean;
  isTurnOpen: boolean;
  isResumeBlocked: boolean;
  hasSettledTurn: boolean;
  hasAssistantOutput: boolean;
  expectsToolOutput: boolean;
  turnRevision: number;
  pendingCalls: Set<string>;
  knownCalls: Set<string>;
  handle?: string;
  checkpointHandle?: string;
  session?: LiveModelSession;
  failure?: ConnectionFailure;
  abort: AbortController;
  goAwayAt?: number;
  goAwayTimer?: ReturnType<typeof setTimeout>;
}

type ResumePoint = Pick<Connection, "namespace" | "knownCalls"> & { handle: string };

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
      const resumed = initial && await logical.tryResume({
        handle: initial.handle, namespace: initial.namespace, knownCalls: new Set(initial.knownCalls),
      }, startupSignal);
      startupSignal?.throwIfAborted();
      if (initial) callbacks.onInitialResumption?.(resumed ? "restored" : "provider_rejected");
      if (!resumed) await logical.connectSocket(undefined, setupTimeoutMs, startupSignal);
      startupSignal?.throwIfAborted();
      callbacks.onOpen?.();
      return logical;
    } catch (error) {
      await logical.close().catch(() => undefined);
      throw error;
    }
  }

  async sendRealtimeAudio(audio: LiveModelAudio): Promise<void | false> {
    const connection = this.current;
    if (!connection?.session) return false;
    connection.hasNewAudio = true;
    await connection.session.sendRealtimeAudio(audio);
  }

  async sendText(text: string): Promise<void | false> {
    const connection = this.current;
    if (!connection?.session) return false;
    this.beginTurn(connection);
    connection.checkpointHandle = undefined;
    await connection.session.sendText(text);
    this.confirmNewInput(connection);
  }

  async sendAudioStreamEnd(): Promise<boolean> {
    const connection = this.current;
    if (!connection?.session) return false;
    return connection.session.sendAudioStreamEnd();
  }

  async cancelResponse(): Promise<boolean> {
    const connection = this.current;
    if (connection) {
      connection.handle = undefined;
      connection.checkpointHandle = undefined;
      connection.isTurnOpen = true;
      connection.isResumeBlocked = true;
    }
    return connection?.session?.cancelResponse() ?? false;
  }

  async sendToolResponse(call: LiveToolCall, response: Record<string, unknown>, options?: LiveToolResponseOptions): Promise<void | false | "silent"> {
    const owner = this.calls.get(call);
    const connection = this.current;
    if (!connection?.session || owner?.connection !== connection) return false;
    connection.checkpointHandle = undefined;
    if (response.cancelled === true) {
      connection.handle = undefined;
      connection.isResumeBlocked = true;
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
    connection.isTurnOpen = true;
    connection.checkpointHandle = undefined;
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
    if (!this.setupFingerprint || !connection?.session || !connection.checkpointHandle ||
        connection.isResumeBlocked || !this.isSettled(connection)) return undefined;
    return {
      handle: connection.checkpointHandle, namespace: connection.namespace,
      knownCalls: [...connection.knownCalls], setupFingerprint: this.setupFingerprint,
    };
  }

  private async connectSocket(previous?: ResumePoint, timeoutMs = SETUP_TIMEOUT_MS, startupSignal?: AbortSignal): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    startupSignal?.throwIfAborted();
    const connection: Connection = {
      namespace: previous?.namespace ?? this.namespace++,
      resumed: Boolean(previous), isAwaitingUserInput: Boolean(previous),
      hasNewAudio: false, isTurnOpen: false, isResumeBlocked: false,
      hasSettledTurn: false, hasAssistantOutput: false, expectsToolOutput: false, turnRevision: 0,
      pendingCalls: new Set(), knownCalls: previous?.knownCalls ?? new Set(), abort: new AbortController(),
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
      onClose: (event) => this.onClose(connection, classifyClose(event)),
      onError: (event) => {
        // ws follows transport errors with a close; it may carry a more useful
        // provider reason. HTTP handshake refusal has no Live close reason.
        if (isTerminalHandshakeError(event)) this.onClose(connection, "terminal");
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
    const hasInterim = Boolean(content?.interimInputTranscription?.text
      || (content?.inputTranscription?.finished === false && content.inputTranscription.text));
    const isUserActivity = hasSpeechBoundary || hasInterim
      || (Boolean(content?.inputTranscription?.text) && (connection.isTurnOpen || !connection.hasSettledTurn));
    if (hasSpeechBoundary || (!connection.isTurnOpen && (isUserActivity
      || (message.toolCall && connection.pendingCalls.size === 0)))) this.beginTurn(connection);
    const hasOutput = Boolean(content?.modelTurn || content?.outputTranscription?.text
      || content?.generationComplete || content?.interrupted || content?.turnComplete
      || message.toolCall || message.toolCallCancellation);
    if (connection.isAwaitingUserInput && hasOutput) {
      this.onClose(connection, "unsafe_output", true);
      return false;
    }
    if (isUserActivity || content?.modelTurn || content?.outputTranscription?.text ||
        message.toolCall || message.toolCallCancellation) connection.checkpointHandle = undefined;
    if (connection.hasNewAudio && isUserActivity) this.confirmNewInput(connection);
    if (content?.interrupted) {
      connection.handle = undefined;
      connection.checkpointHandle = undefined;
      connection.isResumeBlocked = true;
    }
    if (message.sessionResumptionUpdate && !connection.isResumeBlocked) {
      const { resumable, newHandle } = message.sessionResumptionUpdate;
      connection.handle = resumable === true && typeof newHandle === "string" && newHandle ? newHandle : undefined;
      connection.checkpointHandle = connection.handle && connection.handle.length <= MAX_RESUME_HANDLE_CHARS
        ? connection.handle : undefined;
    }
    if (content?.turnComplete) {
      connection.isTurnOpen = content.interactionStatus === "IN_PROGRESS";
      if (!connection.isTurnOpen) this.finishTurn(connection);
    } else if (hasOutput || isUserActivity) {
      connection.isTurnOpen = true;
      if (content?.modelTurn || content?.outputTranscription?.text || content?.generationComplete) {
        connection.hasAssistantOutput = true;
      }
    }
    this.checkGoAway(connection);
    return Boolean(connection.session);
  }

  private forwardEvent(connection: Connection, event: LiveModelEvent): void {
    const scope = (id: string) => `${connection.namespace}:${id}`;
    if (event.type === "tool_call") {
      const original = event.call;
      const call = { ...original, id: original.id ? scope(original.id) : original.id };
      if (call.id && this.inheritedCalls.has(call.id)) return;
      if (call.id && !connection.knownCalls.has(call.id)) {
        connection.pendingCalls.add(call.id);
        if (connection.knownCalls.size < MAX_KNOWN_TOOL_CALLS) connection.knownCalls.add(call.id);
        else connection.isResumeBlocked = true;
      }
      this.calls.set(call, { connection, original, turnRevision: connection.turnRevision });
      event = { ...event, call, ...(connection.resumed ? { resumed: true } : {}) };
    } else if (event.type === "tool_call_cancelled") {
      const callIds = event.callIds.map(scope).filter((id) => !this.inheritedCalls.has(id));
      if (!callIds.length) return;
      for (const id of callIds) connection.pendingCalls.delete(id);
      event = { ...event, callIds };
    }
    this.callbacks.onEvent(event);
  }

  private beginTurn(connection: Connection): void {
    connection.turnRevision += 1;
    connection.isTurnOpen = true;
    connection.hasAssistantOutput = false;
    connection.expectsToolOutput = false;
  }

  private finishTurn(connection: Connection): void {
    connection.isTurnOpen = false;
    connection.hasSettledTurn = true;
    connection.hasAssistantOutput = false;
    connection.expectsToolOutput = false;
  }

  private confirmNewInput(connection: Connection): void {
    if (this.current !== connection || !connection.isAwaitingUserInput) return;
    connection.isAwaitingUserInput = false;
    this.callbacks.onResumedInput?.();
  }

  private onClose(connection: Connection, reason: FailureReason, shouldClose = false): void {
    if (this.current !== connection) return;
    if (!connection.session) {
      connection.failure = new ConnectionFailure(reason);
      connection.abort.abort();
    } else if (reason === "terminal") {
      this.retire(connection);
      this.callbacks.onClose?.();
    } else {
      this.startRecovery(connection, shouldClose, reason === "unsafe_output");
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
      if (connection.session && ((connection.handle && this.isSettled(connection)) || Date.now() >= expiresAt)) {
        this.startRecovery(connection, true);
      } else if (Date.now() < expiresAt) {
        this.checkGoAway(connection);
      }
    }, Math.max(0, Math.min(remaining, GO_AWAY_CHECK_MS)));
    connection.goAwayTimer.unref();
  }

  private isSettled(connection: Connection): boolean {
    return !connection.isTurnOpen && connection.pendingCalls.size === 0 && this.callbacks.canResume?.() !== false;
  }

  private startRecovery(connection: Connection, shouldClose: boolean, forceFresh = false): void {
    if (this.isRecovering || this.lifetime.signal.aborted) return;
    const isSettled = this.isSettled(connection);
    const previous = !forceFresh && isSettled && !connection.isResumeBlocked && connection.handle
      ? { handle: connection.handle, namespace: connection.namespace, knownCalls: connection.knownCalls } : undefined;
    this.isRecovering = true;
    this.retire(connection);
    this.callbacks.onRecovering?.(!isSettled);
    void this.reconnect(shouldClose ? connection.session : undefined, previous).catch(() => {
      this.isRecovering = false;
      if (!this.lifetime.signal.aborted) this.callbacks.onClose?.();
    });
  }

  private async reconnect(retired?: LiveModelSession, previous?: ResumePoint): Promise<void> {
    await retired?.close().catch(() => undefined);
    this.lifetime.signal.throwIfAborted();
    if (previous && await this.tryResume(previous)) return;
    this.lifetime.signal.throwIfAborted();
    await this.connectSocket();
  }

  private async tryResume(previous: ResumePoint, startupSignal?: AbortSignal): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.connectSocket(previous, SETUP_TIMEOUT_MS, startupSignal);
        return true;
      } catch (error) {
        const reason = error instanceof ConnectionFailure ? error.reason : "terminal";
        if (reason === "terminal") throw error;
        if (reason !== "already_connected" || attempt > 0) return false;
        const signal = startupSignal ? AbortSignal.any([this.lifetime.signal, startupSignal]) : this.lifetime.signal;
        await delay(ALREADY_CONNECTED_RETRY_MS, undefined, { signal });
      }
    }
    return false;
  }

  private finishRecovery(resumed: boolean): void {
    this.isRecovering = false;
    if (!this.lifetime.signal.aborted) this.callbacks.onRecovered?.(resumed);
  }

  private retire(connection: Connection): void {
    this.current = undefined;
    connection.handle = undefined;
    clearTimeout(connection.goAwayTimer);
    connection.abort.abort();
  }
}

function classifyClose(event: unknown): FailureReason {
  const close = event as { code?: number; reason?: string } | undefined;
  const reason = typeof close?.reason === "string" ? close.reason : "";
  if (close?.code === 1008 && /already connected/iu.test(reason)) return "already_connected";
  if (close?.code === 1008 && /session not found|(?:invalid|expired|unknown).*(?:session handle|resumption)|(?:session handle|resumption).*(?:invalid|expired|unknown)/iu.test(reason)) {
    return "session_not_found";
  }
  if (/quota|resource.exhausted|rate.limit|permission|authenticat|api.key/iu.test(reason)
    || [1002, 1003, 1007, 1008, 1009].includes(close?.code ?? 0)) return "terminal";
  return "transient";
}

function isTerminalHandshakeError(event: unknown): boolean {
  const error = event as { message?: string; error?: { message?: string } } | undefined;
  const message = error?.message ?? error?.error?.message ?? "";
  return typeof message === "string" && /unexpected server response: (?:400|401|403|404|429)\b/iu.test(message);
}

function parseGoAwayMs(timeLeft: string | undefined): number | undefined {
  if (typeof timeLeft !== "string" || !/^\d+(?:\.\d{1,9})?s$/u.test(timeLeft)) return undefined;
  return Math.min(Math.ceil(Number(timeLeft.slice(0, -1)) * 1_000), MAX_GO_AWAY_MS);
}
