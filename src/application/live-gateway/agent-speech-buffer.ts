const MAX_BUFFER_CHARS = 16_000;
const TARGET_BLOCK_CHARS = 320;
const MAX_SENTENCE_CHARS = 500;
const MAX_SENTENCES_PER_BLOCK = 3;
const SENTENCE_END = /([.!?…]+|[。！？]+)(["'»”’)\]*_]*)(?=\s|$)|[。！？]+["'」』）]*/gu;
const ABBREVIATION = /(?:^|[^\p{L}\d])(?:\p{L}|mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|inc|fig|no|e\.g|i\.e|т\.?\s*[дпекн]|др|им|ул|рис|стр|гг|руб|сек|мин)\.$/iu;
const NUMBERED_LIST_MARKER = /^\p{N}+\.$/u;
const INTERNAL_TEXT = /```|~~~|<\/?(?:think|analysis|reasoning|tool_call)\b|<\|/iu;
const OPAQUE_IDENTIFIER = /\b(?:(?:run|msg|call|task|live|resp|session|tool)_[a-z\d-]*\d[a-z\d-]*|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|[a-f\d]{24,})\b/giu;
const SPEAKABLE_TEXT = /[\p{L}\p{N}]/u;

export class AgentSpeechBuffer {
  private pending = "";
  private sentPrefix = "";
  private isIncremental = true;
  private isFinal = false;
  private isSingleAnswer = false;

  append(delta: string): void {
    if (!this.isIncremental || this.isFinal) return;
    if (this.sentPrefix.length + this.pending.length + delta.length > MAX_BUFFER_CHARS) {
      this.invalidatePending();
      return;
    }
    this.pending += delta;
    if (INTERNAL_TEXT.test(this.pending)) this.invalidatePending();
  }

  invalidatePending(): void {
    this.isIncremental = false;
    this.pending = "";
  }

  /** Only replace text we have not sent. A dispatch is irrevocable even without playback confirmation. */
  reconcile(final: string): boolean {
    const prefix = normalizeSpacing(this.sentPrefix);
    const canonical = normalizeSpacing(final);
    this.isFinal = true;
    this.pending = "";
    if (canonical.length > MAX_BUFFER_CHARS || INTERNAL_TEXT.test(canonical)) return false;
    if (!prefix) {
      this.pending = canonical;
      this.isSingleAnswer = true;
      return true;
    }
    if (canonical === prefix) return true;
    if (!canonical.startsWith(prefix)) return false;
    if (!canonical.startsWith(`${prefix} `) && !/[。！？]["'」』）]*$/u.test(prefix)) return false;
    this.pending = canonical.slice(prefix.length).trimStart();
    return true;
  }

  take(): string | undefined {
    if (!this.pending.trim()) return undefined;
    const end = this.isSingleAnswer ? this.pending.length : this.findBlockEnd();
    if (!end) return undefined;
    const raw = this.pending.slice(0, end);
    const speech = toSpokenText(raw);
    if (!SPEAKABLE_TEXT.test(speech)) return undefined;
    this.sentPrefix += raw;
    this.pending = this.pending.slice(end);
    return speech;
  }

  private findBlockEnd(): number {
    let end = 0;
    let sentences = 0;
    const start = this.pending.search(/\S/u);
    for (const match of this.pending.matchAll(SENTENCE_END)) {
      const nextEnd = match.index + match[0].length;
      if (!this.isFinal && nextEnd === this.pending.length) break; // A following token may extend the punctuation or word.
      if (match[1] === ".") {
        const sentence = this.pending.slice(end || start, match.index + 1).trimStart();
        if (ABBREVIATION.test(sentence) || NUMBERED_LIST_MARKER.test(sentence)) continue;
      }
      if (nextEnd - start > (end ? TARGET_BLOCK_CHARS : MAX_SENTENCE_CHARS)) break;
      if (!SPEAKABLE_TEXT.test(toSpokenText(this.pending.slice(end || start, nextEnd)))) continue;
      end = nextEnd;
      if (!this.sentPrefix || ++sentences === MAX_SENTENCES_PER_BLOCK) return end;
    }
    // A confirmed final can end without sentence punctuation.
    if (this.isFinal && !end) return this.pending.length;
    return end;
  }
}

function normalizeSpacing(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function toSpokenText(value: string): string {
  return value.replace(OPAQUE_IDENTIFIER, "").replace(/[ \t]+([.,;!?])/gu, "$1").trim();
}
