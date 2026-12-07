import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveServerMessage, type LiveConnectParameters } from "@google/genai";
import { DIRECT_MUSIC_TOOLS } from "../src/application/live-gateway/ports/direct-music.port.js";
import type { LiveModelEvent, LiveToolCall } from "../src/application/live-gateway/ports/realtime-model.port.js";
import {
  buildGeminiClientOptions,
  buildGeminiLiveConnectConfig,
  createGeminiLiveEventForwarder,
  buildGeminiRealtimeAudioInput,
  buildGeminiRealtimeTextInput,
  buildGeminiTaskNotificationInput,
  buildGeminiTextTurn,
  buildGeminiToolResponse,
  GeminiLiveAdapter,
  GeminiLiveSession,
  normalizeGeminiLiveMessage,
  officialGeminiApiBaseUrl,
} from "../src/adapters/outbound/realtime/gemini-live.adapter.js";

describe("Gemini Live adapter helpers", () => {
  it("applies the Sunny prompt and voice at connection while keeping original mode", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hermes-live-sunny-"));
    const promptFile = join(directory, "prompt.txt");
    try {
      await writeFile(promptFile, "  Speak as Sunny.  \n");
      const connect = vi.fn().mockResolvedValue({});
      const adapter = new GeminiLiveAdapter(testGeminiConfig(), undefined, {
        promptMode: "custom", promptFile, geminiVoice: "Charon",
      });
      vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
      await adapter.connect(testConnectParams());
      expect(connect.mock.calls[0][0].config).toMatchObject({
        systemInstruction: expect.stringMatching(/^Speak as Sunny\.[\s\S]+test\nVoice grammar: .+masculine grammatical agreement/u),
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Charon" } } },
      });

      const original = new GeminiLiveAdapter(testGeminiConfig(), undefined, {
        promptMode: "original", promptFile: join(directory, "missing"), geminiVoice: "Charon",
      });
      vi.spyOn(original as any, "createClient").mockReturnValue({ live: { connect } });
      await original.connect(testConnectParams());
      expect(connect.mock.calls[1][0].config.systemInstruction).toMatch(/^test\nVoice grammar: .+masculine grammatical agreement/u);
      expect(connect.mock.calls[1][0].config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Charon");

      const missing = new GeminiLiveAdapter(testGeminiConfig(), undefined, {
        promptMode: "custom", promptFile: join(directory, "missing"),
      });
      await expect(missing.connect(testConnectParams())).rejects.toThrow("Cannot read SUNNY_PROMPT_FILE.");

      const inline = new GeminiLiveAdapter(testGeminiConfig(), undefined, {
        promptMode: "custom", promptFile: join(directory, "missing"), promptText: "  Speak Russian. ",
      });
      vi.spyOn(inline as any, "createClient").mockReturnValue({ live: { connect } });
      await inline.connect(testConnectParams());
      expect(connect.mock.calls[2][0].config.systemInstruction).toMatch(/^Speak Russian\.[\s\S]+test\nVoice grammar: Prefer natural, gender-neutral/u);
      expect(connect.mock.calls[2][0].config.systemInstruction).toContain("Preserve the user's explicit language preference");
      expect(buildGeminiLiveConnectConfig("test")).not.toHaveProperty("speechConfig");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("enables input and output audio transcription for live sessions", () => {
    expect(buildGeminiLiveConnectConfig("test instruction")).toMatchObject({
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: expect.stringMatching(/^test instruction\nVoice grammar:/u),
    });
  });

  it("signals a paused audio stream without promising a response when VAD heard no speech", async () => {
    const sendRealtimeInput = vi.fn();
    const connect = vi.fn().mockResolvedValue({ sendRealtimeInput });
    const adapter = new GeminiLiveAdapter(testGeminiConfig());
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
    const live = await adapter.connect(testConnectParams());
    await expect(live.sendAudioStreamEnd()).resolves.toBe(false);
    expect(sendRealtimeInput).toHaveBeenCalledExactlyOnceWith({ audioStreamEnd: true });
  });

  it("filters VAD once before streaming cancellation and ducking, including after audio.end", async () => {
    let wire!: LiveConnectParameters;
    const adapter = new GeminiLiveAdapter(testGeminiConfig());
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: {
      async connect(params: LiveConnectParameters) { wire = params; return { sendRealtimeInput: vi.fn() }; },
    } });
    const onEvent = vi.fn();
    const live = await adapter.connect({
      ...testConnectParams(), callbacks: { onEvent }, streamingConversation: true, observeDuckingSpeech: true,
    });
    const emit = (type: string, audioOffset?: string) =>
      wire.callbacks.onmessage({ voiceActivity: { type, audioOffset } } as unknown as LiveServerMessage);
    emit("ACTIVITY_END", "2s"); // START was lost; END still establishes the watermark.
    emit("ACTIVITY_START", "1s");
    emit("ACTIVITY_START", "3s");
    emit("ACTIVITY_END", "2.5s");
    emit("ACTIVITY_START", "3s");
    emit("ACTIVITY_START");
    emit("ACTIVITY_END", "4s");
    emit("ACTIVITY_END", "4s");
    await live.sendAudioStreamEnd();
    emit("ACTIVITY_START", "5s");
    emit("ACTIVITY_END", "6s");
    await live.sendRealtimeAudio({ data: "AAE=", mimeType: "audio/pcm;rate=16000" });
    emit("ACTIVITY_START", "0.2s");
    expect(onEvent.mock.calls.flat()).toEqual([
      { type: "ducking_speech_activity", activity: "ACTIVITY_END", audioOffsetMs: 2_000 },
      { type: "conversation_input_stopped" },
      { type: "ducking_speech_activity", activity: "ACTIVITY_START", audioOffsetMs: 3_000 },
      { type: "conversation_input_started", audioOffsetMs: 3_000 },
      { type: "ducking_speech_activity", activity: "ACTIVITY_END", audioOffsetMs: 4_000 },
      { type: "conversation_input_stopped" },
      { type: "ducking_speech_activity", activity: "ACTIVITY_START", audioOffsetMs: 200 },
      { type: "conversation_input_started", audioOffsetMs: 200 },
    ]);
  });

  it.each([
    ["Kore", "feminine grammatical agreement"],
    ["Aoede", "feminine grammatical agreement"],
    ["charon", "masculine grammatical agreement"],
    ["Kore Custom", "gender-neutral self-reference"],
    [undefined, "gender-neutral self-reference"],
  ])("uses only documented grammatical agreement for %s", (voice, expected) => {
    const { systemInstruction } = buildGeminiLiveConnectConfig("test", undefined, voice);
    expect(systemInstruction).toContain(expected);
    expect(systemInstruction).toContain("Do not change the gender of the user, other people, or speakers in direct quotations.");
  });

  it("only advertises negotiated tools and omits the tool block for a provider probe", () => {
    const scoped = buildGeminiLiveConnectConfig("test instruction", ["start_background_task"]);
    expect(scoped.tools?.[0]?.functionDeclarations.map((tool) => tool.name)).toEqual(["start_background_task"]);
    expect(scoped.tools?.[0]?.functionDeclarations[0]?.description).toContain("Delegate meaningful work");
    expect(buildGeminiLiveConnectConfig("test instruction", [])).not.toHaveProperty("tools");
  });

  it("reports actual Gemini instruction sizes and modes without exposing setup content", async () => {
    const debug = vi.fn();
    const connect = vi.fn().mockResolvedValue({});
    const privateText = "Текст для проверки.";
    const marker = "0123456789abcdef0123456789abcdef";
    const adapter = new GeminiLiveAdapter(testGeminiConfig(), undefined, {
      promptMode: "custom", promptText: privateText,
    }, { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() });
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
    await adapter.connect({
      ...testConnectParams(),
      systemInstruction: `[HERMES_LIVE_TASK_EVENT_V1:${marker}]`,
      availableTools: ["continue_hermes_conversation", "music_status", "get_current_speaker"],
      conversationalDelegation: true, streamingConversation: true,
    });
    const config = connect.mock.calls[0][0].config;
    const declarationsJson = JSON.stringify(config.tools[0].functionDeclarations);
    expect(debug).toHaveBeenCalledExactlyOnceWith("Gemini Live instruction setup", expect.objectContaining({
      promptMode: "custom", agentTurn: "streaming", directMusic: true, speakerId: true,
      systemInstructionChars: [...config.systemInstruction].length,
      systemInstructionBytes: Buffer.byteLength(config.systemInstruction),
      declarationCount: 3, declarationChars: [...declarationsJson].length, declarationBytes: Buffer.byteLength(declarationsJson),
    }));
    expect(JSON.stringify(debug.mock.calls)).not.toContain(privateText);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(marker);
  });

  it.each(["spoken", "instruction", "scheduled"] as const)("describes music constraints without duplicating speech rules (%s)", (delivery) => {
    const config = buildGeminiLiveConnectConfig("test", DIRECT_MUSIC_TOOLS, undefined, false, false, delivery);
    const declarations = config.tools![0]!.functionDeclarations;
    expect(declarations.map(({ name }) => name)).toEqual(DIRECT_MUSIC_TOOLS);
    const encoded = JSON.stringify(declarations);
    expect(encoded).toContain("for an unnamed album set media_type=album");
    expect(encoded).toContain("Track searches only");
    expect(encoded).toContain("Untitled default playback only supports replace");
    expect(encoded).toContain("Destination speaker; required for transfer");
    expect(encoded).toContain("Nonnegative seconds; required for seek");
    expect(encoded).toContain("Required for shuffle");
    expect(encoded).toContain("Required for repeat");
    expect(encoded).toContain("Incompatible with queue=true or resolve_pending=true");
    expect(encoded).toContain("Seek acceptance does not verify the actual position");
    expect(encoded).not.toMatch(/spoken preamble|announce success/u);
    expect(config.systemInstruction).toMatch(/delegate only the lookup.*play the exact match once/u);
    expect(config.systemInstruction).toMatch(/may fall back to an interactive read.*safe pre-write failure in the background/u);
    expect(config.systemInstruction).toContain("confirmed effects, accepted handoffs, errors, and unknown outcomes");
    expect(config.systemInstruction.match(/without a spoken preamble/gu)).toHaveLength(1);
    expect(encoded.includes("report_result")).toBe(delivery !== "spoken");
    expect(config.systemInstruction.includes("say nothing about a confirmed success")).toBe(delivery !== "spoken");
  });

  it.each([false, true])("declares the Agent result contract without restating routing or speech (streaming=%s)", (streaming) => {
    const config = buildGeminiLiveConnectConfig(
      "test", ["continue_hermes_conversation", "start_background_task", "get_background_task"], undefined, true, streaming,
    );
    const [agent, startTask, getTask] = config.tools![0]!.functionDeclarations;
    expect(agent!.description).toContain(streaming ? "answer fragments or a complete answer" : "final answer or error");
    expect(JSON.stringify(agent)).not.toMatch(/acknowledge|whenever|current information/u);
    expect(JSON.stringify(startTask)).toContain("with no dispatch attempt; omit message and recent_voice_context");
    expect(JSON.stringify(getTask)).toContain("Include bounded retained output");
  });

  it("schedules only confirmed unrequested music actions silently on Gemini 3.8 Live", async () => {
    const sendToolResponse = vi.fn();
    const connect = vi.fn().mockResolvedValue({ sendToolResponse });
    const calls = vi.fn<(event: LiveModelEvent) => void>();
    const adapter = new GeminiLiveAdapter(testGeminiConfig({ model: "models/gemini-3.8-live" }));
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
    const live = await adapter.connect({
      ...testConnectParams(),
      callbacks: { onEvent: calls },
      silentMusicSuccess: true,
      conversationalDelegation: true,
      availableTools: [...DIRECT_MUSIC_TOOLS, "continue_hermes_conversation", "start_background_task"],
    });
    const config = connect.mock.calls[0][0].config;
    expect(config.systemInstruction).toContain("without a spoken preamble");
    expect(config.systemInstruction).toContain("handoffs, and other parts of a combined request");
    const declarations = config.tools[0].functionDeclarations;
    expect(declarations.filter((tool: { behavior?: string }) => tool.behavior === "NON_BLOCKING")
      .map((tool: { name: string }) => tool.name)).toEqual([
      "continue_hermes_conversation", "music_play", "music_control", "music_volume",
    ]);
    expect(declarations.find((tool: { name: string }) => tool.name === "music_play")).toMatchObject({
      description: "Find and play music.",
      parametersJsonSchema: { properties: { report_result: { type: "boolean" } } },
    });
    for (const [index, [name, args, response, scheduling]] of ([
      ["music_play", {}, { ok: true, confirmed: true }, "SILENT"],
      ["music_control", {}, { ok: true, confirmed: true }, "SILENT"],
      ["music_volume", { report_result: false }, { ok: true, confirmed: true }, "SILENT"],
      ["music_play", { report_result: true }, { ok: true, confirmed: true }, "WHEN_IDLE"],
      ["music_play", {}, { ok: true, accepted: true, confirmed: false }, "WHEN_IDLE"],
      ["music_play", {}, { ok: true, delegated: true }, "WHEN_IDLE"],
      ["music_control", {}, { ok: false, code: "choose_player" }, "WHEN_IDLE"],
      ["music_control", {}, { ok: false, code: "outcome_unknown" }, "WHEN_IDLE"],
      ["music_volume", {}, { ok: false, code: "unavailable" }, "WHEN_IDLE"],
      ["music_status", {}, { ok: true, track: "Music" }, undefined],
      ["start_background_task", {}, { ok: true }, undefined],
      ["continue_hermes_conversation", {}, { ok: true }, "WHEN_IDLE"],
    ] as const).entries()) {
      const id = `call_${index}`;
      await live.sendToolResponse(receiveToolCall(connect.mock.calls[0][0], calls, { id, name, args }), response);
      expect(sendToolResponse).toHaveBeenLastCalledWith({
        functionResponses: [{ id, name, response, ...(scheduling ? { scheduling, willContinue: false } : {}) }],
      });
    }
  });

  it.each([
    ["3.8 default behavior", { model: "gemini-3.8-live" }, false],
    ["3.1 Flash", {}, true],
    ["3.8 Extended Thinking", { model: "gemini-3.8-live-extended-thinking" }, true],
    ["2.5 Flash", { model: "gemini-2.5-flash-native-audio-preview-12-2025" }, true],
    ["Vertex", { model: "gemini-3.8-live", enterprise: true, project: "fixture-project" }, true],
    ["other API version", { model: "gemini-3.8-live", apiVersion: "v1alpha" }, true],
  ] as const)("preserves declaration and wire scheduling on %s", async (_label, config, silentMusicSuccess) => {
    const sendToolResponse = vi.fn();
    const connect = vi.fn().mockResolvedValue({ sendToolResponse });
    const calls = vi.fn<(event: LiveModelEvent) => void>();
    const adapter = new GeminiLiveAdapter(testGeminiConfig(config));
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
    const live = await adapter.connect({
      ...testConnectParams(), availableTools: ["music_play"], silentMusicSuccess, callbacks: { onEvent: calls },
    });
    const sessionConfig = connect.mock.calls[0][0].config;
    const [tool] = sessionConfig.tools[0].functionDeclarations;
    expect(tool).not.toHaveProperty("behavior");
    expect(Boolean(tool.parametersJsonSchema.properties.report_result)).toBe(silentMusicSuccess);
    expect(sessionConfig.systemInstruction.includes("unless the user explicitly asks to hear the result")).toBe(silentMusicSuccess);
    const call = receiveToolCall(connect.mock.calls[0][0], calls, { id: "music", name: "music_play", args: {} });
    await live.sendToolResponse(call, { ok: true });
    expect(sendToolResponse).toHaveBeenCalledWith({
      functionResponses: [{ id: "music", name: "music_play", response: { ok: true } }],
    });
  });

  it("sends one final Gemini tool response or silently closes a cancelled interactive call", async () => {
    const sendToolResponse = vi.fn();
    const connect = vi.fn().mockResolvedValue({ sendToolResponse });
    const calls = vi.fn<(event: LiveModelEvent) => void>();
    const adapter = new GeminiLiveAdapter(testGeminiConfig());
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
    const live = await adapter.connect({
      ...testConnectParams(),
      callbacks: { onEvent: calls },
      conversationalDelegation: true,
      availableTools: ["continue_hermes_conversation", "start_background_task"],
    });
    const declarations = connect.mock.calls[0][0].config.tools[0].functionDeclarations;
    expect(declarations[0]).toMatchObject({
      name: "continue_hermes_conversation",
      behavior: "NON_BLOCKING",
      description: expect.stringContaining("returns a final answer or error"),
      parametersJsonSchema: {
        properties: { message: { description: expect.stringContaining("part of the current request assigned to Hermes") } },
      },
    });
    expect(declarations[1]).toMatchObject({
      name: "start_background_task",
      description: expect.stringContaining("durable background task"),
      parametersJsonSchema: {
        properties: { voice_delivery: { enum: ["offer", "confirmation", "automatic", "silent"] } },
      },
    });
    expect(declarations[1]).not.toHaveProperty("behavior");
    const call = { id: "live_call", name: "continue_hermes_conversation", args: {} };
    const settings = connect.mock.calls[0][0];
    await live.sendToolResponse(receiveToolCall(settings, calls, call), { ok: true, message: "Final answer" });
    await live.sendToolResponse(receiveToolCall(settings, calls, { ...call, id: "cancelled_call" }),
      { ok: false, cancelled: true }, { silent: true });
    expect(sendToolResponse.mock.calls.map(([payload]) => payload.functionResponses)).toEqual([
      [{ id: "live_call", name: call.name, response: { ok: true, message: "Final answer" }, scheduling: "WHEN_IDLE", willContinue: false }],
      [{ id: "cancelled_call", name: call.name, response: { ok: false, cancelled: true }, scheduling: "SILENT", willContinue: false }],
    ]);
    expect(normalizeGeminiLiveMessage({ voiceActivity: { voiceActivityType: "ACTIVITY_START" } }, true, true))
      .toEqual([{ type: "conversation_input_started" }]);
  });

  it("pins official Gemini endpoints and ignores ambient SDK endpoint overrides", () => {
    const names = [
      "GOOGLE_GEMINI_BASE_URL",
      "GOOGLE_VERTEX_BASE_URL",
      "GOOGLE_GENAI_USE_ENTERPRISE",
      "GOOGLE_GENAI_USE_VERTEXAI",
    ] as const;
    const previous = new Map(names.map((name) => [name, process.env[name]]));
    process.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:9/gemini-credential-target";
    process.env.GOOGLE_VERTEX_BASE_URL = "http://127.0.0.1:9/vertex-credential-target";
    process.env.GOOGLE_GENAI_USE_ENTERPRISE = "true";
    process.env.GOOGLE_GENAI_USE_VERTEXAI = "true";

    try {
      const developerConfig = testGeminiConfig({ enterprise: false, apiKey: "endpoint-sensitive-key" });
      expect(buildGeminiClientOptions(developerConfig)).toMatchObject({
        enterprise: false,
        apiKey: "endpoint-sensitive-key",
        httpOptions: { baseUrl: "https://generativelanguage.googleapis.com/" },
      });
      const developerClient = (new GeminiLiveAdapter(developerConfig) as any).createClient();
      expect(developerClient.apiClient.isVertexAI()).toBe(false);
      expect(developerClient.apiClient.getBaseUrl()).toBe("https://generativelanguage.googleapis.com/");
      expect(developerClient.apiClient.getWebsocketBaseUrl()).toBe("wss://generativelanguage.googleapis.com/");

      const vertexConfig = testGeminiConfig({
        enterprise: true,
        apiKey: undefined,
        project: "demo-project",
        location: "us-central1",
      });
      expect(buildGeminiClientOptions(vertexConfig)).toMatchObject({
        enterprise: true,
        project: "demo-project",
        location: "us-central1",
        httpOptions: { baseUrl: "https://us-central1-aiplatform.googleapis.com/" },
      });
      const vertexClient = (new GeminiLiveAdapter(vertexConfig) as any).createClient();
      expect(vertexClient.apiClient.isVertexAI()).toBe(true);
      expect(vertexClient.apiClient.getBaseUrl()).toBe("https://us-central1-aiplatform.googleapis.com/");
      expect(vertexClient.apiClient.getWebsocketBaseUrl()).toBe("wss://us-central1-aiplatform.googleapis.com/");

      expect(officialGeminiApiBaseUrl({ enterprise: true, location: "global" }))
        .toBe("https://aiplatform.googleapis.com/");
      expect(officialGeminiApiBaseUrl({ enterprise: true, location: "eu" }))
        .toBe("https://aiplatform.eu.rep.googleapis.com/");
    } finally {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("serializes successive Gemini Live fragments on one NON_BLOCKING call and closes it silently", async () => {
    const sendToolResponse = vi.fn();
    const connect = vi.fn().mockResolvedValue({ sendToolResponse });
    const adapter = new GeminiLiveAdapter(testGeminiConfig());
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
    const onEvent = vi.fn();
    const session = await adapter.connect({
      ...testConnectParams(),
      callbacks: { onEvent },
      conversationalDelegation: true,
      streamingConversation: true,
      availableTools: ["continue_hermes_conversation"],
    });
    expect(connect.mock.calls[0][0].config.tools[0].functionDeclarations[0]).toMatchObject({
      behavior: "NON_BLOCKING", description: expect.stringContaining("returns answer fragments or a complete answer"),
    });
    connect.mock.calls[0][0].callbacks.onmessage({
      toolCall: { functionCalls: [{ id: "live_call", name: "continue_hermes_conversation", args: {} }] },
    });
    const { call } = onEvent.mock.calls[0][0];
    await session.sendToolResponse(call, { ok: true, message: "First." }, { willContinue: true });
    await session.sendToolResponse(call, { ok: true, message: "Second." }, { willContinue: true });
    await session.sendToolResponse(call, {}, { silent: true });
    expect(sendToolResponse.mock.calls.map(([payload]) => payload.functionResponses[0])).toEqual([
      { id: call.id, name: call.name, response: { ok: true, message: "First." }, scheduling: "WHEN_IDLE", willContinue: true },
      { id: call.id, name: call.name, response: { ok: true, message: "Second." }, scheduling: "WHEN_IDLE", willContinue: true },
      { id: call.id, name: call.name, response: {}, scheduling: "SILENT", willContinue: false },
    ]);
  });

  it("replays bounded mic input on a new socket and fences all callbacks and tool writes from the old one", async () => {
    const onEvent = vi.fn();
    const onClose = vi.fn();
    const onError = vi.fn();
    const sockets: Array<{
      callbacks: { onmessage: (event: unknown) => void; onclose: (event: unknown) => void; onerror: (event: unknown) => void };
      sendToolResponse: ReturnType<typeof vi.fn>;
      sendRealtimeInput: ReturnType<typeof vi.fn>;
      close: () => void;
    }> = [];
    const connect = vi.fn(({ callbacks }) => {
      const socket = { callbacks, sendToolResponse: vi.fn(), sendRealtimeInput: vi.fn(),
        close: () => callbacks.onclose({ code: 1000 }) };
      sockets.push(socket);
      return Promise.resolve(socket);
    });
    const adapter = new GeminiLiveAdapter(testGeminiConfig());
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: { connect } });
    const session = await adapter.connect({
      ...testConnectParams(), conversationalDelegation: true, streamingConversation: true,
      callbacks: { onEvent, onClose, onError },
    });
    const tool = { toolCall: { functionCalls: [{ id: "reused", name: "continue_hermes_conversation", args: {} }] } };
    const retired = sockets[0]!;
    retired.callbacks.onmessage(tool);
    const oldCall = onEvent.mock.lastCall![0].call;
    const audio = { data: "AAE=", mimeType: "audio/pcm;rate=16000" };
    await session.sendRealtimeAudio({ ...audio, data: "AQE=" });
    await session.sendRealtimeAudio(audio);
    retired.callbacks.onmessage({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "0.0000625s" } });
    const recovery = session.restartStreamingSession!(true);
    const nextInput = session.sendRealtimeAudio({ ...audio, data: "AAI=" });
    retired.callbacks.onmessage({ serverContent: { interrupted: true, turnComplete: true } });
    retired.callbacks.onmessage({ toolCallCancellation: { ids: ["reused"] } });
    retired.callbacks.onmessage({ serverContent: { outputTranscription: { text: "late" } } });
    retired.callbacks.onerror(new Error("late"));
    await recovery;
    await nextInput;
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    const replacement = sockets[1]!;
    expect(replacement.sendRealtimeInput.mock.calls.map(([input]) => input.audio.data)).toEqual(["AAE=", "AAI="]);
    replacement.callbacks.onmessage(tool);
    const newCall = onEvent.mock.lastCall![0].call;
    expect(newCall.id).not.toEqual(oldCall.id);
    await expect(session.sendToolResponse(oldCall, {}, { silent: true })).resolves.toBe(false);
    await session.sendToolResponse(newCall, {}, { silent: true });
    expect(retired.sendToolResponse).not.toHaveBeenCalled();
    expect(replacement.sendToolResponse.mock.lastCall![0].functionResponses[0]).toMatchObject({
      id: "reused", scheduling: "SILENT", willContinue: false,
    });
    await session.restartStreamingSession!(false);
    expect(sockets[2]!.sendRealtimeInput).not.toHaveBeenCalled();
    await session.close();
  });

  it("moves unsent microphone input past a second cut without waiting for retired preroll", async () => {
    const stalledPreroll = deferred<void>();
    const transports: Array<{ settings: LiveConnectParameters; sendRealtimeInput: ReturnType<typeof vi.fn> }> = [];
    const adapter = new GeminiLiveAdapter(testGeminiConfig());
    vi.spyOn(adapter as any, "createClient").mockReturnValue({ live: {
      async connect(settings: LiveConnectParameters) {
        const sendRealtimeInput = vi.fn();
        if (transports.length === 1) sendRealtimeInput.mockImplementation(() => stalledPreroll.promise);
        transports.push({ settings, sendRealtimeInput });
        return { sendRealtimeInput, close: () => settings.callbacks.onclose?.({} as CloseEvent) };
      },
    } });
    const session = await adapter.connect(testConnectParams());
    try {
      const mimeType = "audio/pcm;rate=16000";
      await session.sendRealtimeAudio({ data: "AQE=", mimeType });
      transports[0]!.settings.callbacks.onmessage({
        voiceActivity: { type: "ACTIVITY_START", audioOffset: "0s" },
      } as unknown as LiveServerMessage);
      const firstCut = session.restartStreamingSession!(true);
      await vi.waitFor(() => expect(transports[1]!.sendRealtimeInput).toHaveBeenCalledOnce());
      const unsent = session.sendRealtimeAudio({ data: "AgI=", mimeType });
      await session.restartStreamingSession!(false);
      await unsent;
      expect(transports[1]!.sendRealtimeInput).toHaveBeenCalledOnce();
      expect(transports[2]!.sendRealtimeInput).toHaveBeenCalledExactlyOnceWith({ audio: { data: "AgI=", mimeType } });
      stalledPreroll.resolve();
      await firstCut;
    } finally {
      stalledPreroll.resolve();
      await session.close();
    }
  });

  it("signals streaming input end and suppresses media packed with an interruption", () => {
    expect(normalizeGeminiLiveMessage({ voiceActivity: { voiceActivityType: "ACTIVITY_END" } }, true, true, true))
      .toEqual([{ type: "conversation_input_stopped" }]);
    expect(normalizeGeminiLiveMessage({
      toolCallCancellation: { ids: ["live_call"] },
      serverContent: {
        interrupted: true, turnComplete: true,
        outputTranscription: { text: "Discard this" },
        modelTurn: { parts: [{ inlineData: { data: "AAA=" } }] },
      },
    }, true, true, true)).toEqual([
      { type: "tool_call_cancelled", callIds: ["live_call"] },
      { type: "response", status: "cancelled", turnComplete: true },
    ]);
  });

  it("suppresses interrupted media in non-streaming relay conversations too", () => {
    expect(normalizeGeminiLiveMessage({
      serverContent: {
        interrupted: true,
        outputTranscription: { text: "Old output" },
        modelTurn: { parts: [{ inlineData: { data: "AAA=" } }] },
      },
    })).toEqual([{ type: "response", status: "cancelled" }]);
  });

  it("accepts the Developer API's actual SDK voice activity shape in streaming mode", () => {
    const forward = vi.fn();
    const onMessage = createGeminiLiveEventForwarder(forward, true, true, true);
    onMessage({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "3.160s" } });
    onMessage({ serverContent: { inputTranscription: { text: "le" } } });
    onMessage({ voiceActivity: { type: "ACTIVITY_END", audioOffset: "4.160s" } });
    expect(forward.mock.calls.flat()).toEqual([
      { type: "conversation_input_started", audioOffsetMs: 3_160 },
      { type: "text", speaker: "user", text: "le", audioTranscript: true },
      { type: "conversation_input_stopped" },
    ]);
  });

  it.each([false, true])("forwards Gemini activity to conversation and opted-in ducking (streaming: %s)", (streaming) => {
    const start = { voiceActivity: { type: "ACTIVITY_START", audioOffset: "3.016s" } };
    const end = { voiceActivity: { type: "ACTIVITY_END", audioOffset: "4.125s" } };
    const expectedStart = [{ type: "conversation_input_started", audioOffsetMs: 3_016 }];
    const expectedEnd = [{ type: "conversation_input_stopped" }];
    expect(normalizeGeminiLiveMessage(start, false, true, streaming)).toEqual(expectedStart);
    expect(normalizeGeminiLiveMessage(end, false, true, streaming)).toEqual(expectedEnd);
    expect(normalizeGeminiLiveMessage(start, false, true, streaming, true)).toEqual([
      { type: "ducking_speech_activity", activity: "ACTIVITY_START", audioOffsetMs: 3_016 }, ...expectedStart,
    ]);
    expect(normalizeGeminiLiveMessage(end, false, true, streaming, true)).toEqual([
      { type: "ducking_speech_activity", activity: "ACTIVITY_END", audioOffsetMs: 4_125 }, ...expectedEnd,
    ]);
  });

  it("accepts normalized activity and ignores invalid or absent offsets", () => {
    expect(normalizeGeminiLiveMessage(
      { voice_activity: { voice_activity_type: "ACTIVITY_START", audio_offset: "0s" } }, false, false, false, true,
    )).toEqual([{ type: "ducking_speech_activity", activity: "ACTIVITY_START", audioOffsetMs: 0 }]);
    for (const audioOffset of [undefined, "-1s", "unexpected input"]) {
      expect(normalizeGeminiLiveMessage(
        { voiceActivity: { voiceActivityType: "ACTIVITY_END", audioOffset } }, false, false, false, true,
      )).toEqual([{ type: "ducking_speech_activity", activity: "ACTIVITY_END" }]);
    }
  });

  it("emits one response start per Gemini turn before assistant output", () => {
    const events: any[] = [];
    const forward = createGeminiLiveEventForwarder((event) => events.push(event));

    forward({ serverContent: { outputTranscription: { text: "Hello", finished: false } } });
    forward({ serverContent: { outputTranscription: { text: " there", finished: true } } });
    forward({ serverContent: { turnComplete: true } });
    forward({ serverContent: { outputTranscription: { text: "Next turn", finished: true }, turnComplete: true } });

    expect(events.filter((event) => event.type === "response" && event.status === "started")).toHaveLength(2);
    expect(events[0]).toEqual({ type: "response", status: "started" });
    expect(events).toContainEqual({ type: "response", status: "completed" });
  });

  it("normalizes function calls from Gemini toolCall messages", () => {
    const events = normalizeGeminiLiveMessage({
      toolCall: {
        functionCalls: [{ id: "call_1", name: "start_hermes_run", args: { message: "hello" } }],
      },
    });

    expect(events).toContainEqual({
      type: "tool_call",
      call: { id: "call_1", name: "start_hermes_run", args: { message: "hello" } },
    });
  });

  it("normalizes Gemini tool-call cancellation ids", () => {
    expect(
      normalizeGeminiLiveMessage({
        toolCallCancellation: { ids: ["call_1", "call_2"] },
      }),
    ).toEqual([{ type: "tool_call_cancelled", callIds: ["call_1", "call_2"] }]);

    expect(
      normalizeGeminiLiveMessage({
        tool_call_cancellation: { ids: ["call_snake"] },
      }),
    ).toEqual([{ type: "tool_call_cancelled", callIds: ["call_snake"] }]);
  });

  it("preserves malformed Gemini tool-call cancellations for fail-closed gateway validation", () => {
    expect(
      normalizeGeminiLiveMessage({
        toolCallCancellation: { ids: ["call_1", 2] },
      }),
    ).toEqual([{ type: "tool_call_cancelled", callIds: [] }]);
  });

  it("normalizes text and audio parts", () => {
    const events = normalizeGeminiLiveMessage({
      serverContent: {
        modelTurn: {
          parts: [{ text: "hello" }, { inlineData: { data: "abc", mimeType: "audio/pcm;rate=24000" } }],
        },
      },
    });

    expect(events).toContainEqual({ type: "text", text: "hello" });
    expect(events).toContainEqual({ type: "audio", audio: { data: "abc", mimeType: "audio/pcm;rate=24000" } });
    expect(events).toHaveLength(2);
  });

  it("normalizes top-level Gemini audio data", () => {
    const events = normalizeGeminiLiveMessage({
      data: "base64-audio",
      serverContent: { turnComplete: true },
    });

    expect(events).toContainEqual({
      type: "audio",
      audio: { data: "base64-audio", mimeType: "audio/pcm;rate=24000" },
    });
    expect(events).toHaveLength(2);
    expect(events).toContainEqual({ type: "response", status: "completed" });
  });

  it("emits SDK inline audio once instead of repeating the data getter", () => {
    const message = new LiveServerMessage();
    message.serverContent = {
      modelTurn: {
        role: "model",
        parts: [
          { inlineData: { data: "YQ==", mimeType: "audio/pcm;rate=24000" } },
          { inlineData: { data: "Yg==", mimeType: "audio/pcm;rate=24000" } },
        ],
      },
    };

    expect(message.data).toBe("YWI=");
    expect(normalizeGeminiLiveMessage(message).filter((event) => event.type === "audio")).toEqual([
      { type: "audio", audio: { data: "YQ==", mimeType: "audio/pcm;rate=24000" } },
      { type: "audio", audio: { data: "Yg==", mimeType: "audio/pcm;rate=24000" } },
    ]);
  });

  it("does not duplicate parts when Gemini exposes camelCase and snake_case aliases", () => {
    const parts = [{ inlineData: { data: "YQ==", mimeType: "audio/pcm;rate=24000" } }];

    const events = normalizeGeminiLiveMessage({
      serverContent: { modelTurn: { parts } },
      server_content: { model_turn: { parts } },
    });

    expect(events.filter((event) => event.type === "audio")).toEqual([
      { type: "audio", audio: { data: "YQ==", mimeType: "audio/pcm;rate=24000" } },
    ]);
  });

  it("normalizes input and output transcriptions with speaker and final metadata", () => {
    const events = normalizeGeminiLiveMessage({
      serverContent: {
        inputTranscription: { text: "What time is it?", finished: true },
        outputTranscription: { text: "It is noon.", finished: false },
      },
    });

    expect(events).toContainEqual({
      type: "text",
      speaker: "user",
      text: "What time is it?",
      final: true,
    });
    expect(events).toContainEqual({
      type: "text",
      speaker: "assistant",
      text: "It is noon.",
      final: false,
    });
  });

  it("normalizes interim input transcription as a non-final user delta", () => {
    expect(
      normalizeGeminiLiveMessage({
        server_content: {
          interim_input_transcription: { text: "What ti", finished: true },
        },
      }),
    ).toContainEqual({ type: "text", speaker: "user", text: "What ti", final: false });
  });

  it("falls back to interim text while the standard input transcript is empty", () => {
    expect(
      normalizeGeminiLiveMessage({
        serverContent: {
          inputTranscription: { text: "", finished: false },
          interimInputTranscription: { text: "Still speaking", finished: false },
        },
      }),
    ).toContainEqual({ type: "text", speaker: "user", text: "Still speaking", final: false });
  });

  it("does not duplicate authoritative transcriptions through interim or model text", () => {
    const events = normalizeGeminiLiveMessage({
      serverContent: {
        inputTranscription: { text: "Hello", finished: true },
        interimInputTranscription: { text: "Hello", finished: false },
        outputTranscription: { text: "Hi there", finished: true },
        modelTurn: { parts: [{ text: "Hi there" }] },
      },
    });

    expect(events.filter((event) => event.type === "text")).toEqual([
      { type: "text", speaker: "user", text: "Hello", final: true },
      { type: "text", speaker: "assistant", text: "Hi there", final: true },
    ]);
  });

  it("normalizes Gemini interruption lifecycle", () => {
    expect(normalizeGeminiLiveMessage({ serverContent: { interrupted: true } })).toContainEqual({
      type: "response",
      status: "cancelled",
    });
  });

  it("still unwraps SDK or event wrappers whose data field contains a message object", () => {
    const events = normalizeGeminiLiveMessage({
      data: {
        serverContent: {
          modelTurn: {
            parts: [{ text: "wrapped hello" }],
          },
        },
      },
    });

    expect(events).toContainEqual({ type: "text", text: "wrapped hello" });
  });

  it("builds Gemini audio input at the Gemini sample rate", () => {
    const input = Buffer.alloc(48).toString("base64");

    expect(buildGeminiRealtimeAudioInput({ data: input, mimeType: "audio/pcm;rate=24000" }).audio.mimeType).toBe(
      "audio/pcm;rate=16000",
    );
  });

  it("builds Gemini text turns for sendClientContent", () => {
    expect(buildGeminiTextTurn("hello")).toEqual({
      turns: [{ role: "user", parts: [{ text: "hello" }] }],
      turnComplete: true,
    });
  });

  it("sends live text through realtime input before client-content history", async () => {
    const sdkSession = {
      sendRealtimeInput: vi.fn(async () => undefined),
      sendClientContent: vi.fn(async () => undefined),
    };
    const session = new GeminiLiveSession(sdkSession, confirmedClose());

    await session.sendText("hello");

    expect(buildGeminiRealtimeTextInput("hello")).toEqual({ text: "hello" });
    expect(sdkSession.sendRealtimeInput).toHaveBeenCalledWith({ text: "hello" });
    expect(sdkSession.sendClientContent).not.toHaveBeenCalled();
  });

  it("sends the authenticated task marker through Gemini 3.1 realtime text input as best effort", async () => {
    const sdkSession = {
      sendRealtimeInput: vi.fn(async () => undefined),
      sendClientContent: vi.fn(async () => undefined),
    };
    const session = new GeminiLiveSession(sdkSession, confirmedClose());
    const notification = {
      context: "[HERMES_LIVE_TASK_EVENT_V1:0123456789abcdef0123456789abcdef] Task finished.",
      announcement: "Task finished.",
      rawOutput: "private Hermes output",
    } as any;

    await session.sendTaskNotification(notification);

    expect(sdkSession.sendRealtimeInput).toHaveBeenCalledOnce();
    expect(sdkSession.sendRealtimeInput).toHaveBeenCalledWith({ text: notification.context });
    expect(sdkSession.sendClientContent).not.toHaveBeenCalled();
    const rendered = JSON.stringify(sdkSession.sendRealtimeInput.mock.calls[0]);
    expect(rendered).not.toContain(notification.rawOutput);
    expect(buildGeminiTaskNotificationInput(notification)).toEqual(
      buildGeminiRealtimeTextInput(notification.context),
    );
  });

  it.each([
    ["invalid context", { context: "marker\nforged", announcement: "Done." }],
    ["invalid announcement", { context: "marker", announcement: "Done.\u0000" }],
  ])("rejects a task notification with %s before calling the Gemini SDK", async (_label, notification) => {
    const sdkSession = {
      sendRealtimeInput: vi.fn(async () => undefined),
      sendClientContent: vi.fn(async () => undefined),
    };
    const session = new GeminiLiveSession(sdkSession, confirmedClose());

    await expect(session.sendTaskNotification(notification)).rejects.toThrow(/Task notification/);
    expect(sdkSession.sendClientContent).not.toHaveBeenCalled();
    expect(sdkSession.sendRealtimeInput).not.toHaveBeenCalled();
  });

  it("fails closed rather than misusing client-content history for a Gemini 3.1 notification", async () => {
    const sdkSession = { sendClientContent: vi.fn(async () => undefined) };
    const session = new GeminiLiveSession(sdkSession, confirmedClose());

    await expect(session.sendTaskNotification({
      context: "[HERMES_LIVE_TASK_EVENT_V1:0123456789abcdef0123456789abcdef] Done.",
      announcement: "Done.",
    })).rejects.toThrow("does not support realtime text input");
    expect(sdkSession.sendClientContent).not.toHaveBeenCalled();
  });

  it("does not accept a Gemini notification until realtime input accepts it", async () => {
    const sdkError = new Error("Gemini realtime input rejected the marker");
    const sdkSession = {
      sendRealtimeInput: vi.fn(async () => {
        throw sdkError;
      }),
      sendClientContent: vi.fn(async () => undefined),
    };
    const session = new GeminiLiveSession(sdkSession, confirmedClose());

    await expect(session.sendTaskNotification({
      context: "[HERMES_LIVE_TASK_EVENT_V1:0123456789abcdef0123456789abcdef] Done.",
      announcement: "Done.",
    })).rejects.toBe(sdkError);
    expect(sdkSession.sendRealtimeInput).toHaveBeenCalledOnce();
    expect(sdkSession.sendClientContent).not.toHaveBeenCalled();
  });

  it("does not confirm Gemini closure until the SDK reports onclose", async () => {
    const closed = deferred<void>();
    let isClosed = false;
    const closeConfirmation = {
      promise: closed.promise,
      isClosed: () => isClosed,
      confirm: () => {
        isClosed = true;
        closed.resolve();
      },
    };
    const sdkSession = { close: vi.fn() };
    const session = new GeminiLiveSession(sdkSession, closeConfirmation, 1_000);
    let settled = false;

    const firstClose = session.close().then(() => {
      settled = true;
    });
    const secondClose = session.close();
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(sdkSession.close).toHaveBeenCalledTimes(1);
    closeConfirmation.confirm();
    await Promise.all([firstClose, secondClose]);
    expect(settled).toBe(true);
  });

  it("rejects Gemini closure when the SDK never confirms onclose", async () => {
    const neverClosed = new Promise<void>(() => undefined);
    const session = new GeminiLiveSession(
      { close: vi.fn() },
      { promise: neverClosed, isClosed: () => false, confirm: () => undefined },
      10,
    );

    await expect(session.close()).rejects.toThrow("did not confirm closure within 10ms");
  });

  it("builds Gemini tool responses with the function call id", () => {
    expect(buildGeminiToolResponse({ id: "call_1", name: "start_hermes_run", args: {} }, { ok: true })).toEqual({
      functionResponses: [{ id: "call_1", name: "start_hermes_run", response: { ok: true } }],
    });
    expect(() => buildGeminiToolResponse({ name: "start_hermes_run", args: {} }, { ok: false })).toThrow(/did not include an id/);
  });

  it("fails direct adapter connects with clear credential errors", async () => {
    await expect(new GeminiLiveAdapter(testGeminiConfig({ apiKey: undefined })).connect(testConnectParams())).rejects.toThrow(
      /GEMINI_API_KEY/,
    );
    await expect(
      new GeminiLiveAdapter(testGeminiConfig({ enterprise: true, project: undefined })).connect(testConnectParams()),
    ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
    await expect(
      new GeminiLiveAdapter(testGeminiConfig({ enterprise: true, project: "unsafe/project" })).connect(testConnectParams()),
    ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
    await expect(
      new GeminiLiveAdapter(testGeminiConfig({ location: "us-central1/../../target" })).connect(testConnectParams()),
    ).rejects.toThrow(/GOOGLE_CLOUD_LOCATION/);
    await expect(
      new GeminiLiveAdapter(testGeminiConfig({ location: "a".repeat(64) })).connect(testConnectParams()),
    ).rejects.toThrow(/GOOGLE_CLOUD_LOCATION/);
    await expect(
      new GeminiLiveAdapter(testGeminiConfig({ apiVersion: "v1beta?key=secret" })).connect(testConnectParams()),
    ).rejects.toThrow(/GOOGLE_GENAI_API_VERSION/);
    await expect(
      new GeminiLiveAdapter(testGeminiConfig({ apiVersion: `v1${"1".repeat(32)}` })).connect(testConnectParams()),
    ).rejects.toThrow(/GOOGLE_GENAI_API_VERSION/);
  });
});

function testGeminiConfig(overrides: Partial<ConstructorParameters<typeof GeminiLiveAdapter>[0]> = {}): ConstructorParameters<
  typeof GeminiLiveAdapter
>[0] {
  return {
    apiKey: "test-key",
    model: "gemini-3.1-flash-live-preview",
    enterprise: false,
    location: "us-central1",
    ...overrides,
  };
}

function testConnectParams(): Parameters<GeminiLiveAdapter["connect"]>[0] {
  return {
    sessionId: "live_gemini_test",
    systemInstruction: "test",
    callbacks: { onEvent: () => undefined },
  };
}

function receiveToolCall(
  settings: LiveConnectParameters, calls: { mock: { lastCall?: [LiveModelEvent] } }, call: LiveToolCall,
): LiveToolCall {
  settings.callbacks.onmessage({ toolCall: { functionCalls: [call] } } as LiveServerMessage);
  const event = calls.mock.lastCall?.[0];
  if (event?.type !== "tool_call") throw new Error("Gemini did not forward the fixture tool call.");
  return event.call;
}

function confirmedClose() {
  return { promise: Promise.resolve(), isClosed: () => true, confirm: () => undefined };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}
