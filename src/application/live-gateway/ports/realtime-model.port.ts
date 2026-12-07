import type { RealtimeResponseTruncation } from "../../../domain/protocol/client-protocol.js";
import type { DirectMusicTool } from "./direct-music.port.js";

export interface LiveToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export type HermesLiveToolName =
  | "continue_hermes_conversation"
  | "get_agent_turn_status"
  | "get_current_speaker"
  | "start_background_task"
  | "list_background_tasks"
  | "get_background_task"
  | "follow_up_background_task"
  | "stop_background_task"
  | "pause_voice_input";

export type LiveToolName = HermesLiveToolName | DirectMusicTool;

export interface LiveModelAudio {
  data: string;
  mimeType: string;
  itemId?: string;
  contentIndex?: number;
}

export interface LiveTaskNotification {
  /** Gateway-built marker with only generic safe copy. Never include a raw task title, output, or error. */
  context: string;
  /** Short, already-sanitized generic sentence that may be spoken to the user. */
  announcement: string;
}

export const MAX_LIVE_TASK_NOTIFICATION_CONTEXT_CHARS = 1_000;
export const MAX_LIVE_TASK_NOTIFICATION_ANNOUNCEMENT_CHARS = 500;

export function requireLiveTaskNotification(value: unknown): LiveTaskNotification {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Task notification is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  return {
    context: requireTaskNotificationText(
      candidate.context,
      MAX_LIVE_TASK_NOTIFICATION_CONTEXT_CHARS,
      "context",
    ),
    announcement: requireTaskNotificationText(
      candidate.announcement,
      MAX_LIVE_TASK_NOTIFICATION_ANNOUNCEMENT_CHARS,
      "announcement",
    ),
  };
}

function requireTaskNotificationText(value: unknown, maximumChars: number, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumChars ||
    value.trim().length === 0 ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    throw new Error(`Task notification ${field} is invalid.`);
  }
  return value;
}

export type LiveModelEvent =
  | { type: "audio"; audio: LiveModelAudio }
  | { type: "text"; text: string; speaker?: "user" | "assistant" | "system"; final?: boolean; audioTranscript?: true }
  | {
      type: "response";
      status: "started" | "completed" | "cancelled" | "failed";
      responseId?: string;
      scope?: "conversation" | "task_notification";
      error?: string;
      turnComplete?: true;
      isInteractionInProgress?: true;
    }
  | { type: "tool_call"; call: LiveToolCall; inherited?: true }
  | { type: "tool_call_cancelled"; callIds: string[] }
  | { type: "conversation_input_started"; audioOffsetMs?: number }
  | { type: "conversation_input_stopped" }
  | { type: "speaker_input_activity"; activity: "ACTIVITY_START" | "ACTIVITY_END"; audioOffsetMs?: number }
  | { type: "ducking_speech_activity"; activity: "ACTIVITY_START" | "ACTIVITY_END"; audioOffsetMs?: number }
  | { type: "input_speech_started"; provider: "openai" | "local"; itemId?: string; audioStartMs?: number }
  | { type: "input_speech_stopped"; provider: "openai" | "local"; itemId?: string; audioEndMs?: number };

export interface LiveModelCallbacks {
  onEvent(event: LiveModelEvent): void;
  onOpen?(): void;
  onClose?(event?: unknown): void;
  onError?(error: unknown): void;
  canResume?(): boolean;
  onRecovering?(interrupted: boolean, audioInterrupted?: true): void;
  onRecovered?(resumed: boolean): void;
  onResumedInput?(): void;
  onInitialResumption?(reason: "restored" | "configuration_changed" | "provider_rejected" | "unavailable"): void;
}

/** Internal provider state. Never put this checkpoint on the client wire. */
export interface LiveModelResumePoint {
  handle: string;
  namespace: number;
  knownCalls: readonly string[];
  setupFingerprint: string;
  /** Resumed conversation saw no new input or output; keep its original local retention deadline. */
  isUnchanged?: true;
}

export interface LiveToolResponseOptions {
  silent?: true;
  willContinue?: true;
}

export interface LiveModelSession {
  /** False means input was dropped during provider recovery and will not be replayed. */
  sendRealtimeAudio(audio: LiveModelAudio, onSubmit?: () => void): Promise<void | false>;
  sendText(text: string): Promise<void | false>;
  /** Returns true when this call starts or schedules a provider response. */
  sendAudioStreamEnd(onSubmit?: () => void): Promise<boolean>;
  settleTentativeAudio?(): void;
  cancelResponse(reason?: string, truncate?: RealtimeResponseTruncation): Promise<boolean>;
  /** Retire the uncorrelatable output stream before accepting replacement input. */
  restartStreamingSession?(replayRecentAudio: boolean): Promise<void>;
  /** Returns false when the provider connection that owned the call has retired. */
  sendToolResponse(call: LiveToolCall, response: Record<string, unknown>, options?: LiveToolResponseOptions): Promise<void | false | "silent">;
  sendTaskNotification?(notification: LiveTaskNotification): Promise<void>;
  getResumePoint?(): LiveModelResumePoint | undefined;
  close(): Promise<void>;
}

export interface LiveModelConnectParams {
  sessionId: string;
  captureAudioTranscripts?: boolean;
  conversationalDelegation?: boolean;
  streamingConversation?: boolean;
  observeDuckingSpeech?: boolean;
  observeSpeakerSpeech?: boolean;
  resumePoint?: LiveModelResumePoint;
  enableDeviceResumption?: boolean;
  silentMusicSuccess?: boolean;
  setupTimeoutMs?: number;
  signal?: AbortSignal;
  systemInstruction: string;
  /** Only tools that can succeed for this negotiated client/session. */
  availableTools?: readonly LiveToolName[];
  safetyIdentifier?: string;
  callbacks: LiveModelCallbacks;
}

export interface LiveModelAdapter {
  /** Gemini notices are realtime inputs; require the exact notice ID back before counting audio. */
  readonly requiresTaskNoticeProof?: true;
  connect(params: LiveModelConnectParams): Promise<LiveModelSession>;
}
