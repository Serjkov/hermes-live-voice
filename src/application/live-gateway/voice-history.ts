import type { LiveModelEvent } from "./ports/realtime-model.port.js";

const MAX_MESSAGES = 512;
const MAX_TEXT_CHARS = 256_000;
const MAX_UTTERANCE_CHARS = 20_000;
const TRANSCRIPT_SETTLE_MS = 350;
const MAX_CONTEXT_MESSAGES = 8;
const MAX_CONTEXT_UTTERANCE_CHARS = 1_000;
const MAX_CONTEXT_CHARS = 4_000;

export interface VoiceHistoryMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

export interface VoiceHistoryCapture {
  accept(event: LiveModelEvent): void;
  interrupt(): void;
  suppressNotification(): void;
  prepareDelegation?(message: string): { context: string; acknowledge(): void };
  markDelegatedReply?(): void;
  finish(): Promise<void>;
}

export class VoiceTranscript {
  private user = "";
  private assistant = "";
  private isAssistantSuppressed = false;
  private hasCompletedResponse = false;
  private hasTurnUser = false;
  private hasFinalAssistant = false;
  private hasEndedInputActivity = false;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private messages: VoiceHistoryMessage[] = [];
  private totalChars = 0;
  private isLimited = false;
  private turn = 0;
  private contextCursor = -1;
  private isDelegatedUser = false;
  private isDelegatedReply = false;
  private readonly recent: Array<{ turn: number; role: VoiceHistoryMessage["role"]; content: string }> = [];

  constructor(
    private readonly checkpoint: (messages: readonly VoiceHistoryMessage[]) => void,
    private readonly onLimit: () => void,
  ) {}

  accept(event: LiveModelEvent): void {
    if (event.type === "conversation_input_started") {
      // Standard transcriptions can omit `finished`. The next activity is a
      // boundary even if Gemini produced no response to the previous one.
      if (this.hasEndedInputActivity) this.commitUser();
      this.hasEndedInputActivity = false;
    } else if (event.type === "conversation_input_stopped") {
      this.hasEndedInputActivity = true;
    } else if (event.type === "text" && event.audioTranscript) {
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

  prepareDelegation(message: string): { context: string; acknowledge(): void } {
    if (this.hasCompletedResponse) this.settleResponse();
    this.isDelegatedUser = true;
    const turn = this.turn;
    for (let index = this.recent.length - 1; this.recent[index]?.turn === turn; index -= 1) {
      if (this.recent[index].role === "user") this.recent.splice(index, 1);
    }
    const recent = this.recent.filter((entry) => entry.turn > this.contextCursor && entry.turn < turn);
    const last = recent.at(-1);
    if (last?.role === "user" && normalizeUtterance(last.content) === normalizeUtterance(message)) recent.pop();
    const lines: string[] = [];
    let remaining = MAX_CONTEXT_CHARS;
    for (const { role, content } of recent.reverse()) {
      const line = `${role}: ${JSON.stringify(content)}`;
      if (line.length + 1 > remaining) break;
      lines.unshift(line);
      remaining -= line.length + 1;
    }
    return {
      context: lines.join("\n"),
      acknowledge: () => { this.contextCursor = Math.max(this.contextCursor, turn - 1); },
    };
  }

  markDelegatedReply(): void {
    if (this.hasCompletedResponse) this.settleResponse();
    this.isDelegatedReply = true;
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
    this.turn += 1;
    this.isDelegatedUser = false;
    this.isDelegatedReply = false;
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
    const wasDelegated = role === "user" ? this.isDelegatedUser : this.isDelegatedReply;
    // A final input transcript may arrive just before the corresponding tool call.
    // Current-turn entries stay ineligible until the provider settles that turn.
    if (!wasDelegated) {
      this.recent.push({
        turn: this.turn,
        role,
        content: content.replace(/[\u007f-\u009f]/gu, " ").slice(0, MAX_CONTEXT_UTTERANCE_CHARS),
      });
      if (this.recent.length > MAX_CONTEXT_MESSAGES) this.recent.shift();
    }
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

function normalizeUtterance(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim();
}
