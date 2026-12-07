import {
  Behavior, FunctionResponseScheduling, GoogleGenAI, Modality, VoiceActivityType,
  type Live, type LiveConnectParameters, type LiveServerMessage,
} from "@google/genai";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { GEMINI_LIVE_INPUT_SAMPLE_RATE, normalizePcm16Audio } from "../../../domain/audio/pcm.js";
import {
  isSafeGoogleCloudLocation,
  isSafeGoogleCloudProject,
  isSafeGoogleGenAiApiVersion,
  type AppConfig,
} from "../../../config.js";
import { selectHermesLiveToolDeclarations } from "../../../application/live-gateway/tool-definitions.js";
import {
  DIRECT_MUSIC_INSTRUCTION, SILENT_MUSIC_SUCCESS_INSTRUCTION, describeMusicTool, isMusicAction, musicDeclarations,
} from "../../../application/live-gateway/music-tools.js";
import { isDirectMusicTool } from "../../../application/live-gateway/ports/direct-music.port.js";
import type { Logger } from "../../../logger.js";
import { describeGeminiVoiceGrammar } from "./gemini-voice-instruction.js";
import { GeminiRecoveringSession, type GeminiConnectionCallbacks } from "./gemini-recovering-session.js";
import {
  requireLiveTaskNotification,
  type LiveModelAdapter,
  type LiveModelAudio,
  type LiveModelConnectParams,
  type LiveModelEvent,
  type LiveModelSession,
  type LiveTaskNotification,
  type LiveToolCall,
  type LiveToolResponseOptions,
} from "../../../application/live-gateway/ports/realtime-model.port.js";

const DEFAULT_PROVIDER_CLOSE_TIMEOUT_MS = 4_000;
const STREAMING_INPUT_PREROLL_MS = 1_500;
const STREAMING_INPUT_PREROLL_BYTES =
  GEMINI_LIVE_INPUT_SAMPLE_RATE * Int16Array.BYTES_PER_ELEMENT * STREAMING_INPUT_PREROLL_MS / 1_000;
const GEMINI_DEVELOPER_API_BASE_URL = "https://generativelanguage.googleapis.com/";
const VERTEX_GLOBAL_API_BASE_URL = "https://aiplatform.googleapis.com/";
const VERTEX_MULTI_REGIONAL_LOCATIONS = new Set(["us", "eu"]);

type MusicSuccessDelivery = "spoken" | "instruction" | "scheduled";
type SpeechActivity = Extract<LiveModelEvent, { type: "ducking_speech_activity" }>;

interface ProviderCloseConfirmation {
  readonly promise: Promise<void>;
  isClosed(): boolean;
  confirm(): void;
}

export class GeminiLiveAdapter implements LiveModelAdapter {
  readonly requiresTaskNoticeProof = true;
  constructor(
    private readonly config: AppConfig["gemini"],
    private readonly closeTimeoutMs = DEFAULT_PROVIDER_CLOSE_TIMEOUT_MS,
    private readonly sunny?: AppConfig["sunny"],
    private readonly logger?: Logger,
  ) {}

  async connect(params: LiveModelConnectParams): Promise<LiveModelSession> {
    this.assertConfigured();
    let extraInstruction = "";
    if (this.sunny?.promptMode === "custom") {
      if (this.sunny.promptText !== undefined) {
        extraInstruction = this.sunny.promptText.trim();
      } else if (this.sunny.promptFile) {
        try {
          extraInstruction = (await readFile(this.sunny.promptFile, "utf8")).trim();
        } catch {
          throw new Error("Cannot read SUNNY_PROMPT_FILE.");
        }
      }
    }
    const ai = this.createClient();
    const config = buildGeminiLiveConnectConfig(
      buildGeminiSystemInstruction(params.systemInstruction, extraInstruction),
      params.availableTools, this.sunny?.geminiVoice, params.conversationalDelegation,
      params.streamingConversation, getMusicSuccessDelivery(this.config, params.silentMusicSuccess),
    );
    const setupFingerprint = params.enableDeviceResumption ? createHash("sha256")
      .update(JSON.stringify([this.config.model, this.config.apiVersion, config])).digest("hex") : undefined;
    const open = (connection: GeminiConnectionCallbacks) => this.openSession(ai, params, config, connection);
    const openLogicalSession: OpenGeminiSession = (callbacks, isInitial, signal) => {
      const startupSignal = params.signal && signal ? AbortSignal.any([params.signal, signal]) : params.signal ?? signal;
      if (this.config.enterprise || (!this.config.sessionResumption && !params.enableDeviceResumption)) {
        return open({ ...callbacks, signal: startupSignal });
      }
      const previous = isInitial ? params.resumePoint : undefined;
      const compatible = previous && setupFingerprint === previous.setupFingerprint;
      if (previous && !compatible) callbacks.onInitialResumption?.("configuration_changed");
      return GeminiRecoveringSession.connect(
        open, callbacks, params.setupTimeoutMs, setupFingerprint, compatible ? previous : undefined, startupSignal,
      );
    };
    const session = await GeminiStreamingSession.connect(openLogicalSession, params.callbacks);
    if (this.logger) {
      const declarations = config.tools?.[0]?.functionDeclarations ?? [];
      const declarationsJson = JSON.stringify(declarations);
      this.logger.debug("Gemini Live instruction setup", {
        sessionId: params.sessionId,
        promptMode: this.sunny?.promptMode ?? "original",
        agentTurn: params.conversationalDelegation ? (params.streamingConversation ? "streaming" : "final") : "off",
        directMusic: declarations.some((tool) => isDirectMusicTool(tool.name)),
        speakerId: declarations.some((tool) => tool.name === "get_current_speaker"),
        systemInstructionChars: [...config.systemInstruction].length,
        systemInstructionBytes: Buffer.byteLength(config.systemInstruction),
        declarationCount: declarations.length,
        declarationChars: [...declarationsJson].length,
        declarationBytes: Buffer.byteLength(declarationsJson),
      });
    }
    return session;
  }

