import type { LiveModelEvent } from "./ports/realtime-model.port.js";

const MAX_MESSAGES = 512;
const MAX_TEXT_CHARS = 256_000;
const MAX_UTTERANCE_CHARS = 20_000;
const TRANSCRIPT_SETTLE_MS = 350;

export interface VoiceHistoryMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

export interface VoiceHistoryCapture {
  accept(event: LiveModelEvent): void;
  interrupt(): void;
  suppressNotification(): void;
  finish(): Promise<void>;
}

export class VoiceTranscript {
  private user = "";
  private assistant = "";
  private isAssistantSuppressed = false;
  private hasCompletedResponse = false;
  private hasTurnUser = false;
  private hasFinalAssistant = false;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private messages: VoiceHistoryMessage[] = [];
  private totalChars = 0;
  private isLimited = false;

  constructor(
    private readonly checkpoint: (messages: readonly VoiceHistoryMessage[]) => void,
    private readonly onLimit: () => void,
  ) {}

  accept(event: LiveModelEvent): void {
    if (event.type === "text" && event.audioTranscript) {
      if (event.speaker === "user") {
        if (this.hasCompletedResponse && this.hasTurnUser) this.settleResponse();
        this.user = this.extend(this.user, event.text);
        if (event.final) this.commitUser();
      } else if (event.speaker === "assistant" && !this.isAssistantSuppressed) {
        this.assistant = this.extend(this.assistant, event.text);
        if (event.final) this.hasFinalAssistant = true;
      }
      if (this.hasCompletedResponse && this.hasTurnUser && this.hasFinalAssistant) this.settleResponse();
    } else if (event.type === "audio" && this.hasCompletedResponse) {
      this.settleResponse();
    } else if (event.type === "response" && event.status !== "started") {
      if (event.status === "cancelled" && !event.turnComplete) {
        this.interrupt();
        return;
      }
      if (event.status !== "completed") this.interrupt();
      this.hasCompletedResponse = true;
      if (this.hasTurnUser && (this.hasFinalAssistant || this.isAssistantSuppressed)) {
        this.settleResponse();
        return;
      }
      // Gemini can deliver transcription separately from the turn boundary.
      // A short grace period allows trailing text off the audio path.
      clearTimeout(this.settleTimer);
      this.settleTimer = setTimeout(() => this.settleResponse(), TRANSCRIPT_SETTLE_MS);
      this.settleTimer.unref();
    }
  }

  interrupt(): void {
    // Without playback acknowledgements, an assistant transcript cannot say
    // how much of an interrupted response the device actually played.
    this.assistant = "";
    this.isAssistantSuppressed = true;
  }

  suppressNotification(): void {
    if (this.hasCompletedResponse) this.settleResponse();
    this.interrupt();
  }

  finish(): readonly VoiceHistoryMessage[] {
    this.settleResponse();
    return this.messages;
  }

  private settleResponse(): void {
    clearTimeout(this.settleTimer);
    this.commitUser();
    if (this.hasCompletedResponse && !this.isAssistantSuppressed) {
      this.commit("assistant", this.assistant);
    }
    this.assistant = "";
    this.isAssistantSuppressed = false;
    this.hasCompletedResponse = false;
    this.hasTurnUser = false;
    this.hasFinalAssistant = false;
  }

  private commitUser(): void {
    if (this.user.trim()) this.hasTurnUser = true;
    this.commit("user", this.user);
    this.user = "";
  }

  private extend(previous: string, fragment: string): string {
    if (previous.length + fragment.length > MAX_UTTERANCE_CHARS) this.reportLimit();
    return (previous + fragment).slice(0, MAX_UTTERANCE_CHARS);
  }

  private commit(role: VoiceHistoryMessage["role"], text: string): void {
    const content = text.trim();
    if (!content) return;
    if (this.messages.length >= MAX_MESSAGES || this.totalChars + content.length > MAX_TEXT_CHARS) {
      this.reportLimit();
      return;
    }
    this.totalChars += content.length;
    this.messages.push({ role, content, timestamp: Date.now() / 1_000 });
    this.checkpoint(this.messages);
  }

  private reportLimit(): void {
    if (this.isLimited) return;
    this.isLimited = true;
    this.onLimit();
  }
}
