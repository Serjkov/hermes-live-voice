import type { LiveConnectParameters, LiveServerMessage } from "@google/genai";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiLiveAdapter } from "../src/adapters/outbound/realtime/gemini-live.adapter.js";
import { loadConfig } from "../src/config.js";
import type { LiveModelConnectParams } from "../src/application/live-gateway/ports/realtime-model.port.js";

type WireMessage = Omit<Partial<LiveServerMessage>, "voiceActivity"> & { voiceActivity?: { type: string } };
const audio = { data: "AAE=", mimeType: "audio/pcm;rate=16000" };
const tool = { toolCall: { functionCalls: [{ id: "same", name: "list_background_tasks", args: {} }] } };

afterEach(() => vi.useRealTimers());

function setup(options: {
  enabled?: boolean; streamingConversation?: boolean; enterprise?: boolean; deviceResumption?: boolean; silentMusic?: boolean;
} = {}) {
  vi.useFakeTimers();
  const sockets: Array<ReturnType<typeof createSocket>> = [];
  const callbacks = {
    onOpen: vi.fn(), onClose: vi.fn(), onEvent: vi.fn(),
    onRecovering: vi.fn(), onRecovered: vi.fn(), onResumedInput: vi.fn(),
    onInitialResumption: vi.fn(),
    canResume: vi.fn(() => true),
  };
  function createSocket(params: LiveConnectParameters) {
    let resolveSetup!: (wire: object) => void;
    const ready = new Promise<object>((resolve) => { resolveSetup = resolve; });
    const message = (value: WireMessage) => params.callbacks.onmessage(value as LiveServerMessage);
    const closeFromProvider = (code: number, reason = "") =>
      params.callbacks.onclose?.({ code, reason } as CloseEvent);
    const wire = {
      sendRealtimeInput: vi.fn(), sendToolResponse: vi.fn(),
      close: vi.fn(() => closeFromProvider(1000)),
    };
    return {
      config: params.config,
      wire, ready, message, closeFromProvider,
      open: () => params.callbacks.onopen?.(),
      failHandshake: (message: string) => params.callbacks.onerror?.({ message } as ErrorEvent),
      completeSetup() {
        message({ setupComplete: {} });
        resolveSetup(wire);
      },
      turnComplete(handle = "synthetic-handle") {
        message({ serverContent: { turnComplete: true } });
        message({ sessionResumptionUpdate: { resumable: true, newHandle: handle } });
      },
    };
  }
  const connect = (params: LiveConnectParameters) => {
    const socket = createSocket(params);
    sockets.push(socket);
    return socket.ready;
  };
  const config = loadConfig({
    HERMES_LIVE_PROVIDER: "gemini",
    GEMINI_LIVE_SESSION_RESUMPTION: options.enabled === false ? "false" : "true",
    GOOGLE_GENAI_USE_ENTERPRISE: options.enterprise ? "true" : "false",
    GOOGLE_CLOUD_PROJECT: options.enterprise ? "fixture-project" : undefined,
    GEMINI_API_KEY: "fixture",
    GEMINI_MODEL: options.silentMusic ? "gemini-3.8-live" : undefined,
  });
  const adapter = new GeminiLiveAdapter(config.gemini);
  vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
  const connectVoice = (overrides: Partial<LiveModelConnectParams> = {}) => adapter.connect({
    sessionId: "fixture", systemInstruction: "fixture", streamingConversation: options.streamingConversation,
    enableDeviceResumption: options.deviceResumption, callbacks,
    ...(options.silentMusic ? { silentMusicSuccess: true, availableTools: ["music_control"] } : {}),
    ...overrides,
  });
  const opening = connectVoice();
  const initial = sockets[0]!;
  initial.open();
  initial.completeSetup();
  return { opening, initial, sockets, callbacks, connectVoice };
}

