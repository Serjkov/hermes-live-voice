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
    listening.observeSpeech("ACTIVITY_START", 100);
    listening.observeInput(true);
    listening.observeSpeech("ACTIVITY_END", 160);
    vi.advanceTimersByTime(90_000);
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
    listening.observeSpeech("ACTIVITY_START", 200);
    listening.cancelResponse();
    listening.observeSpeech("ACTIVITY_END", 800);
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
    vi.advanceTimersByTime(idleMs - 400);
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("settles silent tools without TTS and bounds a stuck unconfirmed speech signal", () => {
    const silent = createListening();
    silent.listening.observeInput(true, true);
    silent.listening.observeSilentTool();
    vi.advanceTimersByTime(4_999);
    expect(silent.onFirstTurn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(silent.onFirstTurn).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(idleMs);
    expect(silent.onIdle).toHaveBeenCalledOnce();

    const noise = createListening();
    noise.listening.observeSpeech("ACTIVITY_START", 200);
    noise.listening.observeSpeech("ACTIVITY_END", 100); // stale
    for (let offset = 300; offset < 1_200; offset += 200) {
      vi.advanceTimersByTime(4_000);
      noise.listening.observeSpeech("ACTIVITY_END", offset);
      noise.listening.observeSpeech("ACTIVITY_START", offset + 100);
    }
    expect(noise.onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40_000);
    expect(noise.onIdle).toHaveBeenCalledOnce();
    expect(noise.onFirstTurn).not.toHaveBeenCalled();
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