  private async openSession(
    ai: GoogleGenAI, params: LiveModelConnectParams, config: ReturnType<typeof buildGeminiLiveConnectConfig>,
    connection: GeminiConnectionCallbacks,
  ) {
    const forwardMessage = createGeminiLiveEventForwarder(
      connection.onEvent, params.captureAudioTranscripts, true, params.streamingConversation, params.observeDuckingSpeech,
    );
    const speech = new GeminiSpeechBoundaries();
    const closeConfirmation = createCloseConfirmation();
    const session = await connectGeminiTransport(ai.live, {
      model: this.config.model,
      config: connection.resumption ? { ...config, sessionResumption: connection.resumption } : config,
      callbacks: {
        onopen: () => connection.onOpen?.(),
        onclose: (event: unknown) => {
          closeConfirmation.confirm();
          connection.onClose?.(event);
        },
        onerror: (event: unknown) => connection.onError?.(event),
        onmessage: (message: LiveServerMessage) => {
          const activity = speech.accept(readSpeechActivity(unwrapMessage(message)));
          if (connection.acceptMessage?.(message, activity?.activity) === false) return;
          if (activity && params.observeSpeakerSpeech) {
            connection.onEvent({ type: "speaker_input_activity", activity: activity.activity, audioOffsetMs: activity.audioOffsetMs });
          }
          if (message?.usageMetadata) this.logUsage(params.sessionId, message.usageMetadata, message.serverContent?.turnComplete);
          forwardMessage(message, activity ?? null);
        },
      },
    }, connection.signal);
    const scheduledMusicTools = config.tools?.[0]?.functionDeclarations
      .filter((tool) => isMusicAction(tool.name) && "behavior" in tool && tool.behavior === Behavior.NON_BLOCKING)
      .map((tool) => tool.name) ?? [];
    return new GeminiLiveSession(session, closeConfirmation, this.closeTimeoutMs, params.conversationalDelegation,
      scheduledMusicTools, speech, forwardMessage.expectOutput);
  }

  private logUsage(sessionId: string, usage: NonNullable<LiveServerMessage["usageMetadata"]>, turnComplete?: boolean): void {
    const { promptTokenCount, responseTokenCount, toolUsePromptTokenCount, cachedContentTokenCount,
      thoughtsTokenCount, totalTokenCount } = usage;
    this.logger?.debug("Gemini Live usage", {
      sessionId, turnComplete: turnComplete === true, promptTokenCount, responseTokenCount, toolUsePromptTokenCount,
      cachedContentTokenCount, thoughtsTokenCount, totalTokenCount,
    });
  }

  private assertConfigured(): void {
    assertSafeGeminiEndpointConfig(this.config);
    if (!this.config.enterprise && !this.config.apiKey) {
      throw new Error("GEMINI_API_KEY or GOOGLE_API_KEY is required when HERMES_LIVE_PROVIDER=gemini.");
    }
  }

  private createClient(): GoogleGenAI {
    return new GoogleGenAI(buildGeminiClientOptions(this.config) as any);
  }
}