describe("Gemini Live session resumption", () => {
  it("does not promise a response on audio.end after VAD without a model turn", async () => {
    const { opening, initial } = setup({ deviceResumption: true });
    const session = await opening;
    await session.sendRealtimeAudio(audio);
    initial.message({ voiceActivity: { type: "ACTIVITY_START" } });
    initial.message({ voiceActivity: { type: "ACTIVITY_END" } });
    expect(await session.sendAudioStreamEnd()).toBe(false);
    await session.close();
  });

  it.each([false, true])("exports a checkpoint after the last silent tool without turnComplete (mixed: %s)", async (mixed) => {
    const { opening, initial, callbacks } = setup({ deviceResumption: true, silentMusic: true });
    const session = await opening;
    initial.message({ toolCall: { functionCalls: [
      { id: "first", name: "music_control", args: { action: "pause", report_result: mixed } },
      { id: "second", name: "music_control", args: { action: "pause" } },
    ] } });
    const [first, second] = callbacks.onEvent.mock.calls.map(([event]) => event.call);
    expect(await session.sendToolResponse(first, { ok: true })).toBe(mixed ? undefined : "silent");
    initial.message({ sessionResumptionUpdate: { resumable: true, newHandle: "still-pending" } });
    expect(session.getResumePoint?.()).toBeUndefined();
    expect(await session.sendToolResponse(second, { ok: true })).toBe("silent");
    initial.message({ sessionResumptionUpdate: { resumable: true, newHandle: "after-tool" } });
    if (mixed) expect(session.getResumePoint?.()).toBeUndefined();
    else expect(session.getResumePoint?.()).toMatchObject({ handle: "after-tool" });
    await session.close();
  });

  it.each([false, true])("exports a settled checkpoint and blocks inherited tool IDs (streaming: %s)", async (streamingConversation) => {
    const { opening, initial, sockets, callbacks, connectVoice } = setup({
      enabled: false, deviceResumption: true, streamingConversation,
    });
    const session = await opening;
    await session.sendText("start work");
    initial.message(tool);
    const call = callbacks.onEvent.mock.lastCall![0].call;
    expect(session.getResumePoint?.()).toBeUndefined();
    await session.sendToolResponse(call, { ok: true });
    initial.turnComplete("device-handle");
    initial.message({ serverContent: { inputTranscription: { text: "late final" } } });
    const resumePoint = session.getResumePoint?.();
    expect(resumePoint).toMatchObject({ handle: "device-handle", knownCalls: ["0:same"] });
    await session.close();

    callbacks.onEvent.mockClear();
    const next = connectVoice({ resumePoint });
    expect(sockets[1]?.config?.sessionResumption).toEqual({ handle: "device-handle" });
    sockets[1]!.completeSetup();
    await delay(400);
    const resumed = await next;
    expect(callbacks.onInitialResumption).toHaveBeenLastCalledWith("restored");
    await resumed.sendText("continue");
    sockets[1]!.message(tool);
    sockets[1]!.message({ toolCall: { functionCalls: [{ id: "new", name: "list_background_tasks", args: {} }] } });
    expect(callbacks.onEvent.mock.calls.flat()).toEqual([expect.objectContaining({
      type: "tool_call", call: expect.objectContaining({ id: "0:new" }),
    })]);
    await resumed.close();
  });

  it.each(["configuration_changed", "provider_rejected"] as const)("starts fresh when context is %s", async (reason) => {
    const { opening, initial, sockets, callbacks, connectVoice } = setup({ deviceResumption: true });
    const session = await opening;
    initial.turnComplete();
    const resumePoint = session.getResumePoint?.();
    expect(resumePoint).toBeDefined();
    await session.close();
    const next = connectVoice({ resumePoint, ...(reason === "configuration_changed" ? { systemInstruction: "changed" } : {}) });
    if (reason === "provider_rejected") {
      expect(sockets[1]?.config?.sessionResumption).toHaveProperty("handle");
      sockets[1]!.closeFromProvider(1008, "Invalid session resumption handle");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(sockets.at(-1)?.config?.sessionResumption).toEqual({});
    sockets.at(-1)!.completeSetup();
    const fresh = await next;
    expect(callbacks.onInitialResumption).toHaveBeenLastCalledWith(reason);
    await fresh.close();
  });

  it.each([{ enabled: false }, { enterprise: true }])("retains existing close behavior with %j", async (options) => {
    const { opening, initial, sockets, callbacks } = setup(options);
    const session = await opening;
    expect(initial.config).not.toHaveProperty("sessionResumption");
    initial.closeFromProvider(1006);
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    await session.close();
  });

  it("resumes repeatedly, fences old callbacks and drops rather than buffers writes before setupComplete", async () => {
    const { opening, initial, sockets, callbacks } = setup();
    const session = await opening;
    expect(initial.config?.sessionResumption).toEqual({});
    initial.turnComplete("first");
    initial.closeFromProvider(1006);
    initial.closeFromProvider(1006);
    initial.message({ toolCall: tool.toolCall });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    const resumed = sockets[1]!;
    expect(resumed.config?.sessionResumption).toEqual({ handle: "first" });
    resumed.open();
    expect(await session.sendRealtimeAudio(audio)).toBe(false);
    expect(await session.sendText("do not replay")).toBe(false);
    expect(callbacks.onRecovered).not.toHaveBeenCalled();
    resumed.completeSetup();
    await delay(400);
    expect(callbacks.onRecovered).toHaveBeenCalledWith(true);
    expect(resumed.wire.sendRealtimeInput).not.toHaveBeenCalled();
    await session.sendText("new request");
    expect(resumed.wire.sendRealtimeInput).toHaveBeenCalledExactlyOnceWith({ text: "new request" });
    resumed.turnComplete("second");
    resumed.closeFromProvider(1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[2]?.config?.sessionResumption).toEqual({ handle: "second" });
    sockets[2]!.completeSetup();
    await delay(400);
    expect(callbacks.onRecovered).toHaveBeenCalledTimes(2);
    expect(callbacks.onClose).not.toHaveBeenCalled();
    expect(callbacks.onOpen).toHaveBeenCalledTimes(1);
    expect(callbacks.onEvent.mock.calls.flat()).not.toContainEqual(expect.objectContaining({ type: "tool_call" }));
    await session.close();
  });

  it("retries already connected once, then performs only one fresh setup on a missing handle", async () => {
    const { opening, initial, sockets, callbacks } = setup();
    const session = await opening;
    initial.turnComplete();
    initial.closeFromProvider(1006);
    await vi.advanceTimersByTimeAsync(0);
    sockets[1]!.closeFromProvider(1008, "BidiGenerateContent session is already connected to an existing client");
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    await delay(1550);
    expect(sockets[2]!.config?.sessionResumption).toEqual(sockets[1]!.config?.sessionResumption);
    sockets[2]!.closeFromProvider(1008, "BidiGenerateContent session not found");
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[3]!.config?.sessionResumption).toEqual({});
    sockets[3]!.completeSetup();
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onRecovered).toHaveBeenCalledExactlyOnceWith(false);
    await session.close();
  });

  it.each(["quota", "auth", "timeout"])("bounds a failed recovery (%s)", async (reason) => {
    const { opening, initial, sockets, callbacks } = setup();
    const session = await opening;
    initial.turnComplete();
    initial.closeFromProvider(1006);
    await vi.advanceTimersByTimeAsync(0);
    const awaitingSetup = sockets[1]!;
    if (reason === "quota") awaitingSetup.closeFromProvider(1011, "You exceeded your current quota");
    if (reason === "auth") awaitingSetup.failHandshake("Unexpected server response: 401");
    if (reason === "timeout") {
      await vi.advanceTimersByTimeAsync(5000);
      expect(sockets[2]?.config?.sessionResumption).toEqual({});
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(reason === "timeout" ? 3 : 2);
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    awaitingSetup.completeSetup(); // SDK completion after the deadline must retire the late socket.
    await vi.advanceTimersByTimeAsync(0);
    expect(awaitingSetup.wire.close).toHaveBeenCalledTimes(reason === "quota" ? 0 : 1);
    await session.close();
  });

  it.each([
    ["during setup", false, { serverContent: { outputTranscription: { text: "stale output" } } }],
    ["after setup with silence frames", true, tool],
  ] as const)("drops unsolicited output %s and opens fresh", async (_stage, finishSetup, stale) => {
    const { opening, initial, sockets, callbacks } = setup();
    const session = await opening;
    initial.turnComplete();
    initial.closeFromProvider(1006);
    await vi.advanceTimersByTimeAsync(0);
    const resumed = sockets[1]!;
    if (finishSetup) {
      resumed.completeSetup();
      await delay(400);
      await session.sendRealtimeAudio(audio);
    }
    const before = callbacks.onEvent.mock.calls.length;
    resumed.message(stale);
    if (!finishSetup) resumed.completeSetup();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[2]?.config?.sessionResumption).toEqual({});
    expect(resumed.wire.close).toHaveBeenCalled();
    expect(callbacks.onEvent).toHaveBeenCalledTimes(before);
    sockets[2]!.completeSetup();
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onRecovered).toHaveBeenLastCalledWith(false);
    await session.close();
  });

  it.each(["active generation", "pending tool", "unspoken result", "cancelled", "gateway busy", "not resumable"])(
    "opens fresh instead of restoring %s",
    async (state) => {
      const { opening, initial, sockets, callbacks } = setup();
      const session = await opening;
      initial.turnComplete();
      if (state === "active generation") initial.message({ serverContent: { outputTranscription: { text: "partial" } } });
      if (state === "pending tool" || state === "unspoken result") {
        initial.message(tool);
        const call = callbacks.onEvent.mock.lastCall![0].call;
        initial.turnComplete();
        if (state === "unspoken result") await session.sendToolResponse(call, { ok: true });
      }
      if (state === "cancelled") {
        initial.message({ serverContent: { interrupted: true, turnComplete: true } });
        initial.turnComplete("later-but-unsafe");
      }
      if (state === "gateway busy") callbacks.canResume.mockReturnValue(false);
      if (state === "not resumable") initial.message({ sessionResumptionUpdate: { resumable: false } });
      initial.closeFromProvider(1006);
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets[1]?.config?.sessionResumption).toEqual({});
      sockets[1]!.completeSetup();
      await vi.advanceTimersByTimeAsync(0);
      await session.close();
    },
  );

  it("waits for a safe boundary on GoAway and does not react to an intentional client close", async () => {
    const { opening, initial, sockets, callbacks } = setup();
    const session = await opening;
    await session.sendText("speak");
    initial.message({ goAway: { timeLeft: "4.250s" } });
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(1);
    initial.turnComplete();
    await vi.advanceTimersByTimeAsync(250);
    expect(initial.wire.close).toHaveBeenCalledOnce();
    expect(sockets[1]?.config?.sessionResumption).toEqual({ handle: "synthetic-handle" });
    sockets[1]!.completeSetup();
    await delay(400);
    sockets[1]!.message({ goAway: { timeLeft: "0.001s" } });
    await session.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(2);
    expect(callbacks.onClose).not.toHaveBeenCalled();
  });

  it("keeps an active turn until the GoAway deadline and does not restore it", async () => {
    const { opening, initial, sockets, callbacks } = setup();
    const session = await opening;
    initial.turnComplete();
    await session.sendText("new turn is active");
    initial.message({ goAway: { timeLeft: "1.750s" } });
    await vi.advanceTimersByTimeAsync(1749);
    expect(initial.wire.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(initial.wire.close).toHaveBeenCalledOnce();
    expect(callbacks.onRecovering).toHaveBeenCalledExactlyOnceWith(true);
    expect(sockets[1]?.config?.sessionResumption).toEqual({});
    sockets[1]!.completeSetup();
    await vi.advanceTimersByTimeAsync(0);
    await session.close();
  });

  it("releases resumed audio quarantine only when Gemini reports new user activity", async () => {
    const { opening, initial, sockets, callbacks } = setup();
    const session = await opening;
    initial.turnComplete();
    initial.closeFromProvider(1006);
    await vi.advanceTimersByTimeAsync(0);
    const resumed = sockets[1]!;
    resumed.completeSetup();
    await delay(400);
    await session.sendRealtimeAudio(audio);
    expect(callbacks.onResumedInput).not.toHaveBeenCalled();
    resumed.message({ voiceActivity: { type: "ACTIVITY_START" } });
    resumed.message({ serverContent: { outputTranscription: { text: "fresh answer" } } });
    expect(callbacks.onResumedInput).toHaveBeenCalledOnce();
    expect(callbacks.onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "text", text: "fresh answer" }));
    expect(sockets).toHaveLength(2);
    await session.close();
  });

  it("discards the streaming handle on intentional replacement and fences old WHEN_IDLE audio", async () => {
    const { opening, initial, sockets, callbacks } = setup({ streamingConversation: true });
    const session = await opening;
    initial.turnComplete();
    initial.message(tool);
    const call = callbacks.onEvent.mock.lastCall![0].call;
    await session.sendToolResponse(call, { sample: "queued" }, { willContinue: true });
    const replacing = session.restartStreamingSession!(false);
    const replacement = sockets[1]!;
    expect(replacement.config?.sessionResumption).toEqual({});
    const before = callbacks.onEvent.mock.calls.length;
    initial.message({ serverContent: { outputTranscription: { text: "discard" } } });
    initial.closeFromProvider(1006);
    replacement.completeSetup();
    await replacing;
    expect(callbacks.onEvent).toHaveBeenCalledTimes(before);
    expect(await session.sendToolResponse(call, {})).toBe(false);
    await session.close();
  });
});
