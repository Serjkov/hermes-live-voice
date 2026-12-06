import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { XiaozhiListening } from "../src/application/live-gateway/xiaozhi-listening.js";
import { GeminiDeviceContextCache } from "../src/application/live-gateway/gemini-device-context.js";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const idleMs = 20_000;

function createListening(timeout = idleMs) {
  const isBusy = vi.fn(() => false);
  const onIdle = vi.fn();
  const onFirstTurn = vi.fn();
  const listening = new XiaozhiListening(timeout, logger, "fixture", isBusy, onIdle, onFirstTurn);
  listening.accept({ type: "voice.lifecycle", interaction: 1, event: {
    kind: "activated", deviceId: "room_a", source: "detect",
  } });
  listening.ready();
  return { listening, isBusy, onIdle, onFirstTurn };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Xiaozhi listening lifecycle", () => {
  it("counts from readiness and supports zero independently of the first-turn gate", () => {
    const enabled = createListening();
    const disabled = createListening(0);
    vi.advanceTimersByTime(idleMs - 1);
    expect(enabled.onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(enabled.onIdle).toHaveBeenCalledOnce();
    expect(disabled.onIdle).not.toHaveBeenCalled();
    disabled.listening.observeInput(true, true);
    disabled.listening.completeResponse(undefined, false);
    expect(disabled.onFirstTurn).toHaveBeenCalledOnce();
  });

  it("waits for detected speech, a settled response, and playback beyond the idle window", () => {
    const { listening, isBusy, onIdle, onFirstTurn } = createListening();
    vi.advanceTimersByTime(idleMs - 1);
    listening.observeSpeech("ACTIVITY_START");
    listening.observeInput(true);
    listening.observeSpeech("ACTIVITY_END");
    vi.advanceTimersByTime(55_000);
    expect(onIdle).not.toHaveBeenCalled();
    expect(onFirstTurn).not.toHaveBeenCalled();

    isBusy.mockReturnValue(true);
    const generation = listening.startResponse();
    listening.observeAudio(30_000);
    isBusy.mockReturnValue(false);
    listening.completeResponse(generation, false);
    expect(onFirstTurn).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
    listening.accept({ type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation } });
    vi.advanceTimersByTime(idleMs + 499);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("ignores an old drain after barge-in and does not close during interactive work", () => {
    const { listening, isBusy, onIdle } = createListening();
    isBusy.mockReturnValue(true);
    const oldGeneration = listening.startResponse();
    listening.observeAudio(40_000);
    listening.observeSpeech("ACTIVITY_START");
    listening.cancelResponse();
    listening.observeSpeech("ACTIVITY_END");
    listening.observeInput(true);
    vi.advanceTimersByTime(75_000);
    expect(onIdle).not.toHaveBeenCalled();

    const generation = listening.startResponse();
    listening.observeAudio(100);
    isBusy.mockReturnValue(false);
    listening.completeResponse(generation, false);
    vi.advanceTimersByTime(1_000);
    listening.accept({ type: "voice.lifecycle", interaction: 1, event: {
      kind: "output_drained", generation: oldGeneration,
    } });
    vi.advanceTimersByTime(idleMs + 4_600);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("settles silent tools without TTS and bounds a stuck unconfirmed speech signal", () => {
    const silent = createListening();
    silent.listening.observeInput(true, true);
    silent.listening.observeSilentTool(silent.listening.observeToolCall());
    vi.advanceTimersByTime(4_999);
    expect(silent.onFirstTurn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(silent.onFirstTurn).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(idleMs);
    expect(silent.onIdle).toHaveBeenCalledOnce();

    const noise = createListening();
    noise.listening.observeSpeech("ACTIVITY_START");
    for (let offset = 300; offset < 1_200; offset += 200) {
      vi.advanceTimersByTime(4_000);
      noise.listening.observeSpeech("ACTIVITY_END");
      noise.listening.observeSpeech("ACTIVITY_START");
    }
    expect(noise.onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40_000);
    expect(noise.onIdle).toHaveBeenCalledOnce();
    expect(noise.listening.hasCompletedUserTurn).toBe(false);
  });

  it.each(["tool call", "interim transcript"])("keeps new progress instead of applying an older silent deadline (%s)", (progress) => {
    const { listening } = createListening();
    listening.observeInput(true, true);
    listening.observeSilentTool(listening.observeToolCall());
    vi.advanceTimersByTime(4_000);
    if (progress === "tool call") listening.observeToolCall();
    else listening.observeInput(false);
    listening.refresh();
    vi.advanceTimersByTime(1_001);
    expect(listening.hasCompletedUserTurn).toBe(false);
    expect(listening.isInputPending()).toBe(true);
  });

  it.each(["final transcript", "IN_PROGRESS", "response.started"])("bounds a stalled %s independently of idle", (event) => {
    const { listening, onIdle } = createListening(0);
    if (event === "final transcript") listening.observeInput(true);
    else if (event === "IN_PROGRESS") listening.completeResponse(undefined, true);
    else listening.startResponse();
    vi.advanceTimersByTime(59_999);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledExactlyOnceWith("stalled");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renews the response watchdog on progress without restarting the quiet window", () => {
    const { listening, onIdle } = createListening();
    listening.observeInput(true);
    const generation = listening.startResponse();
    for (let second = 0; second < 150; second += 50) {
      vi.advanceTimersByTime(50_000);
      listening.observeAudio(100);
      listening.refresh();
      expect(onIdle).not.toHaveBeenCalled();
    }
    listening.completeResponse(generation, false);
    vi.advanceTimersByTime(100);
    listening.accept({ type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation } });
    vi.advanceTimersByTime(idleMs + 499);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledExactlyOnceWith("idle");
  });

  it("does not renew the progress watchdog on repeated empty IN_PROGRESS boundaries", () => {
    const { listening, onIdle } = createListening();
    listening.completeResponse(undefined, true);
    for (let second = 0; second < 50; second += 10) {
      vi.advanceTimersByTime(10_000);
      listening.completeResponse(undefined, true);
    }
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(onIdle).toHaveBeenCalledExactlyOnceWith("stalled");
  });

  it("does not turn a late standalone final transcript into new listening activity", () => {
    const { listening, onIdle } = createListening();
    listening.observeInput(true);
    listening.completeResponse(undefined, false);
    vi.advanceTimersByTime(1_001);
    listening.observeInput(true);
    vi.advanceTimersByTime(idleMs - 1_001);
    expect(onIdle).toHaveBeenCalledExactlyOnceWith("idle");
  });

  it.each(["with START", "without START"])("gives a transcribed request time after END (%s)", (start) => {
    const { listening, onIdle } = createListening();
    vi.advanceTimersByTime(idleMs - 1);
    if (start === "with START") listening.observeSpeech("ACTIVITY_START");
    for (let second = 0; second < 120; second += 10) {
      listening.observeInput(false);
      vi.advanceTimersByTime(10_000);
      expect(onIdle).not.toHaveBeenCalled();
    }
    listening.observeSpeech("ACTIVITY_END");
    vi.advanceTimersByTime(5_001);
    expect(onIdle).not.toHaveBeenCalled();
    listening.observeInput(true);
    const generation = listening.startResponse();
    listening.observeAudio(45_000);
    listening.completeResponse(generation, false);
    vi.advanceTimersByTime(70_499);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledExactlyOnceWith("idle");
  });

  it("allows a delayed transcript when VAD reports a barge-in just before idle", () => {
    const { listening, onIdle } = createListening();
    vi.advanceTimersByTime(idleMs - 1);
    listening.observeSpeech("ACTIVITY_START");
    vi.advanceTimersByTime(4_000);
    listening.observeSpeech("ACTIVITY_END");
    vi.advanceTimersByTime(8_000);
    expect(onIdle).not.toHaveBeenCalled();
    listening.observeInput(true);
    listening.completeResponse(undefined, false);
    vi.advanceTimersByTime(idleMs);
    expect(onIdle).toHaveBeenCalledExactlyOnceWith("idle");
  });

  it.each(["cancel", "complete"])("keeps a finished barge-in request after a late %s for the old response", (boundary) => {
    const { listening, onIdle, onFirstTurn } = createListening();
    listening.observeInput(true);
    const old = listening.startResponse();
    vi.advanceTimersByTime(idleMs - 1);
    listening.observeSpeech("ACTIVITY_START");
    listening.observeSpeech("ACTIVITY_END");
    listening.observeInput(true);
    if (boundary === "cancel") listening.cancelResponse();
    else listening.completeResponse(old, false);
    listening.refresh();
    expect(listening.isInputPending()).toBe(true);
    expect(onFirstTurn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(idleMs + 1);
    expect(onIdle).not.toHaveBeenCalled();
  });

  it("waits a bounded extra interval for a late matching drain", () => {
    const { listening, onIdle } = createListening();
    const generation = listening.startResponse();
    listening.observeAudio(30_000);
    listening.completeResponse(generation, false);
    vi.advanceTimersByTime(52_000); // After estimated playback + the usual idle window.
    expect(onIdle).not.toHaveBeenCalled();
    listening.accept({ type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation } });
    vi.advanceTimersByTime(idleMs + 500);
    expect(onIdle).toHaveBeenCalledExactlyOnceWith("idle");
  });

  it("does not turn a late standard transcript without finished into a new request", () => {
    const { listening } = createListening();
    listening.observeInput(true, true);
    const generation = listening.startResponse();
    listening.completeResponse(generation, false);
    listening.observeInput(undefined);
    expect(listening.isUnsettled()).toBe(false);
    listening.observeInput(false);
    expect(listening.isUnsettled()).toBe(true);
    listening.close();
  });

  it("starts a fresh VAD window on reactivation and closes only on the current ended event", () => {
    const { listening, onIdle } = createListening();
    listening.observeSpeech("ACTIVITY_START");
    listening.startResponse();
    vi.advanceTimersByTime(59_000);
    listening.accept({ type: "voice.lifecycle", interaction: 2, event: {
      kind: "activated", deviceId: "room_a", source: "detect",
    } });
    listening.observeSpeech("ACTIVITY_START");
    vi.advanceTimersByTime(idleMs + 1);
    listening.accept({ type: "voice.lifecycle", interaction: 1, event: { kind: "ended" } });
    expect(onIdle).not.toHaveBeenCalled();
    listening.accept({ type: "voice.lifecycle", interaction: 2, event: { kind: "ended" } });
    expect(onIdle).toHaveBeenCalledExactlyOnceWith("ended");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Gemini device context cache", () => {
  it("reserves atomically, evicts old contexts and honors TTL from detach", () => {
    const cache = new GeminiDeviceContextCache(300_000, 2);
    const context = {
      resumePoint: { handle: "fixture", namespace: 0, knownCalls: ["0:call"], setupFingerprint: "fixture" },
      notificationToken: "fixture-nonce",
      parkedAt: Date.now(),
    };
    const original = cache.reserve("household-a:room-a")!;
    expect(cache.reserve("household-a:room-a")).toBeUndefined();
    original.release(context);
    const resumed = cache.reserve("household-a:room-a")!;
    expect(resumed.context).toEqual(context);
    expect(cache.reserve("household-b:room-a")?.context).toBeUndefined();
    expect(cache.reserve("household-a:room-a")).toBeUndefined();
    vi.advanceTimersByTime(299_999);
    resumed.release(context);
    vi.advanceTimersByTime(1);
    expect(cache.reserve("household-a:room-a")?.context).toBeUndefined();
    cache.close();
  });
});