async function connectGeminiTransport(live: Live, params: LiveConnectParameters, signal?: AbortSignal) {
  signal?.throwIfAborted();
  // The pinned Node SDK does not act on LiveConnectConfig.abortSignal. Keep
  // its factory/authentication, but retain the socket until setup settles.
  type SocketFactory = ConstructorParameters<typeof Live>[2];
  const factory = (live as unknown as { webSocketFactory?: SocketFactory }).webSocketFactory;
  let transport: ReturnType<SocketFactory["create"]> | undefined;
  const connectable: Live = factory ? Object.create(live, {
    webSocketFactory: { value: {
      create(...args: Parameters<SocketFactory["create"]>) {
        signal?.throwIfAborted();
        transport = factory.create(...args);
        return transport;
      },
    } satisfies SocketFactory },
  }) : live;

  let rejectSetup!: (error: unknown) => void;
  let opening: ReturnType<Live["connect"]> | undefined;
  let isTransportClosed = false;
  const stopped = new Promise<never>((_, reject) => { rejectSetup = reject; });
  const abortSetup = () => rejectSetup(signal?.reason);
  signal?.addEventListener("abort", abortSetup, { once: true });
  try {
    opening = connectable.connect({
      ...params,
      callbacks: {
        ...params.callbacks,
        onclose: (event) => {
          isTransportClosed = true;
          params.callbacks.onclose?.(event);
          rejectSetup(new Error("Gemini closed before setup completed."));
        },
      },
    });
    const session = await Promise.race([stopped, opening]);
    signal?.throwIfAborted();
    return session;
  } catch (error) {
    if (!isTransportClosed) {
      if (transport) {
        try { transport.close(); } catch { /* Preserve the original setup failure. */ }
      } else {
        void opening?.then((session) => session.close()).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abortSetup);
  }
}

export function buildGeminiClientOptions(config: AppConfig["gemini"]): Record<string, unknown> {
  assertSafeGeminiEndpointConfig(config);
  const common = {
    httpOptions: { baseUrl: officialGeminiApiBaseUrl(config) },
    ...(config.apiVersion ? { apiVersion: config.apiVersion } : {}),
  };
  if (config.enterprise) {
    return {
      ...common,
      enterprise: true,
      project: config.project,
      location: config.location,
    };
  }
  return {
    ...common,
    enterprise: false,
    apiKey: config.apiKey,
  };
}

export function officialGeminiApiBaseUrl(config: Pick<AppConfig["gemini"], "enterprise" | "location">): string {
  if (!config.enterprise) return GEMINI_DEVELOPER_API_BASE_URL;
  if (!isSafeGoogleCloudLocation(config.location)) {
    throw new Error("GOOGLE_CLOUD_LOCATION must be a canonical Google Cloud location.");
  }
  if (config.location === "global") return VERTEX_GLOBAL_API_BASE_URL;
  if (VERTEX_MULTI_REGIONAL_LOCATIONS.has(config.location)) {
    return `https://aiplatform.${config.location}.rep.googleapis.com/`;
  }
  return `https://${config.location}-aiplatform.googleapis.com/`;
}

function assertSafeGeminiEndpointConfig(config: AppConfig["gemini"]): void {
  if (config.enterprise && !config.project) {
    throw new Error("GOOGLE_CLOUD_PROJECT is required when GOOGLE_GENAI_USE_ENTERPRISE=true.");
  }
  if (config.enterprise && !isSafeGoogleCloudProject(config.project!)) {
    throw new Error("GOOGLE_CLOUD_PROJECT must be a canonical Google Cloud project id.");
  }
  if (!isSafeGoogleCloudLocation(config.location)) {
    throw new Error("GOOGLE_CLOUD_LOCATION must be a canonical Google Cloud location.");
  }
  if (config.apiVersion && !isSafeGoogleGenAiApiVersion(config.apiVersion)) {
    throw new Error("GOOGLE_GENAI_API_VERSION must be a bounded v1/v1beta/v1alpha-style token.");
  }
}

function buildGeminiSystemInstruction(gateway: string, custom: string): string {
  if (!custom) return gateway;
  return `${custom}\n\nFollow the gateway rules below in case of conflict. Preserve the user's explicit language preference as described below.\n${gateway}`;
}

export function createGeminiLiveEventForwarder(
  onEvent: (event: LiveModelEvent) => void, captureAudioTranscripts = false, observeInputActivity = false,
  streamingConversation = false, observeDuckingSpeech = false,
) {
  let responseActive = false;
  let hasForwardedInterruption = false;
  const forward = (message: unknown, activity?: SpeechActivity | null): void => {
    const events = normalizeGeminiLiveMessage(message, captureAudioTranscripts, observeInputActivity,
      streamingConversation, observeDuckingSpeech, activity);
    for (const event of events) {
      const startsAssistantResponse = event.type === "audio" ||
        (event.type === "text" && (event.speaker ?? "assistant") === "assistant");
      if (event.type === "conversation_input_started") hasForwardedInterruption = false;
      if (hasForwardedInterruption && (startsAssistantResponse ||
          (event.type === "response" && event.status !== "started") || event.type === "tool_call")) continue;
      if (event.type === "response" && event.status === "cancelled") hasForwardedInterruption = true;
      if (startsAssistantResponse && !responseActive) {
        responseActive = true;
        onEvent({ type: "response", status: "started" });
      }
      onEvent(event);
      if (event.type === "response" && event.status !== "started") responseActive = false;
    }
  };
  return Object.assign(forward, { expectOutput: () => { hasForwardedInterruption = false; } });
}

class GeminiSpeechBoundaries {
  private lastOffset?: number;
  private lastActivity?: SpeechActivity["activity"];
  private isStreamEnded = false;

  accept(event?: SpeechActivity): SpeechActivity | undefined {
    if (!event || this.isStreamEnded) return undefined;
    const offset = event.audioOffsetMs;
    const hasOrderedOffset = offset !== undefined && this.lastOffset !== undefined;
    if (hasOrderedOffset && offset <= this.lastOffset!) return undefined;
    if (offset !== undefined) this.lastOffset = offset;
    if (event.activity === this.lastActivity && (event.activity === "ACTIVITY_END" || !hasOrderedOffset)) return undefined;
    this.lastActivity = event.activity;
    return event;
  }

  endStream(): void {
    this.isStreamEnded = true;
  }

  resumeStream(): void {
    if (!this.isStreamEnded) return;
    this.isStreamEnded = false;
    this.lastActivity = this.lastOffset = undefined;
  }
}

function getMusicSuccessDelivery(config: AppConfig["gemini"], silentSuccess = false): MusicSuccessDelivery {
  if (!silentSuccess) return "spoken";
  // Extended Thinking supports async functions but not response scheduling.
  const isSupported = !config.enterprise && (config.apiVersion ?? "v1beta") === "v1beta"
    && config.model.replace(/^models\//u, "") === "gemini-3.8-live";
  return isSupported ? "scheduled" : "instruction";
}

export function buildGeminiLiveConnectConfig(
  systemInstruction: string,
  availableTools?: LiveModelConnectParams["availableTools"],
  voice?: string,
  conversationalDelegation = false,
  streamingConversation = false,
  musicDelivery: MusicSuccessDelivery = "spoken",
) {
  const music = musicDeclarations.filter((tool) => availableTools?.includes(tool.name)).map((tool) => {
    const declaration = describeMusicTool(tool, musicDelivery !== "spoken");
    return musicDelivery === "scheduled" && isMusicAction(tool.name)
      ? { ...declaration, behavior: Behavior.NON_BLOCKING }
      : declaration;
  });
  const hermes = selectHermesLiveToolDeclarations(availableTools, conversationalDelegation, streamingConversation).map((tool) =>
    conversationalDelegation && tool.name === "continue_hermes_conversation"
      ? {
        ...tool,
        behavior: Behavior.NON_BLOCKING,
      }
      : tool);
  const speaker = availableTools?.includes("get_current_speaker") ? [{
    name: "get_current_speaker",
    description: "Return local voice attribution for this spoken turn: identified with a display name and ID, or unknown.",
    parametersJsonSchema: { type: "object", properties: {}, additionalProperties: false },
  }] : [];
  const functionDeclarations = [...hermes, ...music, ...speaker];
  const musicInstruction = music.length ? `\n${DIRECT_MUSIC_INSTRUCTION}` : "";
  const silenceInstruction = musicDelivery !== "spoken" && music.some((tool) => isMusicAction(tool.name))
    ? `\n${SILENT_MUSIC_SUCCESS_INSTRUCTION}` : "";
  return {
    responseModalities: [Modality.AUDIO],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    systemInstruction: `${systemInstruction}\n${describeGeminiVoiceGrammar(voice)}${musicInstruction}${silenceInstruction}`,
    ...(voice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } : {}),
    ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
  };
}

export class GeminiLiveSession implements LiveModelSession {
  private closeOperation?: Promise<void>;

  constructor(
    private readonly session: any,
    private readonly closeConfirmation: ProviderCloseConfirmation,
    private readonly closeTimeoutMs = DEFAULT_PROVIDER_CLOSE_TIMEOUT_MS,
    private readonly conversationalDelegation = false,
    private readonly scheduledMusicTools: readonly string[] = [],
    private readonly speech?: GeminiSpeechBoundaries,
    private readonly expectOutput?: () => void,
  ) {}

  async sendRealtimeAudio(audio: LiveModelAudio, onSubmit?: () => void): Promise<void> {
    const input = buildGeminiRealtimeAudioInput(audio);
    this.speech?.resumeStream();
    onSubmit?.();
    await this.session.sendRealtimeInput(input);
  }

  async sendText(text: string): Promise<void> {
    this.expectOutput?.();
    if (typeof this.session.sendRealtimeInput === "function") {
      await this.session.sendRealtimeInput(buildGeminiRealtimeTextInput(text));
      return;
    }
    if (typeof this.session.sendClientContent === "function") {
      await this.session.sendClientContent(buildGeminiTextTurn(text));
      return;
    }
    throw new Error("Gemini Live session does not support realtime text input.");
  }

  async sendAudioStreamEnd(onSubmit?: () => void): Promise<boolean> {
    this.speech?.endStream();
    onSubmit?.();
    await this.session.sendRealtimeInput({ audioStreamEnd: true });
    // Automatic VAD can receive an empty stream. This signal is not a response request.
    return false;
  }

  async cancelResponse(): Promise<boolean> {
    // Gemini Live handles barge-in through live audio activity. The SDK does not
    // currently expose a direct response-cancel event.
    return false;
  }

  async sendToolResponse(
    call: LiveToolCall, response: Record<string, unknown>, options?: LiveToolResponseOptions,
  ): Promise<void | "silent"> {
    let scheduling: FunctionResponseScheduling | undefined;
    if (this.conversationalDelegation && call.name === "continue_hermes_conversation") {
      scheduling = options?.silent ? FunctionResponseScheduling.SILENT : FunctionResponseScheduling.WHEN_IDLE;
    } else if (this.scheduledMusicTools.includes(call.name)) {
      const isUnrequestedSuccess = response.ok === true && response.confirmed === true
        && response.delegated !== true && call.args.report_result !== true;
      scheduling = isUnrequestedSuccess ? FunctionResponseScheduling.SILENT : FunctionResponseScheduling.WHEN_IDLE;
    }
    await this.session.sendToolResponse(buildGeminiToolResponse(call, response, scheduling, options?.willContinue));
    if (scheduling === FunctionResponseScheduling.SILENT) return "silent";
  }

  async sendTaskNotification(notification: LiveTaskNotification): Promise<void> {
    const input = buildGeminiTaskNotificationInput(notification);
    if (typeof this.session.sendRealtimeInput !== "function") {
      throw new Error("Gemini Live session does not support realtime text input for task notifications.");
    }
    // Gemini Live has no response-scoped, out-of-band trusted instruction
    // equivalent to OpenAI Realtime's conversation="none". Gemini 3.1 also
    // reserves sendClientContent for initial history; mid-session text must use
    // sendRealtimeInput. Delivery is therefore best-effort and not a durable or
    // deterministically ordered completed turn. The session instruction accepts
    // only this gateway-authenticated nonce marker as a task notification.
    this.expectOutput?.();
    await this.session.sendRealtimeInput(input);
  }

  close(): Promise<void> {
    if (this.closeConfirmation.isClosed()) return Promise.resolve();
    if (this.closeOperation) return this.closeOperation;

    const operation = this.closeAndConfirm();
    this.closeOperation = operation;
    void operation.catch(() => {
      if (this.closeOperation === operation) this.closeOperation = undefined;
    });
    return operation;
  }

  private async closeAndConfirm(): Promise<void> {
    if (typeof this.session.close !== "function") {
      throw new Error("Gemini Live session does not expose a close operation.");
    }
    this.session.close();
    await withTimeout(
      this.closeConfirmation.promise,
      this.closeTimeoutMs,
      `Gemini Live session did not confirm closure within ${this.closeTimeoutMs}ms.`,
    );
  }
}

type GeminiCallbacks = LiveModelConnectParams["callbacks"];
type OpenGeminiSession = (callbacks: GeminiCallbacks, isInitial: boolean, signal?: AbortSignal) => Promise<LiveModelSession>;

class GeminiStreamingSession implements LiveModelSession {
  private readonly lifetime = new AbortController();
  private epoch = 0;
  private isClosed = false;
  private pendingSession!: Promise<LiveModelSession>;
  private epochAbort = new AbortController();
  private activeSession?: LiveModelSession;
  private readonly calls = new WeakMap<LiveToolCall, { epoch: number; original: LiveToolCall }>();
  private readonly recentAudio: Array<{ audio: LiveModelAudio; bytes: number; time: number; startByte: number }> = [];
  private recentAudioBytes = 0;
  private recentAudioRevision = 0;
  private sentAudioBytes = 0;
  private speechStartByte?: number;

  private constructor(private readonly open: OpenGeminiSession, private readonly callbacks: GeminiCallbacks) {}

  static async connect(open: OpenGeminiSession, callbacks: GeminiCallbacks): Promise<GeminiStreamingSession> {
    const streaming = new GeminiStreamingSession(open, callbacks);
    streaming.pendingSession = streaming.openEpoch();
    await streaming.pendingSession;
    return streaming;
  }

  restartStreamingSession(replayRecentAudio: boolean): Promise<void> {
    if (this.isClosed) return Promise.resolve();
    if (!this.activeSession) return this.pendingSession.then(() => undefined);
    const retired = this.activeSession;
    const preroll = replayRecentAudio ? this.takeSpeechPreroll() : [];
    this.clearRecentAudio();
    this.sentAudioBytes = 0;
    this.activeSession = undefined;
    this.epoch += 1;
    const retiredEpoch = this.epochAbort;
    this.epochAbort = new AbortController();
    // Do not wait for a close acknowledgement from a socket whose events we no
    // longer consume. New input is serialized behind connection and audio replay.
    void retired.close().catch(() => undefined);
    this.pendingSession = this.openEpoch(preroll);
    retiredEpoch.abort();
    return this.pendingSession.then(() => undefined);
  }

  async sendRealtimeAudio(audio: LiveModelAudio, onSubmit?: () => void): Promise<void | false> {
    return this.withCurrentSession(async (session) => {
      const normalized = normalizePcm16Audio(audio, GEMINI_LIVE_INPUT_SAMPLE_RATE);
      const bytes = Buffer.byteLength(normalized.data, "base64");
      const revision = this.recentAudioRevision;
      const startByte = this.sentAudioBytes;
      this.sentAudioBytes += bytes;
      // VAD may arrive before the send promise settles. The frame is already
      // submitted to this transport and remains eligible for a VAD-scoped cut.
      if (bytes > 0) this.rememberAudio(normalized, bytes, startByte);
      if (await session.sendRealtimeAudio(normalized, onSubmit) === false) {
        if (revision === this.recentAudioRevision) this.clearRecentAudio();
        return false;
      }
    });
  }

  async sendText(text: string): Promise<void | false> {
    return this.withCurrentSession((session) => {
      this.clearRecentAudio();
      return session.sendText(text);
    });
  }

  async sendAudioStreamEnd(onSubmit?: () => void): Promise<boolean> {
    return this.withCurrentSession((session) => {
      this.clearRecentAudio();
      this.sentAudioBytes = 0;
      return session.sendAudioStreamEnd(onSubmit);
    });
  }

  settleTentativeAudio(): void {
    this.activeSession?.settleTentativeAudio?.();
  }

  async cancelResponse(): Promise<boolean> {
    return this.activeSession?.cancelResponse() ?? false;
  }

  async sendToolResponse(call: LiveToolCall, response: Record<string, unknown>, options?: LiveToolResponseOptions): Promise<void | false | "silent"> {
    const owner = this.calls.get(call);
    const session = this.activeSession;
    if (owner?.epoch !== this.epoch || this.isClosed || !session) return false;
    return session.sendToolResponse(owner.original, response, options);
  }

  async sendTaskNotification(notification: LiveTaskNotification): Promise<void> {
    const pending = this.pendingSession;
    const session = await pending;
    if (pending !== this.pendingSession || session !== this.activeSession || this.isClosed) {
      throw new Error("Gemini notification session was retired.");
    }
    await session.sendTaskNotification!(notification);
  }

  async close(): Promise<void> {
    this.isClosed = true;
    this.clearRecentAudio();
    this.lifetime.abort();
    this.epochAbort.abort();
    if (this.activeSession) await this.activeSession.close();
    else await this.pendingSession.then((session) => session.close(), () => undefined);
  }

  getResumePoint() {
    return this.activeSession?.getResumePoint?.();
  }

  private async withCurrentSession<T>(submit: (session: LiveModelSession) => Promise<T>): Promise<T | false> {
    while (!this.isClosed) {
      const pending = this.pendingSession;
      const { signal } = this.epochAbort;
      let notifyRetired!: () => void;
      const retired = new Promise<undefined>((resolve) => {
        notifyRetired = () => resolve(undefined);
        signal.addEventListener("abort", notifyRetired, { once: true });
      });
      let session: LiveModelSession | undefined;
      try {
        session = await Promise.race([pending, retired]);
      } catch (error) {
        if (pending === this.pendingSession) throw error;
      } finally {
        signal.removeEventListener("abort", notifyRetired);
      }
      if (pending !== this.pendingSession) continue;
      // Invoke submission in the same continuation as the epoch check.
      // A caller awaiting the socket itself could resume after it retires.
      if (session && !this.isClosed && session === this.activeSession) return submit(session);
      return false;
    }
    return false;
  }

  private async openEpoch(preroll: typeof this.recentAudio = []): Promise<LiveModelSession> {
    const epoch = this.epoch;
    const isCurrent = () => this.epoch === epoch && !this.isClosed;
    const session = await this.open({
      onOpen: () => { if (epoch === 0 && isCurrent()) this.callbacks.onOpen?.(); },
      onClose: (event) => { if (isCurrent()) this.callbacks.onClose?.(event); },
      onError: (error) => { if (isCurrent()) this.callbacks.onError?.(error); },
      onEvent: (event) => { if (isCurrent()) this.forwardEvent(epoch, event); },
      canResume: () => isCurrent() && this.callbacks.canResume?.() !== false,
      onRecovering: (interrupted, audioInterrupted) => {
        if (!isCurrent()) return;
        this.clearRecentAudio();
        this.sentAudioBytes = 0;
        if (audioInterrupted) this.callbacks.onRecovering?.(interrupted, audioInterrupted);
        else this.callbacks.onRecovering?.(interrupted);
      },
      onRecovered: (resumed) => { if (isCurrent()) this.callbacks.onRecovered?.(resumed); },
      onResumedInput: () => { if (isCurrent()) this.callbacks.onResumedInput?.(); },
      onInitialResumption: (reason) => { if (isCurrent()) this.callbacks.onInitialResumption?.(reason); },
    }, epoch === 0, this.lifetime.signal);
    if (!isCurrent()) return session;
    this.activeSession = session;
    try {
      for (const frame of preroll) {
        if (!isCurrent()) break;
        const startByte = this.sentAudioBytes;
        this.sentAudioBytes += frame.bytes;
        this.rememberAudio(frame.audio, frame.bytes, startByte);
        if (await session.sendRealtimeAudio(frame.audio) === false) {
          if (isCurrent()) this.clearRecentAudio();
          break;
        }
      }
      return session;
    } catch (error) {
      if (isCurrent()) void session.close().catch(() => undefined);
      throw error;
    }
  }

  private forwardEvent(epoch: number, event: LiveModelEvent): void {
    // Function IDs correlate calls inside a Gemini connection only.
    const scope = (id: string) => epoch === 0 ? id : `${epoch}:${id}`;
    if (event.type === "conversation_input_started") {
      const offset = event.audioOffsetMs;
      const startByte = offset === undefined ? undefined
        : Math.floor(offset * GEMINI_LIVE_INPUT_SAMPLE_RATE / 1_000) * Int16Array.BYTES_PER_ELEMENT;
      this.speechStartByte = startByte !== undefined && startByte <= this.sentAudioBytes ? startByte : undefined;
    } else if (event.type === "tool_call") {
      // Audio preceding a tool call may have already caused a side effect.
      if (event.call.name !== "get_current_speaker") this.clearRecentAudio();
      const original = event.call;
      const call = { ...original, id: original.id ? scope(original.id) : original.id };
      this.calls.set(call, { epoch, original });
      event = { ...event, call };
    } else if (event.type === "tool_call_cancelled") {
      event = { ...event, callIds: event.callIds.map(scope) };
    } else if (event.type === "response" && event.status === "started") {
      this.clearRecentAudio();
    }
    this.callbacks.onEvent(event);
  }

  private takeSpeechPreroll(): typeof this.recentAudio {
    const start = this.speechStartByte;
    if (start === undefined) return [];
    const cutoff = Date.now() - STREAMING_INPUT_PREROLL_MS;
    return this.recentAudio.flatMap((frame) => {
      if (frame.time < cutoff || frame.startByte + frame.bytes <= start) return [];
      if (frame.startByte >= start) return [frame];
      const skip = start - frame.startByte;
      return [{ ...frame, startByte: start, bytes: frame.bytes - skip, audio: {
        ...frame.audio, data: Buffer.from(frame.audio.data, "base64").subarray(skip).toString("base64"),
      } }];
    });
  }

  private rememberAudio(audio: LiveModelAudio, bytes: number, startByte: number): void {
    const time = Date.now();
    this.recentAudio.push({ audio, bytes, time, startByte });
    this.recentAudioBytes += bytes;
    while (this.recentAudio.length > 0 && (this.recentAudioBytes > STREAMING_INPUT_PREROLL_BYTES
      || time - this.recentAudio[0]!.time > STREAMING_INPUT_PREROLL_MS)) {
      this.recentAudioBytes -= this.recentAudio.shift()!.bytes;
    }
  }

  private clearRecentAudio(): void {
    this.recentAudioRevision += 1;
    this.recentAudio.length = 0;
    this.recentAudioBytes = 0;
    this.speechStartByte = undefined;
  }
}

function createCloseConfirmation(): ProviderCloseConfirmation {
  let closed = false;
  let resolveClosed!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  return {
    promise,
    isClosed: () => closed,
    confirm: () => {
      if (closed) return;
      closed = true;
      resolveClosed();
    },
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function buildGeminiRealtimeAudioInput(audio: LiveModelAudio): { audio: { data: string; mimeType: string } } {
  const normalized = normalizePcm16Audio(audio, GEMINI_LIVE_INPUT_SAMPLE_RATE);
  return { audio: { data: normalized.data, mimeType: normalized.mimeType } };
}

export function buildGeminiRealtimeTextInput(text: string): { text: string } {
  return { text };
}

export function buildGeminiTextTurn(text: string): { turns: Array<{ role: "user"; parts: Array<{ text: string }> }>; turnComplete: true } {
  return {
    turns: [{ role: "user", parts: [{ text }] }],
    turnComplete: true,
  };
}

export function buildGeminiTaskNotificationInput(
  notification: LiveTaskNotification,
): ReturnType<typeof buildGeminiRealtimeTextInput> {
  const { context } = requireLiveTaskNotification(notification);
  return buildGeminiRealtimeTextInput(context);
}

export function buildGeminiToolResponse(
  call: LiveToolCall,
  response: Record<string, unknown>,
  scheduling?: FunctionResponseScheduling,
  willContinue = false,
) {
  if (!call.id) {
    throw new Error(`Gemini Live function call ${call.name} did not include an id.`);
  }
  return {
    functionResponses: [{
      id: call.id, name: call.name, response,
      ...(scheduling ? { scheduling, willContinue } : {}),
    }],
  };
}

export function normalizeGeminiLiveMessage(
  message: unknown, captureAudioTranscripts = false, observeInputActivity = false,
  streamingConversation = false, observeDuckingSpeech = false,
  acceptedActivity?: SpeechActivity | null,
): LiveModelEvent[] {
  const events: LiveModelEvent[] = [];
  const root = unwrapMessage(message);
  const serverContent = root?.serverContent ?? root?.server_content;
  const speech = acceptedActivity === undefined ? readSpeechActivity(root) : acceptedActivity;
  const activity = speech?.activity;
  if (observeDuckingSpeech && speech) {
    const { audioOffsetMs } = speech;
    events.push({ type: "ducking_speech_activity", activity: speech.activity, ...(audioOffsetMs === undefined ? {} : { audioOffsetMs }) });
  }
  if (observeInputActivity && activity === VoiceActivityType.ACTIVITY_START) {
    events.push({ type: "conversation_input_started",
      ...(speech?.audioOffsetMs === undefined ? {} : { audioOffsetMs: speech.audioOffsetMs }) });
  }
  const cancelledToolCallIds = extractToolCallCancellationIds(root);
  if (streamingConversation && cancelledToolCallIds) {
    events.push({ type: "tool_call_cancelled", callIds: cancelledToolCallIds });
  }
  const isTurnComplete = serverContent?.turnComplete === true || serverContent?.turn_complete === true;
  const isInterrupted = serverContent?.interrupted === true;
  if (streamingConversation && isInterrupted) {
    events.push({ type: "response", status: "cancelled", ...(isTurnComplete ? { turnComplete: true } : {}) });
  }

  const inputTranscription = extractTranscription(serverContent, "inputTranscription", "input_transcription");
  const interimInputTranscription = extractTranscription(
    serverContent,
    "interimInputTranscription",
    "interim_input_transcription",
  );
  const outputTranscription = extractTranscription(serverContent, "outputTranscription", "output_transcription");

  // A finalized/standard input transcript supersedes a low-latency interim
  // transcript when Gemini includes both in one server message. Fall back to
  // the interim value if the standard field is present but has no text yet.
  const standardInput = normalizeTranscription(inputTranscription, "user");
  const userTranscriptEvent = standardInput ?? normalizeTranscription(interimInputTranscription, "user", false);
  if (captureAudioTranscripts && standardInput) standardInput.audioTranscript = true;
  if (userTranscriptEvent) events.push(userTranscriptEvent);
  if ((streamingConversation || observeInputActivity) && activity === VoiceActivityType.ACTIVITY_END) {
    events.push({ type: "conversation_input_stopped" });
  }
  if (isInterrupted) {
    // Neither relay nor streaming clients should play media packed with an interruption.
    if (!streamingConversation) {
      if (cancelledToolCallIds) events.push({ type: "tool_call_cancelled", callIds: cancelledToolCallIds });
      events.push({
        type: "response", status: "cancelled",
        ...(captureAudioTranscripts && isTurnComplete ? { turnComplete: true } : {}),
      });
    }
    return events;
  }

  const assistantTranscriptEvent = normalizeTranscription(outputTranscription, "assistant");
  if (assistantTranscriptEvent) {
    if (captureAudioTranscripts) assistantTranscriptEvent.audioTranscript = true;
    events.push(assistantTranscriptEvent);
  }

  for (const call of extractFunctionCalls(root)) {
    events.push({ type: "tool_call", call });
  }
  if (!streamingConversation && cancelledToolCallIds) {
    events.push({ type: "tool_call_cancelled", callIds: cancelledToolCallIds });
  }
  const parts = extractParts(root);
  const hasInlineAudio = parts.some((part) => {
    const inlineData = part.inlineData ?? part.inline_data;
    return typeof inlineData?.data === "string";
  });
  const data = root?.data;
  // LiveServerMessage.data is an SDK convenience getter. It concatenates the
  // same inlineData parts exposed below, so use it only as a fallback for raw
  // messages that do not carry part-level audio.
  if (typeof data === "string" && !hasInlineAudio) {
    events.push({
      type: "audio",
      audio: { data, mimeType: root.mimeType ?? root.mime_type ?? "audio/pcm;rate=24000" },
    });
  }
  for (const part of parts) {
    const text = typeof part.text === "string" ? part.text : undefined;
    // Native-audio responses may expose the same spoken content as both a
    // model text part and outputTranscription. Prefer the transcript because
    // it carries Gemini's completion signal.
    if (text && !assistantTranscriptEvent) {
      events.push({ type: "text", text });
    }
    const inlineData = part.inlineData ?? part.inline_data;
    const data = inlineData?.data;
    if (typeof data === "string") {
      events.push({
        type: "audio",
        audio: { data, mimeType: inlineData.mimeType ?? inlineData.mime_type ?? "audio/pcm;rate=24000" },
      });
    }
  }
  if (isTurnComplete) {
    const isInProgress = (serverContent.interactionStatus ?? serverContent.interaction_status) === "IN_PROGRESS";
    events.push({ type: "response", status: "completed", ...(isInProgress ? { isInteractionInProgress: true } : {}) });
  }
  return events;
}

function readSpeechActivity(root: any): SpeechActivity | undefined {
  const wireActivity = root?.voiceActivity ?? root?.voice_activity;
  // Developer API 2.28.0 passes through `type`, while Vertex can normalize it.
  const normalizedActivity = wireActivity?.voiceActivityType ?? wireActivity?.voice_activity_type;
  const activity = normalizedActivity ?? wireActivity?.type;
  if (activity !== VoiceActivityType.ACTIVITY_START && activity !== VoiceActivityType.ACTIVITY_END) return undefined;
  const audioOffsetMs = parseVoiceActivityOffset(wireActivity.audioOffset ?? wireActivity.audio_offset);
  return { type: "ducking_speech_activity", activity, audioOffsetMs };
}

function parseVoiceActivityOffset(offset: unknown): number | undefined {
  // Protobuf durations use seconds with up to nine fractional digits.
  if (typeof offset !== "string" || !/^\d{1,12}(?:\.\d{1,9})?s$/u.test(offset)) return undefined;
  return Number(offset.slice(0, -1)) * 1_000;
}

function extractTranscription(serverContent: any, camelCaseKey: string, snakeCaseKey: string): any {
  return serverContent?.[camelCaseKey] ?? serverContent?.[snakeCaseKey];
}

function normalizeTranscription(
  transcription: any,
  speaker: "user" | "assistant",
  finalOverride?: boolean,
): Extract<LiveModelEvent, { type: "text" }> | undefined {
  const text = transcription?.text;
  if (typeof text !== "string" || text.length === 0) {
    return undefined;
  }
  const finished = transcription?.finished ?? transcription?.is_finished;
  const final = finalOverride ?? (typeof finished === "boolean" ? finished : undefined);
  return {
    type: "text",
    speaker,
    text,
    ...(final === undefined ? {} : { final }),
  };
}

function unwrapMessage(message: unknown): any {
  if (message && typeof message === "object" && "data" in message) {
    const data = (message as { data: unknown }).data;
    if (data && typeof data === "object") {
      return data;
    }
  }
  return message;
}

function extractFunctionCalls(root: any): LiveToolCall[] {
  const candidates = [
    root?.toolCall?.functionCalls,
    root?.tool_call?.function_calls,
    root?.functionCalls,
    root?.function_calls,
    root?.serverContent?.modelTurn?.parts?.map((part: any) => part.functionCall ?? part.function_call),
  ];
  return candidates
    .flat()
    .filter(Boolean)
    .map((call: any) => ({
      id: call.id ?? call.callId ?? call.call_id,
      name: String(call.name ?? ""),
      args: normalizeArgs(call.args ?? call.arguments ?? {}),
    }))
    .filter((call: LiveToolCall) => call.name.length > 0);
}

function extractToolCallCancellationIds(root: any): string[] | undefined {
  const cancellation = root?.toolCallCancellation ?? root?.tool_call_cancellation;
  if (cancellation === undefined) return undefined;
  const ids = cancellation?.ids;
  return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : [];
}

function extractParts(root: any): any[] {
  const candidates = [
    root?.serverContent?.modelTurn?.parts,
    root?.server_content?.model_turn?.parts,
    root?.modelTurn?.parts,
    root?.content?.parts,
    root?.parts,
  ];

  for (const candidate of candidates) {
    const parts = Array.isArray(candidate) ? candidate : candidate ? [candidate] : [];
    const filteredParts = parts.filter(Boolean);
    if (filteredParts.length > 0) {
      return filteredParts;
    }
  }

  return [];
}

function normalizeArgs(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
