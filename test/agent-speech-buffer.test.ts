import { describe, expect, it } from "vitest";
import { AgentSpeechBuffer } from "../src/application/live-gateway/agent-speech-buffer.js";

describe("Agent turn speech buffer", () => {
  it("keeps split numeric, punctuation, acronym and abbreviation tokens together", () => {
    const buffer = new AgentSpeechBuffer();
    buffer.append("Др. Иванов проверил Node.js 2.");
    expect(buffer.take()).toBeUndefined();
    buffer.append("10 и потратил 3.5 сек. на тест!");
    expect(buffer.take()).toBeUndefined();
    buffer.append("!» Второй тест завершён. Третий тоже. Четвёртый идёт. ");
    expect(buffer.take()).toBe("Др. Иванов проверил Node.js 2.10 и потратил 3.5 сек. на тест!!»");
    expect(buffer.take()).toBe("Второй тест завершён. Третий тоже. Четвёртый идёт.");
    expect(buffer.take()).toBeUndefined();
  });

  it("starts with one completed sentence and reconciles whitespace against the dispatched prefix only", () => {
    const buffer = new AgentSpeechBuffer();
    buffer.append("Первая  мысль. Устаревший вариант хвоста. ");
    expect(buffer.take()).toBe("Первая  мысль.");
    expect(buffer.reconcile("Первая мысль.\n Исправление без точки")).toBe(true);
    expect(buffer.take()).toBe("Исправление без точки");
    expect(buffer.take()).toBeUndefined();
  });

  it("does not retry a rewritten prefix and can fall back before any dispatch", () => {
    const partial = new AgentSpeechBuffer();
    partial.append("Ошибка в первом ответе. ");
    expect(partial.take()).toBe("Ошибка в первом ответе.");
    expect(partial.reconcile("Уточнённый первый ответ. Продолжение.")).toBe(false);
    expect(partial.take()).toBeUndefined();

    const fallback = new AgentSpeechBuffer();
    fallback.append("Старая версия. ");
    fallback.invalidatePending();
    fallback.append("Служебный текст. ");
    expect(fallback.take()).toBeUndefined();
    expect(fallback.reconcile("Окончательная версия. Второе предложение.")).toBe(true);
    expect(fallback.take()).toBe("Окончательная версия. Второе предложение.");
    expect(fallback.take()).toBeUndefined();
  });

  it("rejects hidden markup and overflows and removes opaque identifiers while keeping technical terms", () => {
    const buffer = new AgentSpeechBuffer();
    buffer.append("<thi");
    buffer.append("nk>Do not read this. ");
    expect(buffer.take()).toBeUndefined();
    expect(buffer.reconcile("Node.js supports session_chat_streaming; identifier run_123abc.")).toBe(true);
    expect(buffer.take()).toBe("Node.js supports session_chat_streaming; identifier.");

    const oversized = new AgentSpeechBuffer();
    oversized.append("a".repeat(17_000));
    oversized.append("No partial speech. ");
    expect(oversized.take()).toBeUndefined();
    expect(oversized.reconcile("Short result.")).toBe(true);
    expect(oversized.take()).toBe("Short result.");
  });
});
