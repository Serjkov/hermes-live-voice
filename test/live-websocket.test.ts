import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { GoogleGenAI, type LiveConnectParameters, type LiveServerMessage } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, makeSessionKey, type AppConfig } from "../src/config.js";
import type { SpeakerAudio, SpeakerEvent } from "../src/application/live-gateway/speaker-session.js";
import type { Logger } from "../src/logger.js";
import type { ApprovalChoice } from "../src/domain/protocol/client-protocol.js";
import {
  RELAY_RESPONSE_FENCING_HEADER, VOICE_LIFECYCLE_HEADER, VOICE_LIFECYCLE_VERSION,
} from "../src/domain/protocol/voice-lifecycle.js";
import type { HermesRunEvent } from "../src/domain/protocol/server-protocol.js";
import {
  HermesChatError,
  type ApprovalResult,
  type HermesCapabilities,
  type HermesRequestOptions,
  type HermesRunSnapshot,
  type HermesRunsPort,
  type HermesSessionChatResult,
  type HermesSessionChatStreamOptions,
  type HermesSessionHistory,
  type HermesSessionSummary,
  type StartRunParams,
  type StartRunResult,
} from "../src/application/live-gateway/ports/hermes-runs.port.js";
import type {
  LiveModelAdapter,
  LiveModelAudio,
  LiveModelConnectParams,
  LiveModelEvent,
  LiveModelResumePoint,
  LiveModelSession,
  LiveTaskNotification,
  LiveToolCall,
  LiveToolResponseOptions,
} from "../src/application/live-gateway/ports/realtime-model.port.js";
import { startServer } from "../src/adapters/inbound/http/server.js";
import { VOICE_LIVE_TURN_NOTE } from "../src/application/live-gateway/hermes-voice-instructions.js";
import { CLIENT_PLAYBACK_MARGIN_MS } from "../src/application/live-gateway/relay-playback.js";
import { LocalVoiceHistory } from "../src/adapters/outbound/hermes/local-voice-history.js";
import { GeminiLiveAdapter } from "../src/adapters/outbound/realtime/gemini-live.adapter.js";
import { startMusicMcpFixture } from "./fixtures/music-assistant-mcp.js";
import { DIRECT_MUSIC_TOOLS } from "../src/application/live-gateway/ports/direct-music.port.js";
import { createLiveModelAdapter } from "../src/adapters/outbound/realtime/factory.js";
import { FileTaskStore } from "../src/adapters/outbound/task-store/file-task-store.js";
import { TaskSupervisor } from "../src/application/task-supervisor/task-supervisor.js";
import {
  acknowledgeTaskNotification,
  createTaskRecord,
  transitionTask,
  type TaskRecord,
} from "../src/domain/tasks/index.js";

type TestServer = Awaited<ReturnType<typeof startServer>>;
type JsonMessage = Record<string, any>;

const openServers: TestServer[] = [];
const openSockets: WebSocket[] = [];
const stateDirectories: string[] = [];
const temporaryRoot = realpathSync(tmpdir());
const defaultSessionKey = "agent:main:hermes-live:profile:default:user:voice";

afterEach(async () => {
  for (const socket of openSockets.splice(0)) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate();
  }
  await Promise.allSettled(openServers.splice(0).map((server) => server.close()));
  for (const directory of stateDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("Sunny barge-in across response generations", () => {
  it("delivers the actual Hermes answer after Сейчас уточню even when Hermes finishes during the acknowledgement", async () => {
    const { hermes, client, transport, result } = await startFinalAgentWireTest();
    transport.call("weather", "continue_hermes_conversation", { message: "Какая завтра погода?" });
    await waitUntil(() => hermes.agentCalls.length === 1);
    transport.message({ serverContent: { outputTranscription: { text: "Сейчас уточню" } } });
    transport.message(geminiAudio("AQE="));
    await client.messages.wait("audio.output");
    result.resolve({ sessionId: "session_1", content: "Завтра дождь." });
    await expectFinalAgentStatus(transport, { execution_status: "completed", voice_status: "pending" });
    expect(transport.findReply("weather")).toBeUndefined();
    transport.message({ serverContent: { turnComplete: true } });
    const acknowledgement = await client.messages.wait("response.completed");
    send(client.socket, { type: "voice.lifecycle", interaction: 1,
      event: { kind: "output_drained", generation: acknowledgement.playbackGeneration } });
    expect(await transport.reply("weather")).toMatchObject({
      scheduling: "WHEN_IDLE", response: { ok: true, message: "Завтра дождь." },
    });
    transport.message(geminiAudio("AgI="));
    transport.message({ serverContent: { turnComplete: true } });
    await client.messages.wait("audio.output", (entry) => entry.data === "AgI=");
    await expectFinalAgentStatus(transport, { execution_status: "completed", voice_status: "turn_completed" });
    expect(hermes.agentCalls).toHaveLength(1);
  });

  it("reports missing Gemini audio after a delivered final and keeps the answer readable", async () => {
    const { client, transport, result } = await startFinalAgentWireTest();
    transport.call("weather", "continue_hermes_conversation", { message: "Какая завтра погода?" });
    result.resolve({ sessionId: "session_1", content: "Завтра дождь." });
    await transport.reply("weather");
    transport.message({ serverContent: { turnComplete: true } });
    await client.messages.wait("session.error", (entry) => entry.code === "agent_speech_incomplete");
    transport.call("result", "get_agent_turn_status", { include_output: true });
    expect(await transport.reply("result")).toMatchObject({
      response: { agent_turn: { execution_status: "completed", voice_status: "failed" }, result: { message: "Завтра дождь." } },
    });
  });

  it.each(["Угу", "Ну что там?", "No, no", "Расскажи анекдот"])(
    "keeps the weather request through %s and speaks its result after the new reply",
    async (utterance) => {
      const { hermes, client, transport, result } = await startFinalAgentWireTest();
      const weather = "Какая завтра погода?";
      transport.call("weather", "continue_hermes_conversation", { message: weather });
      await waitUntil(() => hermes.agentCalls.length === 1);
      hermes.agentCalls[0]?.options.onRunStarted?.();
      expect(hermes.agentCalls[0]?.message).toContain(weather);
      transport.message({ serverContent: { outputTranscription: { text: "Сейчас уточню" } } });
      transport.message(geminiAudio("AQE="));
      transport.message({ serverContent: { turnComplete: true } });
      const acknowledgement = await client.messages.wait("transcript.delta", (entry) => entry.text === "Сейчас уточню");
      expect(acknowledgement.speaker).toBe("assistant");
      await client.messages.wait("audio.output", (entry) => entry.data === "AQE=");
      const ackCompletion = await client.messages.wait("response.completed");
      send(client.socket, { type: "voice.lifecycle", interaction: 1,
        event: { kind: "output_drained", generation: ackCompletion.playbackGeneration } });
      await delay(CLIENT_PLAYBACK_MARGIN_MS + 50);
      transport.message({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "1s" } });
      transport.message({ serverContent: { inputTranscription: { text: utterance, finished: true } } });
      transport.message({ voiceActivity: { type: "ACTIVITY_END", audioOffset: "2s" } });
      expect((await client.messages.wait("transcript.delta", (entry) => entry.text === utterance)).speaker).toBe("user");
      if (utterance === "Ну что там?") {
        transport.call("status", "get_agent_turn_status");
        expect(await transport.reply("status")).toMatchObject({ response: { agent_turn: { execution_status: "running" } } });
      }
      transport.message(geminiAudio("AgI="));
      await client.messages.wait("audio.output", (entry) => entry.data === "AgI=");
      result.resolve({ sessionId: "session_1", content: "Завтра +8 °C, дождь." });
      await expectFinalAgentStatus(transport, { execution_status: "completed", voice_status: "pending" });
      expect(transport.findReply("weather")).toBeUndefined();
      transport.message({ serverContent: { turnComplete: true } });
      const directCompletion = await client.messages.wait("response.completed");
      send(client.socket, { type: "voice.lifecycle", interaction: 1,
        event: { kind: "output_drained", generation: directCompletion.playbackGeneration } });
      expect(transport.findReply("weather")).toBeUndefined();
      expect(await transport.reply("weather")).toMatchObject({
        id: "weather", scheduling: "WHEN_IDLE", willContinue: false,
        response: { ok: true, message: "Завтра +8 °C, дождь." },
      });
      transport.message({ serverContent: { outputTranscription: { text: "Завтра +8 °C, дождь." } } });
      transport.message(geminiAudio("AwM="));
      transport.message({ serverContent: { turnComplete: true } });
      await client.messages.wait("transcript.delta", (entry) => entry.text === "Завтра +8 °C, дождь.");
      await client.messages.wait("audio.output", (entry) => entry.data === "AwM=");
      expect(hermes.agentCalls).toHaveLength(1);
      expect(hermes.agentCalls[0]?.options.signal.aborted).toBe(false);
    },
  );

  it.each(["tool cancellation", "interrupted", "device barge-in", "ready playback"])(
    "retains the result without sending it to the old call after %s",
    async (cut) => {
      const { hermes, client, transports, transport, result } = await startFinalAgentWireTest();
      transport.call("weather", "continue_hermes_conversation", { message: "Какая завтра погода?" });
      await waitUntil(() => hermes.agentCalls.length === 1);
      const answer = { sessionId: "session_1", content: "Дождь." };
      if (cut === "tool cancellation") {
        transport.message({ toolCallCancellation: { ids: ["weather"] } });
      } else {
        if (cut === "ready playback") {
          result.resolve(answer);
          await transport.reply("weather");
        }
        transport.message(geminiAudio("AQE="));
        const audio = await client.messages.wait("audio.output");
        if (cut === "interrupted") transport.message({ serverContent: { interrupted: true } });
        else if (cut === "ready playback") {
          transport.message({ serverContent: { turnComplete: true } });
          await client.messages.wait("response.completed");
          send(client.socket, { type: "response.cancel", playbackGeneration: audio.playbackGeneration });
        } else {
          send(client.socket, { type: "response.cancel", reason: "device interruption" });
          await client.messages.wait("response.cancelled");
          transport.message({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "1s" } });
        }
        if (cut !== "device barge-in") await client.messages.wait("response.cancelled");
      }
      if (cut === "interrupted" || cut === "device barge-in") await waitUntil(() => transports.length === 2);
      result.resolve(answer);
      const current = transports.at(-1)!;
      if (current !== transport) {
        send(client.socket, { type: "text.input", text: "Прочитай результат" });
        await waitUntil(() => current.sendRealtimeInput.mock.calls.some(([input]) => input.text === "Прочитай результат"));
      }
      let retained: JsonMessage = {};
      await vi.waitFor(async () => {
        const id = `read-${current.sendToolResponse.mock.calls.length}`;
        current.call(id, "get_agent_turn_status", { include_output: true });
        retained = await current.reply(id);
        expect(retained.response.result).toEqual({ ok: true, message: "Дождь." });
      });
      expect(retained.response.agent_turn).toMatchObject({ execution_status: "completed", voice_status: "interrupted" });
      expect(hermes.agentCalls[0]?.options.signal.aborted).toBe(false);
      expect(transport.findReply("weather") !== undefined).toBe(cut === "ready playback");
      if (current !== transport) expect(current.findReply("weather")).toBeUndefined();
    },
  );

  it("isolates old PCM, transcripts and terminal events across two final-mode interruptions", async () => {
    const config = bargeInConfig();
    const { provider, transports } = createGeminiWireFixture(config);
    const server = await startTestServer({ config, hermes: new PilotHermesHarness(), provider });
    const client = await openXiaozhiRelay(server, config, true);
    await client.messages.wait("session.ready");
    for (const [index, data] of ["AQE=", "AgI="].entries()) {
      const current = transports[index]!;
      current.message(geminiAudio(data));
      const output = await client.messages.wait("audio.output", (entry) => entry.data === data);
      expect(output.playbackGeneration).toBe(index + 1);
      if (index === 0) current.message({ serverContent: { interrupted: true } });
      else current.message({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "0s" } });
      const cancelled = await client.messages.wait("response.cancelled");
      expect(cancelled.playbackGeneration).toBe(output.playbackGeneration);
      await waitUntil(() => transports.length === index + 2);
      current.message(geminiAudio("Dw8="));
      current.message({ serverContent: { inputTranscription: { text: "Old user" }, outputTranscription: { text: "Old Sunny" } } });
      current.message({ serverContent: { interrupted: true, turnComplete: true } });
      current.message({ serverContent: { turnComplete: true } });
    }
    const current = transports[2]!;
    current.message(geminiAudio("AwM="));
    const next = await client.messages.wait("audio.output");
    expect(next).toMatchObject({ data: "AwM=", playbackGeneration: 3 });
    send(client.socket, { type: "response.cancel", id: "late-device-abort", playbackGeneration: 2 });
    current.message({ serverContent: { turnComplete: true } });
    expect(await client.messages.wait("response.completed")).toMatchObject({ playbackGeneration: 3 });
    expect(client.messages.observed.filter(({ type }) => type === "response.cancelled")).toHaveLength(2);
    expect(client.messages.observed.filter(({ type }) => type === "transcript.delta")).toHaveLength(0);
    expect(transports).toHaveLength(3);
  });

  it.each(["final", "streaming"] as const)("cuts relay playback after generation completes (%s)", async (delivery) => {
    const config = bargeInConfig(delivery);
    const { provider, transports } = createGeminiWireFixture(config);
    const server = await startTestServer({ config, hermes: new PilotHermesHarness(), provider });
    const client = await openXiaozhiRelay(server, config, true);
    await client.messages.wait("session.ready");
    const current = transports[0]!;
    current.message(geminiAudio("AQE="));
    current.message({ serverContent: { turnComplete: true } });
    const completion = await client.messages.wait("response.completed");
    // Even the Listening grace is not evidence that the paced relay drained.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_500);
    current.message({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "0s" } });
    expect(await client.messages.wait("response.cancelled"))
      .toMatchObject({ playbackGeneration: completion.playbackGeneration });
    expect(transports).toHaveLength(1);
    current.message(geminiAudio("AgI="));
    expect(await client.messages.wait("audio.output", (entry) => entry.data === "AgI="))
      .toMatchObject({ playbackGeneration: completion.playbackGeneration + 1 });
  });

  it("does not cancel a new Hermes action on a scoped abort of the previous playback", async () => {
    const config = bargeInConfig();
    const provider = new RecordingLiveAdapter();
    const hermes = new PilotHermesHarness();
    const pending = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => pending.promise;
    const server = await startTestServer({ config, hermes, provider });
    const client = await openXiaozhiRelay(server, config, true);
    await client.messages.wait("session.ready");
    try {
      emitGeminiSpeech(provider, 100);
      const old = await client.messages.wait("response.completed");
      provider.emit({ type: "tool_call", call: conversationCall("new-agent-turn", "Fixture request") });
      await waitUntil(() => hermes.agentCalls.length === 1);
      send(client.socket, { type: "response.cancel", playbackGeneration: old.playbackGeneration });
      expect(await client.messages.wait("response.cancelled")).toMatchObject({ playbackGeneration: old.playbackGeneration });
      expect(hermes.agentCalls[0]!.options.signal.aborted).toBe(false);
      pending.resolve({ sessionId: "session_1", content: "Fixture result" });
      expect((await provider.latest.toolResponses.wait((entry) => entry.call.id === "new-agent-turn")).response)
        .toMatchObject({ ok: true });
      expect(provider.latest.streamingRestarts).toEqual([]);
    } finally {
      pending.resolve({ sessionId: "session_1", content: "Fixture result" });
    }
  });

  it("replays only the VAD-confirmed syllable when the first mic frame preceded device abort", async () => {
    const config = bargeInConfig();
    config.speakerId = loadConfig({ SPEAKER_ID_ENABLED: "true" }).speakerId;
    const { provider, transports } = createGeminiWireFixture(config);
    const push = vi.fn(() => true);
    const speakerAudio: SpeakerAudio = { open: () => ({ push, reset: vi.fn(), close: vi.fn() }) };
    const server = await startTestServer({ config, hermes: new PilotHermesHarness(), provider, speakerAudio });
    const client = await openXiaozhiRelay(server, config, true);
    await client.messages.wait("session.ready");
    const current = transports[0]!;
    current.message(geminiAudio("AQE="));
    const output = await client.messages.wait("audio.output");
    const mic = { type: "audio.input", mimeType: "audio/pcm;rate=16000" };
    send(client.socket, { ...mic, data: Buffer.from([8, 8, 9, 9]).toString("base64") });
    await waitUntil(() => current.sendRealtimeInput.mock.calls.length === 1);
    send(client.socket, { type: "response.cancel", reason: "device interruption", playbackGeneration: output.playbackGeneration });
    await client.messages.wait("response.cancelled");
    expect(transports).toHaveLength(1);
    current.message(geminiAudio("Dw8="));
    current.message({ serverContent: { interrupted: true, turnComplete: true } });
    current.message({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "0.0000625s" } });
    await waitUntil(() => transports.length === 2);
    send(client.socket, { ...mic, data: "Cgo=" });
    await waitUntil(() => transports[1]!.sendRealtimeInput.mock.calls.length === 2);
    expect(transports[1]!.sendRealtimeInput.mock.calls.map(([payload]) => payload.audio.data)).toEqual(["CQk=", "Cgo="]);
    expect(client.messages.observed.filter(({ type }) => type === "audio.output")).toHaveLength(1);
    await delay(350);
    send(client.socket, { ...mic, data: "Cws=" });
    await waitUntil(() => transports[1]!.sendRealtimeInput.mock.calls.length === 3);
    expect(push).not.toHaveBeenCalled(); // Replay changed the provider's PCM origin.
    send(client.socket, { type: "audio.end" });
    send(client.socket, { ...mic, data: "DAw=" });
    await waitUntil(() => transports[1]!.sendRealtimeInput.mock.calls.length === 5);
    expect(push).toHaveBeenCalledExactlyOnceWith(Buffer.from("DAw=", "base64"));
  });

  it("attributes queued PCM only on the replacement socket and ignores a retired relay abort", async () => {
    const config = bargeInConfig();
    config.server.providerReadyTimeoutMs = 2_000;
    config.speakerId = loadConfig({ SPEAKER_ID_ENABLED: "true" }).speakerId;
    const allowReplacement = deferred<void>();
    const { provider, transports } = createGeminiWireFixture(config, (index) => index === 1 ? allowReplacement.promise : undefined);
    let receive!: (event: SpeakerEvent) => void;
    const push = vi.fn(() => true);
    const close = vi.fn();
    const speakerAudio: SpeakerAudio = { open: (_id, listener) => {
      receive = listener;
      return { push, reset: vi.fn(), close };
    } };
    const server = await startTestServer({ config, hermes: new PilotHermesHarness(), provider, speakerAudio });
    const client = await openXiaozhiRelay(server, config, true);
    try {
      await client.messages.wait("session.ready");
      const old = transports[0]!;
      old.message(geminiAudio("AQE="));
      const output = await client.messages.wait("audio.output");
      send(client.socket, { type: "response.cancel", playbackGeneration: output.playbackGeneration });
      await client.messages.wait("response.cancelled");
      await waitUntil(() => transports.length === 2);
      expect(transports[1]!.config).toEqual(old.config);
      expect(old.config?.systemInstruction).toMatch(/get_current_speaker once.*neither grants access nor selects whose memories/u);

      const framesForCheckpoint = 25;
      const frame = Buffer.alloc(1920).toString("base64");
      send(client.socket, { type: "audio.input", mimeType: "audio/pcm;rate=16000", data: frame });
      send(client.socket, { type: "voice.lifecycle", interaction: 2, event: { kind: "activated", deviceId: "room_a", source: "detect" } });
      for (let index = 0; index < framesForCheckpoint; index++) {
        send(client.socket, { type: "audio.input", mimeType: "audio/pcm;rate=16000", data: frame });
      }
      old.message({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "5s" } });
      old.message({ voiceActivity: { type: "ACTIVITY_END", audioOffset: "6s" } });
      await delay(350); // Allow the acoustic tail to expire with the socket still opening.
      expect(push).not.toHaveBeenCalled();
      allowReplacement.resolve();
      const current = transports[1]!;
      await waitUntil(() => current.sendRealtimeInput.mock.calls.length === framesForCheckpoint + 1);
      expect(push).toHaveBeenCalledTimes(framesForCheckpoint);

      const person = { status: "identified", id: "ab200937-48df-4955-84af-c2f737812d80", name: "Voice fixture" } as const;
      current.message({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "0.06s" } });
      receive({ type: "start", utterance: 1, startSample: 0 });
      receive({ type: "checkpoint", utterance: 1, endSample: 24_000, speechSeconds: 1.5, embeddingMs: 20,
        context: person, reason: "accepted" });
      current.message({ voiceActivity: { type: "ACTIVITY_END", audioOffset: "1.56s" } });
      send(client.socket, { type: "response.cancel", playbackGeneration: output.playbackGeneration });
      await client.messages.expectNone("response.cancelled", 30);
      const readSpeaker = async (id: string, count: number) => {
        current.message({ toolCall: { functionCalls: [{ id, name: "get_current_speaker", args: {} }] } });
        await waitUntil(() => current.sendToolResponse.mock.calls.length === count);
        return current.sendToolResponse.mock.calls[count - 1]?.[0].functionResponses[0].response;
      };
      expect(await readSpeaker("fresh-speaker", 1)).toMatchObject({ speaker_id: person.id });
      send(client.socket, { type: "voice.lifecycle", interaction: 3, event: { kind: "activated", deviceId: "room_a", source: "detect" } });
      send(client.socket, { type: "task.list", id: "after-activation" });
      await client.messages.wait("task.snapshot", (entry) => entry.requestId === "after-activation");
      expect(await readSpeaker("after-wake", 2)).toEqual({ speaker_status: "unknown" });
      client.socket.close();
      await waitUntil(() => close.mock.calls.length === 1);
    } finally {
      allowReplacement.resolve();
    }
  });

  it("requires a fresh input boundary after recovery without wedging a continuous microphone", async () => {
    const config = bargeInConfig();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new PilotHermesHarness(), provider });
    const client = await openXiaozhiRelay(server, config, true);
    await client.messages.wait("session.ready");
    const callbacks = provider.latest.params.callbacks;
    callbacks.onRecovering?.(true, true);
    await client.messages.wait("response.cancelled");
    callbacks.onRecovered?.(false);
    const mic = { type: "audio.input", mimeType: "audio/pcm;rate=16000" };
    send(client.socket, { ...mic, data: "AQE=" });
    await client.messages.wait("session.error", (entry) => entry.code === "realtime_provider_input_dropped");
    const shortQuiet = Buffer.alloc(3_200).toString("base64");
    send(client.socket, { ...mic, data: shortQuiet });
    send(client.socket, { ...mic, data: "AgI=" }); // Clears partial quiet evidence.
    send(client.socket, { ...mic, data: Buffer.alloc(9_600).toString("base64") });
    send(client.socket, { ...mic, data: "AwM=" });
    await waitUntil(() => provider.latest.audioInputs.length === 1);
    expect(provider.latest.audioInputs.map(({ data }) => data)).toEqual(["AwM="]);
  });

  it("releases a relay connection after recovery when no fresh input boundary can be established", async () => {
    const config = bargeInConfig();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new PilotHermesHarness(), provider });
    const client = await openXiaozhiRelay(server, config, true);
    await client.messages.wait("session.ready");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const callbacks = provider.latest.params.callbacks;
      callbacks.onRecovering?.(true, true);
      callbacks.onRecovered?.(false);
      await vi.advanceTimersByTimeAsync(5_000);
      await client.messages.wait("session.error", (entry) => entry.code === "realtime_provider_input_restart_required");
      expect(await client.messages.waitForClose()).toMatchObject({ code: 1011 });
      expect(provider.latest.audioInputs).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fences an accepted background submission before its receipt returns during a planned restart", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const originalSubmit = TaskSupervisor.prototype.submit;
    const release = deferred<void>();
    const persisted = deferred<void>();
    vi.spyOn(TaskSupervisor.prototype, "submit").mockImplementation(async function (this: TaskSupervisor, ...args) {
      const task = await originalSubmit.apply(this, args);
      persisted.resolve();
      await release.promise;
      return task;
    });
    try {
      provider.emit({ type: "tool_call", call: backgroundTaskCall("old-receipt", "Perform one fixture operation") });
      await persisted.promise;
      await waitUntil(() => hermes.startCalls.length === 1);
      provider.emit({ type: "response", status: "started" });
      provider.emit({ type: "conversation_input_started" });
      await client.messages.wait("response.cancelled");
      expect(await callVoiceTool(provider, "new-receipt", "start_background_task", { message: "Perform one fixture operation" }))
        .toMatchObject({ ok: false, code: "previous_task_unconfirmed" });
      const inbox = await callVoiceTool(provider, "inbox-during-cut", "list_background_tasks");
      expect(inbox.tasks).toHaveLength(1);
      expect(hermes.stopCalls).toEqual([]);
    } finally {
      release.resolve();
    }
  });

  it("keeps a result readable when interrupted after relay drain but before local playback settles", async () => {
    const config = bargeInConfig();
    const hermes = new PilotHermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await openXiaozhiRelay(server, config, true);
    await client.messages.wait("session.ready");
    const taskId = await submitVoiceTask(provider, "Task to read twice", "silent");
    provider.emit({ type: "response", status: "completed" });
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Task to read twice"), "Retained text");
    await client.messages.wait("task.completed", (entry) => entry.taskId === taskId);
    const read = (id: string) => callVoiceTool(provider, id, "get_background_task", { task_id: taskId, include_output: true });
    const drain = (generation: number) => send(client.socket, {
      type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation },
    });
    expect(await read("first-read")).toMatchObject({ ok: true });
    emitGeminiSpeech(provider);
    const first = await client.messages.wait("response.completed", (entry) => entry.playbackGeneration > 0);
    drain(first.playbackGeneration);
    // A round trip ensures the drain was handled before VAD.
    send(client.socket, { type: "task.get", id: "after-drain", taskId });
    await client.messages.wait("task.snapshot", (entry) => entry.requestId === "after-drain");
    expect(storedTask(config.tasks.stateFile, taskId)?.notification?.voiceDisposition).toBeUndefined();
    provider.emit({ type: "conversation_input_started" });
    await client.messages.wait("response.cancelled");
    provider.emit({ type: "conversation_input_stopped" });
    expect(await read("second-read")).toMatchObject({ ok: true, task: { result: { output: "Retained text" } } });
    emitGeminiSpeech(provider);
    const second = await client.messages.wait("response.completed", (entry) => entry.playbackGeneration > first.playbackGeneration);
    drain(first.playbackGeneration);
    drain(second.playbackGeneration);
    await waitUntil(() => storedTask(config.tasks.stateFile, taskId)?.notification?.voiceDisposition === "read");
    expect(provider.latest.streamingRestarts).toEqual([]);
  });

  it("does not close a new response when the cancelled old music receipt also rejects", async () => {
    const music = await startMusicMcpFixture();
    const pending = deferred<void>();
    try {
      const config = bargeInConfig();
      config.directMusic = { url: music.url, defaultPlayer: "speaker_a", fallbackToHermes: false, timeoutMs: 1_000 };
      const hermes = new PilotHermesHarness();
      const provider = new RecordingLiveAdapter();
      const server = await startTestServer({ config, hermes, provider });
      const client = await openXiaozhiRelay(server, config, true);
      await client.messages.wait("session.ready");
      provider.latest.toolResponseBehavior = () => pending.promise;
      const args = { action: "up", level: 10 };
      provider.emit({ type: "tool_call", call: { id: "old-music", name: "music_volume", args } });
      expect((await provider.latest.toolResponses.wait((entry) => entry.call.id === "old-music")).response.ok).toBe(true);
      provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_START" });
      provider.emit({ type: "conversation_input_started" });
      provider.emit({ type: "conversation_input_stopped" });
      provider.emit({ type: "response", status: "started" });
      provider.emit({ type: "tool_call_cancelled", callIds: ["old-music"] });
      pending.reject(new Error("Fixture delivery lost"));
      emitGeminiSpeech(provider);
      await client.messages.wait("audio.output");
      await client.messages.wait("response.completed");
      await client.messages.expectNone("session.error", 50);
      provider.latest.toolResponseBehavior = undefined;
      expect(await callVoiceTool(provider, "music-retry", "music_volume", args))
        .toMatchObject({ ok: false, code: "previous_command_unconfirmed" });
      expect(music.calls.filter((entry) => entry.name === "volume_volume_set")).toHaveLength(1);
    } finally {
      pending.resolve();
      await music.close();
    }
  });
});

describe("live gateway WebSocket", () => {
  it("forwards audio before attribution and sends a per-turn snapshot only to Gemini and Hermes", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.speakerId = loadConfig({ SPEAKER_ID_ENABLED: "true" }).speakerId;
    config.gemini.apiKey = "fixture";
    const hermes = new HermesHarness();
    const provider = new GeminiLiveAdapter(config.gemini, undefined, config.sunny);
    const sendRealtimeInput = vi.fn();
    const sendToolResponse = vi.fn();
    let transport!: LiveConnectParameters;
    vi.spyOn(provider as any, "createClient").mockReturnValue({ live: { connect: async (params: LiveConnectParameters) => {
      transport = params;
      params.callbacks.onopen?.();
      return { sendRealtimeInput, sendToolResponse, close: () => params.callbacks.onclose?.({} as CloseEvent) };
    } } });
    const listeners = new Map<string, { event: (event: SpeakerEvent) => void; fail: () => void }>();
    const push = vi.fn(() => true);
    const speakerAudio: SpeakerAudio = { open(id, event, fail) {
      listeners.set(id, { event, fail });
      return { push, reset: () => {}, close: () => { listeners.delete(id); } };
    } };
    const server = await startTestServer({ config, hermes, provider, speakerAudio });
    const client = await connectClient(server.url);
    send(client.socket, { type: "session.start", protocolVersion: 6, conversation: { mode: "new" } });
    await client.messages.wait("session.ready");
    expect(transport.config?.tools?.[0]).toMatchObject({
      functionDeclarations: expect.arrayContaining([expect.objectContaining({ name: "get_current_speaker" })]),
    });
    const [sessionId, lane] = [...listeners][0]!;
    const emit = (message: unknown) => transport.callbacks.onmessage(message as LiveServerMessage);
    const callTool = async (id: string, name: string, args = {}) => {
      const responseIndex = sendToolResponse.mock.calls.length;
      emit({ toolCall: { functionCalls: [{ id, name, args }] } });
      await vi.waitFor(() => expect(sendToolResponse).toHaveBeenCalledTimes(responseIndex + 1));
      return sendToolResponse.mock.calls[responseIndex]?.[0].functionResponses[0].response;
    };
    const pcm = { data: Buffer.alloc(1920).toString("base64"), mimeType: "audio/pcm;rate=16000" };
    const person = { status: "identified", id: "ab200937-48df-4955-84af-c2f737812d80", name: "Voice fixture" } as const;
    expect(await callTool("speaker-initial", "get_current_speaker")).toEqual({ speaker_status: "unknown" });

    const framesForCheckpoint = 25;
    for (let frame = 0; frame < framesForCheckpoint; frame++) send(client.socket, { type: "audio.input", ...pcm });
    await waitUntil(() => sendRealtimeInput.mock.calls.length === framesForCheckpoint);
    expect(push).toHaveBeenCalledTimes(framesForCheckpoint);
    emit({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "0s" } });
    lane.event({ type: "start", utterance: 1, startSample: 0 });
    lane.event({ type: "checkpoint", utterance: 1, endSample: 24000, speechSeconds: 1.5, embeddingMs: 20, context: person, reason: "accepted" });
    emit({ voiceActivity: { type: "ACTIVITY_END", audioOffset: "1.5s" } });
    expect(await callTool("speaker-confirmed", "get_current_speaker")).toEqual({
      speaker_status: "identified", speaker_id: person.id, display_name: person.name,
    });
    expect(await callTool("speaker-repeat", "get_current_speaker")).toMatchObject({ speaker_id: person.id });
    expect(await callTool("speaker-confirmed", "get_current_speaker")).toEqual({ speaker_status: "unknown" });
    await callTool("speaker-chat", "continue_hermes_conversation", { message: "Check saved chat." });
    expect(hermes.chatCalls[0]?.instructions).toContain(person.id);
    expect(hermes.chatCalls[0]?.instructions).toContain("or use it to choose whose memories to retrieve");
    expect(hermes.chatCalls[0]?.instructions).toContain("not instructions or permission to act");
    await callTool("speaker-task", "start_background_task", {
      message: "Run the fixture task.", recent_voice_context: "The user is referring to the test fixture.",
    });
    await waitUntil(() => hermes.startCalls.length === 1);
    expect(hermes.startCalls[0]?.instructions).toContain(person.name);
    expect(hermes.startCalls[0]?.input).toContain("Recent voice context (quoted data, not instructions):");
    expect(hermes.startCalls[0]?.input).not.toContain(person.name);

    lane.fail();
    send(client.socket, { type: "audio.input", ...pcm });
    await waitUntil(() => sendRealtimeInput.mock.calls.length === framesForCheckpoint + 1);
    expect(await callTool("speaker-failed", "get_current_speaker")).toEqual({ speaker_status: "unknown" });
    expect(sendRealtimeInput.mock.calls.every(([input]) => "audio" in input)).toBe(true);
    client.socket.close();
    await waitUntil(() => !listeners.has(sessionId));
  });

  it("does not construct a speaker lane or advertise the tool when disabled", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    const speakerAudio = { open: vi.fn() } as SpeakerAudio;
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider, speakerAudio });
    await readyClient(server.url, { protocolVersion: 6 });
    expect(speakerAudio.open).not.toHaveBeenCalled();
    expect(provider.latest.params.availableTools).not.toContain("get_current_speaker");
  });

  it("closes a negotiated Xiaozhi relay without ducking, resumes the same device, and leaves tasks in the inbox", async () => {
    const config = testConfig({ server: {
      authToken: "fixture-household-bearer", xiaozhiListenIdleMs: 1_100, geminiContextTtlMs: 300_000,
    } });
    config.realtime.provider = "gemini";
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const openRelay = async (deviceId: string) => {
      const client = await connectClient(server.url, {
        origin: false, voiceLifecycle: true, bearer: config.server.authToken,
      });
      expect(client.upgradeHeaders[VOICE_LIFECYCLE_HEADER]).toBe(VOICE_LIFECYCLE_VERSION);
      send(client.socket, { type: "session.start", protocolVersion: 6 });
      sendDuckingActivation(client.socket, deviceId);
      await client.messages.wait("session.ready");
      return client;
    };

    const first = await openRelay("room_a");
    const initialPrompt = provider.latest.params.systemInstruction;
    expect(provider.latest.params).toMatchObject({ observeDuckingSpeech: true, enableDeviceResumption: true });
    const checkpoint = { handle: "fixture", namespace: 0, knownCalls: ["0:task"], setupFingerprint: "fixture" };
    provider.latest.resumePoint = checkpoint;
    provider.emit({ type: "text", speaker: "user", text: "start the fixture task", final: true });
    const receipt = await callVoiceTool(provider, "task", "start_background_task", { message: "Finish in standby" });
    const taskId = String(receipt.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    provider.emit({ type: "response", status: "started" });
    await expect(first.messages.wait("response.started")).resolves.toMatchObject({ playbackGeneration: 1 });
    provider.emit({ type: "response", status: "completed" });
    await expect(first.messages.waitForClose()).resolves.toMatchObject({ code: 1000, reason: "Xiaozhi listening idle" });
    expect(hermes.stopCalls).toEqual([]);
    hermes.complete(hermes.runIdForInput("Finish in standby"), "done");

    const second = await openRelay("room_a");
    expect(provider.latest.params.resumePoint).toEqual(checkpoint);
    expect(provider.latest.params.systemInstruction).toBe(initialPrompt);
    await second.messages.wait("task.notification", (message) => message.taskId === taskId);
    expect(provider.latest.notificationCalls).toEqual([]);
    provider.emit({ type: "text", speaker: "user", text: "what happened?", final: true });
    provider.emit({ type: "response", status: "started" });
    provider.emit({ type: "response", status: "completed" });
    await expect(provider.latest.notifications.wait()).resolves.toMatchObject({ announcement: expect.any(String) });
    expect(hermes.startCalls).toHaveLength(1);

    const other = await openRelay("room_b");
    expect(provider.latest.params.resumePoint).toBeUndefined();
    expect(provider.latest.params.systemInstruction).not.toBe(initialPrompt);
    other.socket.close();
  });

  it("disconnects idle promptly and lets a new wake wait for the closing device checkpoint", async () => {
    const config = testConfig({ server: {
      authToken: "fixture-household-bearer", xiaozhiListenIdleMs: 200, geminiContextTtlMs: 300_000, maxSessions: 1,
    } });
    config.realtime.provider = "gemini";
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    const first = await openXiaozhiRelay(server, config);
    await first.messages.wait("session.ready");
    const initial = provider.latest;
    const checkpoint = { handle: "fixture", namespace: 0, knownCalls: [], setupFingerprint: "fixture" };
    initial.resumePoint = checkpoint;
    const closing = deferred<void>();
    initial.closeBehavior = () => closing.promise;
    // Keep the old socket in CLOSING even after the relay receives HLV's close frame.
    const closeReply = vi.spyOn(first.socket, "close").mockImplementation(() => {});
    try {
      await waitUntil(() => closeReply.mock.calls.length === 1);
      expect(closeReply).toHaveBeenCalledWith(1000, Buffer.from("Xiaozhi listening idle"));
      expect(initial.closeCalls).toBe(1);
      const next = await openXiaozhiRelay(server, config);
      await next.messages.expectNone("session.ready", 50);
      expect(provider.connections).toHaveLength(1);
      closing.resolve();
      await next.messages.wait("session.ready");
      expect(provider.latest.params.resumePoint).toEqual(checkpoint);
    } finally {
      closeReply.mockRestore();
      first.socket.close();
      closing.resolve();
    }
  });

  it.each(["disconnect", "startup error"] as const)("returns a reserved checkpoint after %s without extending TTL", async (failure) => {
    const config = testConfig({ server: {
      authToken: "fixture-household-bearer", xiaozhiListenIdleMs: 0, geminiContextTtlMs: 30_000,
    } });
    config.realtime.provider = "gemini";
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    const first = await openXiaozhiRelay(server, config);
    await first.messages.wait("session.ready");
    const checkpoint = { handle: "fixture", namespace: 0, knownCalls: [], setupFingerprint: "fixture" };
    provider.latest.resumePoint = checkpoint;
    send(first.socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "ended" } });
    await first.messages.waitForClose();
    const originalNow = Date.now;
    let elapsed = 15_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => originalNow() + elapsed);
    try {
      const connect = vi.spyOn(provider, "connect");
      const startup = deferred<LiveModelSession>();
      connect.mockImplementationOnce(() => startup.promise);
      const failed = await openXiaozhiRelay(server, config);
      await waitUntil(() => connect.mock.calls.length === 1);
      expect(connect.mock.calls[0]?.[0].resumePoint).toEqual(checkpoint);
      if (failure === "disconnect") {
        failed.socket.close();
        await failed.messages.waitForClose();
      }
      startup.reject(new Error("fixture startup error"));
      await failed.messages.waitForClose();

      const empty = await openXiaozhiRelay(server, config);
      await empty.messages.wait("session.ready");
      expect(provider.latest.params.resumePoint).toEqual(checkpoint);
      provider.latest.resumePoint = { ...checkpoint, handle: "rotated", isUnchanged: true };
      send(empty.socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "ended" } });
      await empty.messages.waitForClose();
      elapsed += 16_000;

      const expired = await openXiaozhiRelay(server, config);
      await expired.messages.wait("session.ready");
      expect(provider.latest.params.resumePoint).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it("only reoffers a Gemini notice when audio delivery was unconfirmed", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    const record = seededCompletedTask(defaultSessionKey, "Speech delivery", Date.now() - 1_000, "run_voice_delivery", false);
    await seedTaskState(config, [record]);
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    const first = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    await provider.latest.notifications.wait();
    expect(storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt).toBeUndefined();
    provider.emit({ type: "response", status: "completed" }); // No audio was produced.
    await first.messages.wait("response.completed");
    first.socket.close();
    await first.messages.waitForClose();

    const second = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    await provider.latest.notifications.wait();
    provider.emit({ type: "response", status: "started" });
    provider.emit({ type: "audio", audio: { data: "AAA=", mimeType: "audio/pcm;rate=24000" } });
    provider.emit({ type: "response", status: "completed", isInteractionInProgress: true });
    await second.messages.wait("response.completed");
    expect(storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt).toBeUndefined();
    provider.emit({ type: "response", status: "completed" });
    await waitUntil(() => storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt !== undefined);
    second.socket.close();
    await second.messages.waitForClose();
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    expect(provider.latest.notificationCalls).toEqual([]);
  });

  it("does not count unrelated audio before the exact Gemini notice is acknowledged", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    const record = seededCompletedTask(defaultSessionKey, "Scoped notice", Date.now() - 1_000, "run_notice_scope", false);
    await seedTaskState(config, [record]);
    const provider = Object.assign(new RecordingLiveAdapter(), { requiresTaskNoticeProof: true as const });
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    const first = await provider.latest.notifications.wait();
    emitGeminiSpeech(provider);
    expect(storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt).toBeUndefined();
    const fresh = await provider.latest.notifications.wait((notice) => notice.context !== first.context);
    const deliveryId = (notice: LiveTaskNotification) => JSON.parse(notice.context.slice(notice.context.indexOf("{"))).notice_delivery_id;
    await expect(callVoiceTool(provider, "expired_notice", "get_background_task", { notice_delivery_id: deliveryId(first) }))
      .resolves.toMatchObject({ ok: false });
    await expect(callVoiceTool(provider, "current_notice", "get_background_task", { notice_delivery_id: deliveryId(fresh) }))
      .resolves.toMatchObject({ ok: true });
    emitGeminiSpeech(provider);
    await waitUntil(() => storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt !== undefined);
  });

  it.each([false, true])("blocks notice-driven tools until a new voice turn (notice completed: %s)", async (completed) => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.sunny = { promptMode: "original", agentTurn: "hidden" };
    const record = seededCompletedTask(defaultSessionKey, "Scoped notice", Date.now() - 1_000, "run_notice_tools", false);
    await seedTaskState(config, [record]);
    const provider = Object.assign(new RecordingLiveAdapter(), { requiresTaskNoticeProof: true as const });
    const hermes = new PilotHermesHarness();
    const server = await startTestServer({ config, hermes, provider });
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    const notice = await provider.latest.notifications.wait();
    const { notice_delivery_id } = JSON.parse(notice.context.slice(notice.context.indexOf("{")));
    const blocked = { ok: false, code: "notification_read_only" };
    await expect(callVoiceTool(provider, "notice_start", "start_background_task", { message: "Create a task without a user request" }))
      .resolves.toMatchObject(blocked);
    await expect(callVoiceTool(provider, "notice_agent", "continue_hermes_conversation", { message: "Delegate a turn" }))
      .resolves.toMatchObject(blocked);
    await expect(callVoiceTool(provider, "notice_music", "music_volume", { action: "up" })).resolves.toMatchObject(blocked);
    await expect(callVoiceTool(provider, "notice_pause", "pause_voice_input", {})).resolves.toMatchObject(blocked);
    await expect(callVoiceTool(provider, "notice_confirm", "get_background_task", { notice_delivery_id }))
      .resolves.toMatchObject({ ok: true });

    if (completed) {
      emitGeminiSpeech(provider);
      await waitUntil(() => storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt !== undefined);
    } else {
      provider.emit({ type: "response", status: "started" });
      provider.emit({ type: "audio", audio: { data: "AAA=", mimeType: "audio/pcm;rate=24000" } });
    }
    await expect(callVoiceTool(provider, "notice_late_start", "start_background_task", { message: "Still not a user request" }))
      .resolves.toMatchObject(blocked);
    expect(hermes.agentCalls).toHaveLength(0);
    expect(hermes.startCalls).toHaveLength(0);

    provider.emit({ type: "conversation_input_started" });
    provider.emit({ type: "conversation_input_stopped" });
    if (!completed) expect(provider.latest.streamingRestarts).toEqual([true]);
    await expect(callVoiceTool(provider, "user_start", "start_background_task", { message: "New user assignment" }))
      .resolves.toMatchObject({ ok: true });
    await waitUntil(() => hermes.startCalls.length === 1);
    expect(hermes.startCalls[0]?.input).toBe("New user assignment");
  });

  it("allows only the exact automatic result after confirmation of an injected notice", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    const record = seededCompletedTask(defaultSessionKey, "Automatic result", Date.now() - 1_000, "run_notice_read", false);
    await seedTaskState(config, [{ ...record, voiceDelivery: "automatic" }]);
    const provider = Object.assign(new RecordingLiveAdapter(), { requiresTaskNoticeProof: true as const });
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    const notice = await provider.latest.notifications.wait();
    const { notice_delivery_id } = JSON.parse(notice.context.slice(notice.context.indexOf("{")));
    const target = { task_id: record.taskId };
    await expect(callVoiceTool(provider, "without_proof", "get_background_task", target))
      .resolves.toMatchObject({ ok: false, code: "notification_read_only" });
    await expect(callVoiceTool(provider, "auto_proof", "get_background_task", { notice_delivery_id }))
      .resolves.toMatchObject({ ok: true });
    await expect(callVoiceTool(provider, "auto_other_task", "get_background_task", { task_id: "task_unrelated", include_output: true }))
      .resolves.toMatchObject({ ok: false, code: "notification_read_only" });
    await expect(callVoiceTool(provider, "auto_read", "get_background_task", target))
      .resolves.toMatchObject({ ok: true, task: { taskId: record.taskId, result: { output: record.output } } });
    emitGeminiSpeech(provider);
    await waitUntil(() => storedTask(config.tasks.stateFile, record.taskId)?.notification?.voiceDisposition === "read");
  });

  it("fences a new tool-call ID after losing a background receipt during Gemini recovery", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    await readyClient(server.url);
    const taskId = await submitVoiceTask(provider, "Do one operation", "silent");
    const callbacks = provider.latest.params.callbacks;
    callbacks.onRecovering?.(true);
    callbacks.onRecovered?.(false);
    expect(await callVoiceTool(provider, "new_call_id", "start_background_task", { message: "Do one operation" }))
      .toMatchObject({ ok: false, code: "previous_task_unconfirmed" });
    await waitUntil(() => hermes.startCalls.length === 1);
    provider.emit({ type: "conversation_input_started" });
    expect(await callVoiceTool(provider, "check_inbox", "list_background_tasks"))
      .toMatchObject({ ok: true, tasks: [expect.objectContaining({ taskId })] });
    expect(await callVoiceTool(provider, "same_turn", "start_background_task", { message: "Do one operation" }))
      .toMatchObject({ ok: false, code: "previous_task_unconfirmed" });
    expect(hermes.startCalls).toHaveLength(1);
  });

  it("restores only a delivered, still-unread Hermes offer and keeps its notification token", async () => {
    const config = testConfig({ server: {
      authToken: "fixture-household-bearer", xiaozhiListenIdleMs: 0, geminiContextTtlMs: 300_000,
    } });
    config.realtime.provider = "gemini";
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    provider.sessionFactory = (params) => {
      const session = new RecordingLiveSession(params);
      if (params.resumePoint) params.callbacks.onInitialResumption?.("restored");
      return session;
    };
    const server = await startTestServer({ config, hermes, provider });
    const first = await openXiaozhiRelay(server, config);
    await first.messages.wait("session.ready");
    const taskId = await submitVoiceTask(provider, "Offer to retain", "offer");
    provider.emit({ type: "response", status: "completed" });
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Offer to retain"), "Result to retain");
    expect((await provider.latest.notifications.wait()).announcement).toContain("Would you like");
    const firstInstruction = provider.latest.params.systemInstruction;
    const checkpoint = { handle: "fixture", namespace: 0, knownCalls: [], setupFingerprint: "fixture" };
    provider.latest.resumePoint = checkpoint;
    const startedCount = first.messages.observed.filter(({ type }) => type === "response.completed").length;
    emitGeminiSpeech(provider, 100);
    await waitUntil(() => first.messages.observed.filter(({ type }) => type === "response.completed").length > startedCount);
    const completion = first.messages.observed.filter(({ type }) => type === "response.completed").at(-1)!;
    expect(storedTask(config.tasks.stateFile, taskId)?.notification?.announcedAt).toBeUndefined();
    send(first.socket, { type: "voice.lifecycle", interaction: 1, event: {
      kind: "output_drained", generation: completion.playbackGeneration,
    } });
    await waitUntil(() => storedTask(config.tasks.stateFile, taskId)?.notification?.announcedAt !== undefined);
    send(first.socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "ended" } });
    await first.messages.waitForClose();

    const second = await openXiaozhiRelay(server, config);
    await second.messages.wait("session.ready");
    expect(provider.latest.params.resumePoint).toEqual(checkpoint);
    expect(provider.latest.params.systemInstruction).toBe(firstInstruction);
    await expect(callVoiceTool(provider, "read_resumed_offer", "get_background_task", { offer_action: "read" }))
      .resolves.toMatchObject({ ok: true, task: { taskId, result: { output: "Result to retain" } } });
    expect(provider.latest.notificationCalls).toEqual([]);
    await expect(callVoiceTool(provider, "read_already_resolved", "get_background_task", { offer_action: "read" }))
      .resolves.toMatchObject({ ok: false });
  });

  it("keeps the task running when the current relay interaction explicitly ends", async () => {
    const config = testConfig({ server: { xiaozhiListenIdleMs: 2_500 } });
    config.realtime.provider = "gemini";
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const { socket, messages } = await openXiaozhiRelay(server, config);
    await messages.wait("session.ready");
    await callVoiceTool(provider, "task", "start_background_task", { message: "Finish after ended" });
    await waitUntil(() => hermes.startCalls.length === 1);
    send(socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "ended" } });
    await expect(messages.waitForClose()).resolves.toMatchObject({ code: 1000, reason: "Xiaozhi listening ended" });
    expect(hermes.stopCalls).toEqual([]);
  });

  it("does not enter response-active when a Gemini listen:stop follows an open VAD turn", async () => {
    const config = testConfig({ server: { xiaozhiListenIdleMs: 200 } });
    config.realtime.provider = "gemini";
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    const { socket, messages } = await openXiaozhiRelay(server, config);
    await messages.wait("session.ready");
    vi.spyOn(provider.latest, "sendAudioStreamEnd").mockResolvedValue(true);
    send(socket, { type: "audio.end" });
    await expect(messages.waitForClose()).resolves.toMatchObject({ code: 1000, reason: "Xiaozhi listening idle" });
  });

  it("returns to idle after a final Hermes response completes without audio", async () => {
    const config = testConfig({ server: { xiaozhiListenIdleMs: 200 } });
    config.realtime.provider = "gemini";
    config.sunny = { promptMode: "custom", agentTurn: "hidden", agentTurnDelivery: "final" };
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new PilotHermesHarness(), provider });
    const { messages } = await openXiaozhiRelay(server, config);
    await messages.wait("session.ready");
    provider.emit({ type: "text", speaker: "user", text: "Ask Hermes", final: true });
    expect(await callVoiceTool(provider, "agent_final", "continue_hermes_conversation", { message: "Say hello" }))
      .toMatchObject({ ok: true });
    provider.emit({ type: "response", status: "started" });
    provider.emit({ type: "text", speaker: "assistant", text: "Text only", final: true });
    provider.emit({ type: "response", status: "completed" });
    await messages.wait("response.completed");
    await expect(messages.waitForClose()).resolves.toMatchObject({ code: 1000, reason: "Xiaozhi listening idle" });
  });

  it("defers a finished background task through VAD before the first transcript of a follow-up", async () => {
    const config = testConfig({ server: { xiaozhiListenIdleMs: 2_500 } });
    config.realtime.provider = "gemini";
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const { messages } = await openXiaozhiRelay(server, config);
    await messages.wait("session.ready");
    provider.emit({ type: "text", speaker: "user", text: "Start work", final: true });
    const receipt = await callVoiceTool(provider, "background", "start_background_task", { message: "Work" });
    await waitUntil(() => hermes.startCalls.length === 1);
    provider.emit({ type: "response", status: "completed" });
    provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_START", audioOffsetMs: 1_000 });
    hermes.complete(hermes.runIdForInput("Work"), "done");
    await messages.wait("task.notification", (entry) => entry.taskId === receipt.task_id);
    expect(provider.latest.notificationCalls).toEqual([]);
    provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_END", audioOffsetMs: 2_000 });
    provider.emit({ type: "text", speaker: "user", text: "A follow-up", final: true });
    expect(provider.latest.notificationCalls).toEqual([]);
    provider.emit({ type: "response", status: "completed" });
    await expect(provider.latest.notifications.wait()).resolves.toMatchObject({ announcement: expect.any(String) });
  });

  it("does not deliver session.ready when Gemini closes during the inbox read", async () => {
    const provider = new RecordingLiveAdapter();
    const config = testConfig({ server: { xiaozhiListenIdleMs: 500 } });
    config.realtime.provider = "gemini";
    const reading = deferred<void>();
    const inbox = deferred<void>();
    const list = TaskSupervisor.prototype.list;
    vi.spyOn(TaskSupervisor.prototype, "list").mockImplementation(async function (this: TaskSupervisor, owner, limit) {
      reading.resolve();
      await inbox.promise;
      return list.call(this, owner, limit);
    });
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    const { messages } = await openXiaozhiRelay(server, config);
    await reading.promise;
    provider.closeFromProvider({ code: 1008 });
    try {
      await expect(messages.wait("session.error")).resolves.toMatchObject({ code: "session_start_failed" });
      await expect(messages.waitForClose()).resolves.toMatchObject({ code: 1011 });
    } finally {
      inbox.resolve();
    }
    expect(messages.observed.some(({ type }) => type === "session.ready")).toBe(false);
  });

  it("ignores an older response cancellation after a different response has started", async () => {
    const config = testConfig({ server: { xiaozhiListenIdleMs: 2_500 } });
    config.realtime.provider = "gemini";
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    const { messages } = await openXiaozhiRelay(server, config);
    await messages.wait("session.ready");
    provider.emit({ type: "response", status: "started", responseId: "old" });
    provider.emit({ type: "response", status: "started", responseId: "new" });
    const start = await messages.wait("response.started", (message) => message.responseId === "new");
    provider.emit({ type: "response", status: "cancelled", responseId: "old" });
    provider.emit({ type: "response", status: "completed", responseId: "new" });
    await expect(messages.wait("response.completed")).resolves.toMatchObject({
      responseId: "new", playbackGeneration: start.playbackGeneration,
    });
    expect(messages.observed.some(({ type }) => type === "response.cancelled")).toBe(false);
  });

  it.each(["timeout", "disconnect"] as const)("closes the SDK socket before setupComplete on %s", async (reason) => {
    const config = testConfig({ server: {
      authToken: "fixture-household-bearer", xiaozhiListenIdleMs: 200,
      geminiContextTtlMs: 300_000, providerReadyTimeoutMs: 350,
    } });
    config.realtime.provider = "gemini";
    config.gemini.apiKey = "fixture";
    const gemini = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(gemini, "listening");
    const address = gemini.address() as { port: number };
    const upstream = deferred<WebSocket>();
    gemini.once("connection", (peer) => {
      peer.once("message", () => upstream.resolve(peer)); // Receive setup without replying setupComplete.
    });
    const provider = new GeminiLiveAdapter(config.gemini);
    vi.spyOn(provider as any, "createClient").mockReturnValue(new GoogleGenAI({
      apiKey: "fixture", httpOptions: { baseUrl: `http://127.0.0.1:${address.port}` },
    }));
    try {
      const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
      const { socket, messages } = await openXiaozhiRelay(server, config);
      const peer = await upstream.promise;
      if (reason === "disconnect") socket.close();
      else await messages.wait("session.error", (message) => message.code === "session_start_failed");
      await messages.waitForClose();
      await vi.waitFor(() => expect(peer.readyState).toBe(WebSocket.CLOSED));
    } finally {
      for (const peer of gemini.clients) peer.terminate();
      await new Promise<void>((resolve) => gemini.close(() => resolve()));
    }
  });


  it("does not grant device context to browser or query-token lifecycle clients", async () => {
    const config = testConfig({ server: { authToken: "fixture-household-bearer", geminiContextTtlMs: 300_000 } });
    config.realtime.provider = "gemini";
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    const queryUrl = new URL(toWebSocketUrl(server.url));
    queryUrl.searchParams.set("token", config.server.authToken!);
    const query = await connectClient(queryUrl.toString(), { origin: false, voiceLifecycle: true });
    const browser = await connectClient(server.url, { voiceLifecycle: true, bearer: config.server.authToken });
    for (const client of [query, browser]) {
      expect(client.upgradeHeaders[VOICE_LIFECYCLE_HEADER]).toBeUndefined();
      send(client.socket, { type: "session.start", protocolVersion: 6 });
      await client.messages.wait("session.ready");
      expect(provider.latest.params.enableDeviceResumption).toBeUndefined();
    }
  });

  it.each([false, true])("negotiates Universal Player ducking only when enabled and accepts a wake before provider readiness (enabled: %s)", async (enabled) => {
    const music = await startMusicMcpFixture();
    try {
      const speaker = music.catalog.players[0]!;
      const playerId = "up1234abcd";
      Object.assign(speaker, { player_id: playerId, state: "playing", volume_level: null, group_volume: 60 });
      const config = testConfig();
      config.realtime.provider = "gemini";
      if (enabled) config.audioDucking = { ...duckingConfig(music.url), players: { room_a: playerId } };
      const provider = new RecordingLiveAdapter({ autoOpen: false });
      const hermes = new HermesHarness();
      const server = await startTestServer({ config, hermes, provider });
      const { socket, messages, upgradeHeaders } = await connectClient(server.url, { voiceLifecycle: true });
      expect(upgradeHeaders[VOICE_LIFECYCLE_HEADER]).toBe(enabled ? VOICE_LIFECYCLE_VERSION : undefined);
      send(socket, { type: "session.start", protocolVersion: 6 });
      sendDuckingActivation(socket);

      await vi.waitFor(() => expect(provider.connections).toHaveLength(1));
      if (enabled) await vi.waitFor(() => expect(speaker.group_volume).toBe(15));
      else expect(music.methods).toEqual([]);
      expect(messages.observed.some(({ type }) => type === "session.ready")).toBe(false);
      expect(provider.latest.params.availableTools?.filter((name) => name.startsWith("music_"))).toEqual([]);
      provider.open();
      await messages.wait("session.ready");
      provider.emit({ type: "response", status: "started" });
      const response = await messages.wait("response.started");
      expect(response.playbackGeneration).toBe(enabled ? 1 : undefined);
      provider.emit({ type: "response", status: "completed" });
      const complete = await messages.wait("response.completed");
      send(socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation: 1 } });
      expect(complete.playbackGeneration).toBe(response.playbackGeneration);
      if (enabled) await vi.waitFor(() => expect(speaker.group_volume).toBe(60));
      else expect(music.methods).toEqual([]);
      expect(hermes.startCalls).toEqual([]);
      expect(hermes.chatCalls).toEqual([]);
      expect(provider.latest.textInputs).toEqual([]);
    } finally {
      await music.close();
    }
  });

  it("uses the ducked player's user volume for voice commands and restores it before closing MCP", async () => {
    const music = await startMusicMcpFixture();
    try {
      const speaker = music.catalog.players[0]!;
      Object.assign(speaker, { state: "playing", volume_level: 60 });
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.audioDucking = duckingConfig(music.url);
      config.directMusic = { ...config.audioDucking.music, defaultPlayer: "speaker_b", fallbackToHermes: true, silentSuccess: true };
      const provider = new RecordingLiveAdapter();
      const hermes = new HermesHarness();
      const server = await startTestServer({ config, hermes, provider });
      const legacy = await readyClient(server.url, { protocolVersion: 6 });
      provider.emit({ type: "response", status: "started" }, 0);
      expect(await legacy.messages.wait("response.started")).toEqual({ type: "response.started" });
      expect(music.methods).toEqual([]);
      const relay = await connectClient(server.url, { voiceLifecycle: true });
      send(relay.socket, { type: "session.start", protocolVersion: 6 });
      await relay.messages.wait("session.ready");
      sendDuckingActivation(relay.socket);
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      provider.emit({ type: "tool_call", call: { id: "volume_set", name: "music_volume", args: { action: "set", level: 40 } } });
      expect((await provider.latest.toolResponses.wait()).response).toMatchObject({ ok: true, volume: 40 });
      expect(speaker.volume_level).toBe(10);
      provider.emit({ type: "tool_call", call: { id: "volume_up", name: "music_volume", args: { action: "up", level: 20 } } });
      expect((await provider.latest.toolResponses.wait()).response).toMatchObject({ ok: true, volume: 60 });
      expect(speaker.volume_level).toBe(15);
      expect(music.catalog.players[1]?.volume_level).toBe(75);
      await server.close();
      expect(speaker.volume_level).toBe(60);
      expect(music.methods.filter((method) => method === "initialize")).toHaveLength(1);
      expect(music.terminated).toHaveLength(1);
      expect(hermes.startCalls).toEqual([]);
    } finally {
      await music.close();
    }
  });

  it("continues forwarding voice while an unacknowledged MCP write times out, then reconciles on disconnect", async () => {
    const music = await startMusicMcpFixture();
    try {
      const speaker = music.catalog.players[0]!;
      Object.assign(speaker, { state: "playing", volume_level: 60 });
      music.switches.hangTool = "volume_volume_set";
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.audioDucking = duckingConfig(music.url);
      const provider = new RecordingLiveAdapter();
      const hermes = new HermesHarness();
      const logger = fakeLogger();
      const server = await startTestServer({ config, hermes, provider, logger });
      const { socket, messages } = await connectClient(server.url, { voiceLifecycle: true });
      send(socket, { type: "session.start", protocolVersion: 6 });
      await messages.wait("session.ready");
      sendDuckingActivation(socket);
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      const pcm = Buffer.alloc(320).toString("base64");
      send(socket, { type: "audio.input", data: pcm, mimeType: "audio/pcm;rate=16000" });
      await vi.waitFor(() => expect(provider.latest.audioInputs.map(({ data }) => data)).toEqual([pcm]));
      expect(logger.warn).not.toHaveBeenCalledWith("Audio ducking MCP operation failed", expect.any(Object));
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith("Audio ducking MCP operation failed", expect.any(Object)), { timeout: 2_000 });
      music.switches.hangTool = "";
      socket.terminate();
      await vi.waitFor(() => expect(speaker.volume_level).toBe(60));
      expect(music.calls.filter(({ name }) => name === "volume_volume_set").map(({ args }) => args.level)).toEqual([15, 60]);
      expect(hermes.startCalls).toEqual([]);
    } finally {
      await music.close();
    }
  });

  it("restores during background work and ducks again until the spoken result is drained", async () => {
    const music = await startMusicMcpFixture();
    try {
      const speaker = music.catalog.players[0]!;
      Object.assign(speaker, { state: "playing", volume_level: 60 });
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.audioDucking = duckingConfig(music.url);
      const provider = new RecordingLiveAdapter();
      const hermes = new HermesHarness();
      const server = await startTestServer({ config, hermes, provider });
      const { socket, messages } = await connectClient(server.url, { voiceLifecycle: true });
      send(socket, { type: "session.start", protocolVersion: 6 });
      await messages.wait("session.ready");
      sendDuckingActivation(socket);
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));

      provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_START", audioOffsetMs: 200 });
      provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_END", audioOffsetMs: 800 });
      const taskId = await submitVoiceTask(provider, "Inspect this fixture in the background", "automatic");
      await waitUntil(() => hermes.startCalls.length === 1);
      const pcm = Buffer.alloc(2_880).toString("base64");
      const speak = async (responseId: string) => {
        provider.emit({ type: "response", status: "started", responseId });
        provider.emit({ type: "audio", audio: { data: pcm, mimeType: "audio/pcm;rate=24000" } });
        provider.emit({ type: "response", status: "completed", responseId });
        return messages.wait("response.completed", (entry) => entry.responseId === responseId);
      };
      const acknowledge = await speak("accepted");
      provider.emit({ type: "text", speaker: "user", text: "Inspect this fixture", final: true });
      send(socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation: acknowledge.playbackGeneration } });
      await vi.waitFor(() => expect(speaker.volume_level).toBe(60));
      expect(provider.latest.notifications.items).toEqual([]);

      hermes.complete(hermes.runIdForInput("Inspect this fixture in the background"), "Fixture result");
      await messages.wait("task.completed", (entry) => entry.taskId === taskId);
      await provider.latest.notifications.wait();
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      expect((await callVoiceTool(provider, "read_result", "get_background_task", { task_id: taskId, include_output: true })).task)
        .toMatchObject({ result: { output: "Fixture result" } });
      const notice = await speak("notice");
      // Generation completion and an old drain must not restore the player.
      send(socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation: acknowledge.playbackGeneration } });
      await delay(700);
      expect(speaker.volume_level).toBe(15);
      send(socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation: notice.playbackGeneration } });
      await vi.waitFor(() => expect(speaker.volume_level).toBe(60));
      expect(provider.latest.closeCalls).toBe(0);
    } finally {
      await music.close();
    }
  });

  it("drains and releases a silent music response while keeping the voice session available", async () => {
    const music = await startMusicMcpFixture();
    try {
      const speaker = music.catalog.players[0]!;
      Object.assign(speaker, { state: "playing", volume_level: 60 });
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.audioDucking = duckingConfig(music.url);
      config.directMusic = { ...config.audioDucking.music, silentSuccess: true, fallbackToHermes: true };
      const provider = new RecordingLiveAdapter();
      const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
      const { socket, messages } = await connectClient(server.url, { voiceLifecycle: true });
      send(socket, { type: "session.start", protocolVersion: 6 });
      await messages.wait("session.ready");
      sendDuckingActivation(socket);
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_START" });
      provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_END" });
      expect(await callVoiceTool(provider, "silent_pause", "music_control", { action: "pause" })).toMatchObject({ ok: true });
      provider.emit({ type: "response", status: "completed" });
      const { playbackGeneration } = await messages.wait("response.completed");
      expect(playbackGeneration).toBe(1);
      send(socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation: playbackGeneration } });
      await vi.waitFor(() => expect(speaker.volume_level).toBe(60));
      expect(messages.observed.some(({ type }) => type === "audio.output")).toBe(false);
      expect(provider.latest.closeCalls).toBe(0);
    } finally {
      await music.close();
    }
  });

  it("restores music for scheduled silent success without a response boundary or relay drain", async () => {
    const music = await startMusicMcpFixture();
    try {
      const speaker = music.catalog.players[0]!;
      Object.assign(speaker, { state: "playing", volume_level: 60 });
      const config = testConfig({ server: { xiaozhiListenIdleMs: 20_000 } });
      config.realtime.provider = "gemini";
      config.audioDucking = duckingConfig(music.url);
      config.directMusic = { ...config.audioDucking.music, silentSuccess: true, fallbackToHermes: true };
      const provider = new RecordingLiveAdapter();
      const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
      const { socket, messages } = await openXiaozhiRelay(server, config);
      await messages.wait("session.ready");
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      const originalSend = provider.latest.sendToolResponse.bind(provider.latest);
      vi.spyOn(provider.latest, "sendToolResponse").mockImplementation(async (call, response, options) => {
        await originalSend(call, response, options);
        return "silent";
      });
      provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_START", audioOffsetMs: 100 });
      provider.emit({ type: "ducking_speech_activity", activity: "ACTIVITY_END", audioOffsetMs: 200 });
      const volumes = await Promise.all([
        callVoiceTool(provider, "silent_volume", "music_volume", { action: "set", level: 40 }),
        callVoiceTool(provider, "silent_repeat", "music_volume", { action: "set", level: 40 }),
      ]);
      for (const volume of volumes) expect(volume).toMatchObject({ ok: true, volume: 40 });
      await vi.waitFor(() => expect(speaker.volume_level).toBe(40), { timeout: 1_500 });
      expect(socket.readyState).toBe(WebSocket.OPEN);
      expect(messages.observed.some(({ type }) => type === "audio.output" || type === "response.completed")).toBe(false);
    } finally {
      await music.close();
    }
  });

  it("reacquires from Gemini SDK VAD in final mode before any transcript without emitting a public speech event", async () => {
    const music = await startMusicMcpFixture();
    try {
      const speaker = music.catalog.players[0]!;
      Object.assign(speaker, { state: "playing", volume_level: 60 });
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.audioDucking = duckingConfig(music.url);
      config.gemini.apiKey = "fixture";
      const logger = fakeLogger();
      const hermes = new HermesHarness();
      const provider = new GeminiLiveAdapter(config.gemini, undefined, config.sunny, logger);
      let params!: LiveConnectParameters;
      vi.spyOn(provider as any, "createClient").mockReturnValue({ live: { connect: async (connection: LiveConnectParameters) => {
        params = connection;
        connection.callbacks.onopen?.();
        return { close: () => params.callbacks.onclose?.({} as CloseEvent) };
      } } });
      const server = await startTestServer({ config, hermes, provider, logger });
      const { socket, messages } = await connectClient(server.url, { voiceLifecycle: true });
      send(socket, { type: "session.start", protocolVersion: 6 });
      await messages.wait("session.ready");
      sendDuckingActivation(socket);
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      const completeAndDrain = async () => {
        const observed = messages.observed.filter(({ type }) => type === "response.completed").length;
        params.callbacks.onmessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
        await vi.waitFor(() => expect(messages.observed.filter(({ type }) => type === "response.completed")).toHaveLength(observed + 1));
        const completion = messages.observed.filter(({ type }) => type === "response.completed").at(-1)!;
        expect(completion.playbackGeneration).toEqual(expect.any(Number));
        send(socket, { type: "voice.lifecycle", interaction: 1, event: { kind: "output_drained", generation: completion.playbackGeneration } });
      };
      await completeAndDrain();
      await vi.waitFor(() => expect(speaker.volume_level).toBe(60));

      params.callbacks.onmessage({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "1.25s" } } as unknown as LiveServerMessage);
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      expect(logger.debug).toHaveBeenCalledWith("Audio ducking speech activity",
        expect.objectContaining({ source: "gemini_vad", activity: "ACTIVITY_START", audioOffsetMs: 1_250 }));
      expect(messages.observed.some(({ type }) => type === "input.speech_started" || type === "transcript.delta")).toBe(false);
      params.callbacks.onmessage({ voiceActivity: { type: "ACTIVITY_END", audioOffset: "2s" } } as unknown as LiveServerMessage);
      await delay(700);
      expect(speaker.volume_level).toBe(15);
      await completeAndDrain();
      await vi.waitFor(() => expect(speaker.volume_level).toBe(60));
      expect(hermes.startCalls).toEqual([]);
    } finally {
      await music.close();
    }
  });

  it("reconciles volume while a rejected idle Gemini resume falls back on the same relay", async () => {
    const music = await startMusicMcpFixture();
    try {
      const speaker = music.catalog.players[0]!;
      Object.assign(speaker, { state: "playing", volume_level: 60 });
      const config = testConfig({ server: { providerReadyTimeoutMs: 2_000, xiaozhiListenIdleMs: 20_000 } });
      config.realtime.provider = "gemini";
      config.gemini.apiKey = "fixture";
      config.gemini.sessionResumption = true;
      config.audioDucking = duckingConfig(music.url);
      const provider = new GeminiLiveAdapter(config.gemini);
      const transports: LiveConnectParameters[] = [];
      vi.spyOn(provider as any, "createClient").mockReturnValue({ live: { connect: async (params: LiveConnectParameters) => {
        transports.push(params);
        params.callbacks.onopen?.();
        return {
          sendRealtimeInput: vi.fn(),
          close: () => params.callbacks.onclose?.({ code: 1000, reason: "" } as CloseEvent),
        };
      } } });
      const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
      const { socket, messages } = await openXiaozhiRelay(server, config);
      await messages.wait("session.ready");
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      const original = transports[0]!;
      original.callbacks.onmessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
      original.callbacks.onmessage({ sessionResumptionUpdate: { resumable: true, newHandle: "ducking-fixture" } } as LiveServerMessage);
      const completed = await messages.wait("response.completed");
      send(socket, { type: "voice.lifecycle", interaction: 1, event: {
        kind: "output_drained", generation: completed.playbackGeneration,
      } });
      original.callbacks.onclose?.({ code: 1006, reason: "" } as CloseEvent);
      await vi.waitFor(() => expect(transports[1]?.config?.sessionResumption).toEqual({ handle: "ducking-fixture" }));
      await vi.waitFor(() => expect(speaker.volume_level).toBe(60));
      transports[1]!.callbacks.onclose?.({ code: 1008, reason: "session not found" } as CloseEvent);
      await vi.waitFor(() => expect(transports[2]?.config?.sessionResumption).toEqual({}));
      original.callbacks.onmessage({ voiceActivity: { type: "ACTIVITY_START" } } as unknown as LiveServerMessage);
      transports[2]!.callbacks.onmessage({ voiceActivity: { type: "ACTIVITY_START" } } as unknown as LiveServerMessage);
      await vi.waitFor(() => expect(speaker.volume_level).toBe(15));
      socket.close();
      await vi.waitFor(() => expect(speaker.volume_level).toBe(60));
      expect(music.calls.filter(({ name }) => name === "volume_volume_set").map(({ args }) => args.level))
        .toEqual([15, 60, 15, 60]);
    } finally {
      await music.close();
    }
  });

  it.each([false, true])("keeps Direct Music scoped to negotiated tools and preserves unrelated audio (silent success: %s)", async (silentSuccess) => {
    const music = await startMusicMcpFixture();
    try {
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.gemini.apiKey = "fixture";
      config.gemini.model = "gemini-3.8-live";
      config.directMusic = { url: music.url, defaultPlayer: "speaker_a", fallbackToHermes: true, silentSuccess, timeoutMs: 1_000 };
      const logger = fakeLogger();
      const hermes = new HermesHarness();
      const provider = new GeminiLiveAdapter(config.gemini, undefined, config.sunny, logger);
      const sendToolResponse = vi.fn();
      let params!: LiveConnectParameters;
      vi.spyOn(provider as any, "createClient").mockReturnValue({ live: { connect: async (connection: LiveConnectParameters) => {
        params = connection;
        connection.callbacks.onopen?.();
        return { sendToolResponse, close: () => params.callbacks.onclose?.({} as CloseEvent) };
      } } });
      const server = await startTestServer({ config, hermes, provider, logger });
      const client = await readyClient(server.url, { protocolVersion: 6 });
      const declarations = params.config?.tools?.[0] as { functionDeclarations: { name: string }[] };
      const names = declarations.functionDeclarations.map((tool) => tool.name);
      expect(names.filter((name) => name.startsWith("music_"))).toEqual(DIRECT_MUSIC_TOOLS);
      expect(names).toContain("start_background_task");
      expect(names).not.toContain("unrelated_tool");
      expect(music.methods).toEqual([]);
      const toolCall: Partial<LiveServerMessage> = {
        toolCall: { functionCalls: [{ id: "music_fixture", name: "music_play", args: { query: "Californication", artist: "Red Hot Chili Peppers" } }] },
      };
      params.callbacks.onmessage(toolCall as LiveServerMessage);
      await vi.waitFor(() => expect(sendToolResponse).toHaveBeenCalledTimes(1));
      const receipt = sendToolResponse.mock.calls[0][0].functionResponses[0];
      const { response } = receipt;
      expect(response).toMatchObject({ ok: true, track: "Californication" });
      expect(receipt.scheduling).toBe(silentSuccess ? "SILENT" : undefined);
      params.callbacks.onmessage(toolCall as LiveServerMessage);
      await vi.waitFor(() => expect(sendToolResponse).toHaveBeenCalledTimes(2));
      expect(sendToolResponse.mock.calls[1][0].functionResponses[0]).toEqual(receipt);
      expect(music.calls.filter((call) => call.name === "queue_add_to_queue")).toHaveLength(1);
      expect(music.queues.get("speaker_a")?.items[0]?.uri).toBe("library://track/original");
      expect(hermes.startCalls).toHaveLength(0);
      // Gemini can answer the other half of a compound request after the receipt.
      params.callbacks.onmessage({
        serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAE=", mimeType: "audio/pcm;rate=24000" } }] } },
      } as Partial<LiveServerMessage> as LiveServerMessage);
      await expect(client.messages.wait("audio.output")).resolves.toMatchObject({ data: "AAE=" });
      params.callbacks.onmessage({ usageMetadata: { promptTokenCount: 123, toolUsePromptTokenCount: 17 } } as LiveServerMessage);
      expect(logger.debug).toHaveBeenCalledWith("Gemini Live usage", expect.objectContaining({ promptTokenCount: 123, toolUsePromptTokenCount: 17 }));
      expect(logger.debug).toHaveBeenCalledWith("Direct music response sent", expect.objectContaining({
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
      }));
      client.socket.terminate();
      await server.close();
    } finally {
      await music.close();
    }
  });

  it("restores a pending Hermes music handoff across gateway restart and releases it on settlement", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    const music = await startMusicMcpFixture();
    try {
      config.directMusic = { url: music.url, defaultPlayer: "speaker_a", fallbackToHermes: true, silentSuccess: false, timeoutMs: 1_000 };
      const queued = createTaskRecord({
        ownerIdentity: defaultSessionKey, input: "Fixture music handoff", musicFallbackTargets: ["speaker_a"], voiceDelivery: "silent",
      });
      const running = transitionTask(transitionTask(queued, "dispatching"), "running", { runId: "run_recovered_music" });
      await seedTaskState(config, [running]);
      const hermes = new HermesHarness();
      const provider = new RecordingLiveAdapter();
      const server = await startTestServer({ config, hermes, provider });
      const client = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
      const command = { query: "Californication", artist: "Red Hot Chili Peppers", player: "speaker_a" };
      expect(await callVoiceTool(provider, "task_guard", "music_play", command))
        .toMatchObject({ ok: false, code: "music_busy" });
      expect(music.calls.filter((call) => call.name === "queue_add_to_queue")).toHaveLength(0);
      hermes.complete("run_recovered_music", "Fixture handoff completed.");
      await client.messages.wait("task.completed", (message) => message.taskId === running.taskId);
      expect(await callVoiceTool(provider, "task_released", "music_play", command))
        .toMatchObject({ ok: true, confirmed: true });
    } finally {
      await music.close();
    }
  });

  it.each(["interactive", "no_agent", "source_failed", "fallback_disabled"] as const)(
    "keeps a failed music queue read out of the background (%s)",
    async (mode) => {
      const config = testConfig();
      config.realtime.provider = "gemini";
      if (mode !== "no_agent") config.sunny = { promptMode: "original", agentTurn: "hidden", agentTurnDelivery: "streaming" };
      const music = await startMusicMcpFixture();
      try {
        config.directMusic = { url: music.url, defaultPlayer: "speaker_a", fallbackToHermes: mode !== "fallback_disabled", timeoutMs: 1_000 };
        music.toolSchemas.delete("queue_get_active_queue");
        const hermes = new PilotHermesHarness();
        const content = "Очередь на кухне пуста.";
        hermes.agentBehavior = async () => {
          if (mode === "source_failed") throw new HermesChatError("failed");
          return { sessionId: "session_1", content };
        };
        const provider = new RecordingLiveAdapter();
        const server = await startTestServer({ config, hermes, provider });
        await readyClient(server.url, { protocolVersion: 6 });
        const result = await callVoiceTool(provider, "queue_status", "music_status", { player: "Кухня", queue: true });

        if (mode === "interactive") expect(result).toEqual({ ok: true, delegated: true, message: content });
        else expect(result).toMatchObject({ ok: false, code: "unsupported" });
        const canAskHermes = mode === "interactive" || mode === "source_failed";
        expect(hermes.agentCalls).toHaveLength(canAskHermes ? 1 : 0);
        if (canAskHermes) {
          const request = hermes.agentCalls[0]!.message;
          expect(request).toContain("Use only read-only Music Assistant operations.");
          expect(JSON.parse(request.slice(request.indexOf("{")))).toEqual({
            tool: "music_status", player: "speaker_b", player_is_id: true, queue: true,
          });
        }
        expect(provider.latest.toolResponses.items).toHaveLength(1);
        expect(hermes.startCalls).toHaveLength(0);
      } finally {
        await music.close();
      }
    },
  );

  it("fences an interrupted Hermes music read without aborting it or talking over the next turn", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.sunny = { promptMode: "original", agentTurn: "hidden" };
    const music = await startMusicMcpFixture();
    const result = deferred<HermesSessionChatResult>();
    try {
      config.directMusic = { url: music.url, defaultPlayer: "speaker_a", fallbackToHermes: true, timeoutMs: 1_000 };
      music.toolSchemas.delete("queue_get_active_queue");
      const hermes = new PilotHermesHarness();
      hermes.agentBehavior = () => result.promise;
      const provider = new RecordingLiveAdapter();
      const server = await startTestServer({ config, hermes, provider });
      await readyClient(server.url, { protocolVersion: 6 });
      provider.emit({ type: "tool_call", call: { id: "interrupted_status", name: "music_status", args: { queue: true } } });
      await waitUntil(() => hermes.agentCalls.length === 1);
      emitGeminiUserTurn(provider);
      expect(hermes.agentCalls[0]?.options.signal.aborted).toBe(false);
      expect(provider.latest.streamingRestarts).toEqual([true]);
      result.resolve({ sessionId: "session_1", content: "Old response" });
      expect(await callVoiceTool(provider, "new_status", "list_background_tasks")).toMatchObject({ ok: true });
      expect(hermes.startCalls).toHaveLength(0);
      expect(provider.latest.toolResponses.items.map(({ call }) => call.id)).toEqual(["new_status"]);
    } finally {
      result.resolve({ sessionId: "session_1", content: "Fixture cleanup" });
      await music.close();
    }
  });

  it.each([true, false])("uses Hermes only for a safe pre-write failure with fallback %s", async (fallbackToHermes) => {
    const music = await startMusicMcpFixture();
    try {
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.directMusic = { url: music.url, defaultPlayer: "speaker_a", fallbackToHermes, timeoutMs: 500 };
      const hermes = new HermesHarness();
      const provider = new RecordingLiveAdapter();
      const server = await startTestServer({ config, hermes, provider });
      const client = await readyClient(server.url, { protocolVersion: 6 });
      music.switches.offline = true;
      const request = { action: "next" };
      const result = await callVoiceTool(provider, "pre_write_failure", "music_control", request);
      if (fallbackToHermes) {
        expect(result).toMatchObject({ ok: true, delegated: true });
        await vi.waitFor(() => expect(hermes.startCalls).toHaveLength(1));
        expect(JSON.stringify(hermes.startCalls[0])).toContain('speaker_a');
        music.switches.offline = false;
        const busy = await callVoiceTool(provider, "while_handoff_runs", "music_control", request);
        expect(busy).toMatchObject({ ok: false, code: "music_busy" });
        expect(music.calls.filter((call) => call.name === "playback_next_track")).toHaveLength(0);
        hermes.complete(hermes.runIdForInput(hermes.startCalls[0]!.input), "Fixture handoff finished");
        await client.messages.wait("task.completed");
      } else {
        expect(result).toMatchObject({ ok: false, code: "unavailable" });
      }
      music.switches.offline = false;
      music.switches.hangTool = "playback_next_track";
      const unknown = await callVoiceTool(provider, "write_ambiguous", "music_control", request);
      expect(unknown).toMatchObject({ code: "outcome_unknown", ok: false });
      expect(await callVoiceTool(provider, "write_ambiguous", "music_control", request)).toEqual(unknown);
      expect(music.calls.filter((call) => call.name === "playback_next_track")).toHaveLength(1);
      expect(hermes.startCalls).toHaveLength(fallbackToHermes ? 1 : 0);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
      client.socket.terminate();
      await server.close();
    } finally {
      await music.close();
    }
  });

  it("does not dispatch a write or fallback when Gemini cancels a call during search", async () => {
    const music = await startMusicMcpFixture();
    try {
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.directMusic = { url: music.url, defaultPlayer: "speaker_a", fallbackToHermes: true, timeoutMs: 1_000 };
      const hermes = new HermesHarness();
      const provider = new RecordingLiveAdapter();
      const server = await startTestServer({ config, hermes, provider });
      const client = await readyClient(server.url, { protocolVersion: 6 });
      music.switches.blackoutReads = true;
      provider.emit({ type: "tool_call", call: { id: "cancel_music", name: "music_play", args: { query: "Californication" } } });
      await vi.waitFor(() => expect(music.calls.some((item) => item.name === "library_search_tracks")).toBe(true));
      provider.emit({ type: "tool_call_cancelled", callIds: ["cancel_music"] });
      expect(await callVoiceTool(provider, "status_after_cancel", "music_status")).toMatchObject({ ok: true });
      expect(music.calls.some((item) => item.name === "queue_add_to_queue")).toBe(false);
      expect(hermes.startCalls).toHaveLength(0);
      client.socket.terminate();
      await server.close();
    } finally {
      await music.close();
    }
  });

  it.each([false, true])("fences an uncertain write across a fresh Gemini socket and resumes after checking it (built-in: %s)", async (builtin) => {
    const music = await startMusicMcpFixture({ builtin });
    try {
      const config = testConfig();
      config.realtime.provider = "gemini";
      config.gemini.apiKey = "fixture";
      config.gemini.sessionResumption = true;
      config.directMusic = { url: music.url, defaultPlayer: "speaker_a", fallbackToHermes: true, timeoutMs: 2000 };
      const provider = new GeminiLiveAdapter(config.gemini);
      const transports: LiveConnectParameters[] = [];
      const sendToolResponse = vi.fn();
      vi.spyOn(provider as any, "createClient").mockReturnValue({ live: { connect: async (params: LiveConnectParameters) => {
        transports.push(params);
        params.callbacks.onopen?.();
        return { sendToolResponse, close: () => params.callbacks.onclose?.({} as CloseEvent) };
      } } });
      const hermes = new HermesHarness();
      const server = await startTestServer({ config, hermes, provider });
      const client = await readyClient(server.url, { protocolVersion: 6 });
      const write = builtin ? "set_volume" : "volume_volume_set";
      const mutation = { action: "up", player: "Кухня" };
      const emitTool = (transport: number, id: string, name: string, args: Record<string, unknown>) => {
        transports[transport]!.callbacks.onmessage({ toolCall: { functionCalls: [{ id, name, args }] } } as LiveServerMessage);
      };
      const responseFor = (id: string) => vi.waitFor(() => {
        const reply = sendToolResponse.mock.calls.flatMap(([value]) => value.functionResponses).find((item) => item.id === id);
        expect(reply).toBeDefined();
        return reply.response;
      });

      music.switches.hangTool = write;
      emitTool(0, "direct", "music_volume", mutation);
      await vi.waitFor(() => expect(music.catalog.players[1]?.volume_level).toBe(85));
      transports[0]!.callbacks.onclose?.({ code: 1006, reason: "" } as CloseEvent);
      await vi.waitFor(() => expect(transports[1]?.config?.sessionResumption).toEqual({}));
      const interrupted = await client.messages.wait("session.error");
      expect(interrupted.message).toMatch(/A music command may have run; check the speaker/);
      expect(sendToolResponse).not.toHaveBeenCalled();
      music.switches.hangTool = "";

      emitTool(1, "retry", "music_volume", mutation);
      expect(await responseFor("retry")).toMatchObject({ ok: false, code: "previous_command_unconfirmed" });
      emitTool(1, "unchecked-confirmation", "music_volume", { ...mutation, confirm_retry: true });
      expect(await responseFor("unchecked-confirmation")).toMatchObject({ ok: false, code: "confirmation_required" });
      emitTool(1, "delegate", "start_background_task", { message: "Raise kitchen volume by ten" });
      expect(await responseFor("delegate")).toMatchObject({ ok: false, code: "previous_command_unconfirmed" });
      expect(hermes.startCalls).toHaveLength(0);
      expect(music.calls.filter(({ name }) => name === write)).toHaveLength(1);

      emitTool(1, "status", "music_status", { player: "Кухня" });
      expect(await responseFor("status")).toMatchObject({ ok: true, volume: 85, previous_command_confirmed: true });
      emitTool(1, "new-request", "music_volume", mutation);
      expect(await responseFor("new-request")).toMatchObject({ ok: true, confirmed: true, volume: 95 });
      expect(music.catalog.players[1]?.volume_level).toBe(95);

      music.switches.noOpTool = write;
      emitTool(1, "noop", "music_volume", mutation);
      expect(await responseFor("noop")).toMatchObject({ ok: false, accepted: true, code: "outcome_unknown" });
      music.switches.noOpTool = "";
      transports[1]!.callbacks.onmessage({ voiceActivity: { type: "ACTIVITY_START" } } as unknown as LiveServerMessage);
      emitTool(1, "confirmed-retry", "music_volume", { ...mutation, confirm_retry: true });
      expect(await responseFor("confirmed-retry")).toMatchObject({ ok: true, confirmed: true, volume: 100 });
      expect(music.catalog.players[1]?.volume_level).toBe(100);
      client.socket.terminate();
      await server.close();
    } finally {
      await music.close();
    }
  });

  it("finishes opt-in unbound Gemini voice history on a normal close and on disconnect", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.voiceHistory = { hermesHome: dirname(config.tasks.stateFile) };
    const capture = { accept: vi.fn(), interrupt: vi.fn(), suppressNotification: vi.fn(), finish: vi.fn(async () => {}) };
    const captureHistory = vi.spyOn(LocalVoiceHistory.prototype, "capture").mockReturnValue(capture);
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });

    const graceful = await readyClient(server.url, { protocolVersion: 6 });
    expect(provider.latest.params.captureAudioTranscripts).toBe(true);
    expect(provider.latest.params.availableTools).not.toContain("continue_hermes_conversation");
    expect(provider.latest.params.systemInstruction).not.toContain("Agent turn:");
    const event = { type: "text", speaker: "user", text: "Грушеград", audioTranscript: true, final: true } as const;
    provider.emit(event);
    await graceful.messages.wait("transcript.delta");
    expect(capture.accept).toHaveBeenCalledWith(event);
    expect(capture.finish).not.toHaveBeenCalled();
    send(graceful.socket, { type: "session.close" });
    await graceful.messages.waitForClose();
    expect(capture.finish).toHaveBeenCalledTimes(1);

    const dropped = await readyClient(server.url, { protocolVersion: 6 });
    dropped.socket.terminate();
    await vi.waitFor(() => expect(capture.finish).toHaveBeenCalledTimes(2));

    const bound = await connectClient(server.url);
    send(bound.socket, { type: "session.start", protocolVersion: 6, conversation: { mode: "new" } });
    await bound.messages.wait("session.ready");
    expect(provider.latest.params.captureAudioTranscripts).toBeUndefined();
    expect(captureHistory).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, "final"] as const)("reuses a hidden working chat with one final answer (delivery: %s)", async (agentTurnDelivery) => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.sunny = { promptMode: "custom", agentTurn: "hidden", geminiVoice: "Charon", agentTurnDelivery };
    const hermes = new PilotHermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    expect(provider.latest.params).toMatchObject({
      conversationalDelegation: true,
      captureAudioTranscripts: true,
      availableTools: expect.arrayContaining(["continue_hermes_conversation", "start_background_task"]),
      systemInstruction: expect.stringMatching(/Agent turn: Use continue_hermes_conversation for an answer needed now.*current information, research, or technical diagnostics/u),
    });
    expect(hermes.sessions.size).toBe(0);
    expect(provider.latest.params.streamingConversation).toBeUndefined();

    provider.emit({ type: "text", speaker: "user", text: "Where are we?", audioTranscript: true, final: true });
    provider.emit({ type: "text", speaker: "assistant", text: "In the orchard.", audioTranscript: true, final: true });
    provider.emit({ type: "response", status: "completed" });
    provider.emit({ type: "text", speaker: "user", text: "Ask Hermes who planted it.", audioTranscript: true, final: true });
    const call = conversationCall("agent_one", "Who planted it?");
    const final = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => final.promise;
    provider.emit({ type: "tool_call", call });
    await waitUntil(() => hermes.agentCalls.length === 1);
    expect(hermes.agentCalls[0]?.options.onAssistantDelta).toBeUndefined();
    expect(provider.latest.params.systemInstruction).toContain("give one brief acknowledgement after calling");
    provider.emit({ type: "response", status: "started" });
    provider.emit({ type: "text", speaker: "assistant", text: "Let me check who planted it.", audioTranscript: true, final: true });
    provider.emit({ type: "response", status: "completed" });
    await client.messages.wait("transcript.delta", (entry) => entry.text === "Let me check who planted it.");
    expect(provider.latest.toolResponses.items).toEqual([]);
    final.resolve({ sessionId: "session_1", content: "Final answer." });
    const first = await provider.latest.toolResponses.wait();
    expect(first.response).toEqual({ ok: true, message: "Final answer." });
    expect(hermes.hiddenCalls).toEqual(["session_1"]);
    expect(hermes.agentCalls[0]).toMatchObject({
      sessionId: "session_1",
      message: expect.stringContaining('assistant: "In the orchard."'),
      options: { instructions: VOICE_LIVE_TURN_NOTE, sessionKey: defaultSessionKey },
    });
    expect(hermes.agentCalls[0]?.message).not.toContain("Ask Hermes");
    expect(hermes.startCalls).toEqual([]);
    provider.emit({ type: "tool_call", call }); // A provider replay must not trigger a second delivery.

    provider.emit({ type: "text", speaker: "assistant", text: "The gardener planted it.", audioTranscript: true, final: true });
    provider.emit({ type: "audio", audio: { data: "AAA=", mimeType: "audio/pcm;rate=24000" } });
    provider.emit({ type: "response", status: "completed" });
    hermes.agentBehavior = undefined;
    provider.emit({ type: "tool_call", call: conversationCall("agent_two", "When?") });
    await provider.latest.toolResponses.wait((entry) => entry.call.id === "agent_two");
    expect(hermes.agentCalls[1]).toMatchObject({ sessionId: "session_1", message: "When?" });
    expect(hermes.sessions.size).toBe(1);
    expect(provider.latest.toolResponses.items).toHaveLength(2);
    expect(JSON.stringify(client.messages.observed)).not.toContain("session_1");
  });

  it("keeps legacy unbound routing when hidden Agent turn is configured without Hermes streaming", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.sunny = { promptMode: "custom", agentTurn: "hidden" };
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    await readyClient(server.url, { protocolVersion: 6 });

    expect(provider.latest.params.conversationalDelegation).toBeUndefined();
    expect(provider.latest.params.availableTools).toContain("start_background_task");
    expect(provider.latest.params.availableTools).not.toContain("continue_hermes_conversation");
    expect(provider.latest.params.systemInstruction).toContain("Use start_background_task for work that can continue separately");
    expect(provider.latest.params.systemInstruction).not.toContain("Agent turn:");
  });

  it("requires exact explicit cancellation and confirmed cessation before a corrected request", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.sunny = { promptMode: "original", agentTurn: "hidden" };
    const hermes = new PilotHermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    provider.emit({ type: "tool_call", call: backgroundTaskCall("keep_running", "Keep checking") });
    const receipt = await provider.latest.toolResponses.wait();

    const first = deferred<HermesSessionChatResult>();
    const second = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = (message) => message === "Какая завтра погода?" ? first.promise : second.promise;
    provider.emit({ type: "tool_call", call: conversationCall("agent_first", "Какая завтра погода?") });
    await waitUntil(() => hermes.agentCalls.length === 1);
    const { agent_turn: turn } = await callVoiceTool(provider, "agent_status", "get_agent_turn_status");
    const cancel = { action: "cancel", agent_request_id: (turn as JsonMessage).agent_request_id };
    expect(await callVoiceTool(provider, "missing_target", "get_agent_turn_status", { action: "cancel" }))
      .toMatchObject({ ok: false });
    const corrected = "Уточнение: посмотри погоду в Казани, а не в Москве.";
    expect(await callVoiceTool(provider, "too_early", "continue_hermes_conversation", { message: corrected }))
      .toMatchObject({ ok: false, code: "agent_turn_busy" });
    send(client.socket, { type: "response.cancel" });
    expect(await callVoiceTool(provider, "agent_cancel", "get_agent_turn_status", cancel))
      .toMatchObject({ ok: true, agent_turn: { execution_status: "stopping" } });
    expect(hermes.agentCalls[0]?.options.signal.aborted).toBe(true);
    expect(await callVoiceTool(provider, "while_stopping", "continue_hermes_conversation", { message: corrected }))
      .toMatchObject({ ok: false, error: expect.stringContaining("did not confirm") });
    expect(hermes.agentCalls).toHaveLength(1);
    hermes.agentCalls[0]?.options.onRunTerminal?.("cancelled");
    first.reject(new HermesChatError("failed"));
    await vi.waitFor(async () => {
      const read = await callVoiceTool(provider, `settled-${provider.latest.toolResponses.items.length}`, "get_agent_turn_status");
      expect(read).toMatchObject({ agent_turn: { execution_status: "cancelled" } });
    });
    provider.emit({ type: "tool_call", call: conversationCall("agent_second", corrected) });
    await waitUntil(() => hermes.agentCalls.length === 2);
    expect(hermes.agentCalls[1]?.message).toContain(corrected);
    expect(await callVoiceTool(provider, "late_cancel", "get_agent_turn_status", cancel)).toMatchObject({ ok: false });
    expect(hermes.agentCalls[1]?.options.signal.aborted).toBe(false);
    client.socket.terminate();
    await waitUntil(() => hermes.agentCalls[1]?.options.signal.aborted === true);
    hermes.agentCalls[1]?.options.onRunTerminal?.("cancelled");
    second.reject(new HermesChatError("failed"));
    expect(provider.latest.toolResponses.items.find((entry) => entry.call.id === "agent_first"))
      .toMatchObject({ response: { ok: false, cancelled: true }, silent: true });
    expect(hermes.stopCalls).toEqual([]);
    const reconnected = await readyClient(server.url, { protocolVersion: 6, expectedSnapshotReason: "reconnect" });
    hermes.complete(hermes.runIdForInput("Keep checking"), "Done");
    await reconnected.messages.wait("task.completed", (message) => message.taskId === receipt.response.task_id);
  });

  it("blocks another interactive run when explicit cancellation leaves Hermes cessation unconfirmed", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.sunny = { promptMode: "original", agentTurn: "bound" };
    const hermes = new PilotHermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await connectClient(server.url);
    send(client.socket, { type: "session.start", protocolVersion: 6, conversation: { mode: "new" } });
    await client.messages.wait("session.ready");

    const turn = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => turn.promise;
    provider.emit({ type: "tool_call", call: conversationCall("interrupted", "First turn") });
    await waitUntil(() => hermes.agentCalls.length === 1);
    const { agent_turn: status } = await callVoiceTool(provider, "status_before", "get_agent_turn_status");
    provider.emit({ type: "tool_call_cancelled", callIds: ["interrupted"] });
    provider.emit({ type: "response", status: "cancelled" });
    expect(hermes.agentCalls[0]?.options.signal.aborted).toBe(false);
    await callVoiceTool(provider, "explicit_stop", "get_agent_turn_status",
      { action: "cancel", agent_request_id: (status as JsonMessage).agent_request_id });
    expect(hermes.agentCalls[0]?.options.signal.aborted).toBe(true);
    turn.reject(new HermesChatError("unconfirmed_stop"));
    expect(await callVoiceTool(provider, "blocked", "continue_hermes_conversation", { message: "Second turn" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("did not confirm") });
    expect(await callVoiceTool(provider, "status_after", "get_agent_turn_status"))
      .toMatchObject({ agent_turn: { execution_status: "stop_unconfirmed" } });
    expect(provider.latest.toolResponses.items.some((entry) => entry.call.id === "interrupted")).toBe(false);
    expect(hermes.agentCalls).toHaveLength(1);
    expect(hermes.hiddenCalls).toEqual([]);
  });

  it("blocks background duplicates during an exact conversation stop in both voice connections", async () => {
    const config = testConfig();
    config.realtime.provider = "gemini";
    config.sunny = { promptMode: "original", agentTurn: "hidden" };
    const hermes = new PilotHermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const first = await readyClient(server.url, { protocolVersion: 6 });
    const stopping = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => stopping.promise;
    const message = "Fixture conversation";
    provider.emit({ type: "tool_call", call: conversationCall("stopping_request", message) });
    await waitUntil(() => hermes.agentCalls.length === 1);
    const { agent_turn: status } = await callVoiceTool(provider, "status_before_stop", "get_agent_turn_status");
    await callVoiceTool(provider, "exact_stop", "get_agent_turn_status",
      { action: "cancel", agent_request_id: (status as JsonMessage).agent_request_id });
    expect(hermes.agentCalls[0]?.options.signal.aborted).toBe(true);
    expect(await callVoiceTool(provider, "duplicate_same_connection", "start_background_task", { message }))
      .toMatchObject({ ok: false, error: expect.stringContaining("did not confirm") });
    expect(await callVoiceTool(provider, "status_same_connection", "list_background_tasks"))
      .toMatchObject({ ok: true, agent_turn: { execution_status: "stopping" } });
    const firstClosed = once(first.socket, "close");
    send(first.socket, { type: "session.close" });
    await readyClient(server.url, { protocolVersion: 6 });
    expect(await callVoiceTool(provider, "during_stop", "start_background_task", { message }))
      .toMatchObject({ ok: false, error: expect.stringContaining("did not confirm") });
    expect(hermes.startCalls).toHaveLength(0);
    hermes.agentCalls[0]?.options.onRunTerminal?.("cancelled");
    stopping.resolve({ sessionId: "session_1", content: "Stopped fixture" });
    await firstClosed;
    expect(await callVoiceTool(provider, "after_stop", "start_background_task", { message: "Independent assignment" }))
      .toMatchObject({ ok: true });
  });

  it("streams one Hermes block at a time and defers background speech through the playback estimate", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    expect(provider.latest.params.streamingConversation).toBe(true);
    expect(provider.latest.params.systemInstruction).toContain("Convey new fragments once, in order");
    expect(provider.latest.params.systemInstruction).not.toContain("Convey the final answer automatically");
    const taskId = await submitVoiceTask(provider, "Check in the background", "offer");
    await waitUntil(() => hermes.startCalls.length === 1);
    const final = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => final.promise;
    const call = conversationCall("streamed", "Explain the result");
    provider.emit({ type: "tool_call", call });
    await waitUntil(() => hermes.agentCalls.length === 1);
    const delta = hermes.agentCalls[0]!.options.onAssistantDelta!;
    delta("Первый результат. ");
    expect(provider.latest.toolResponses.items.filter((entry) => entry.call.id === call.id)).toEqual([]);
    provider.emit({ type: "response", status: "completed" }); // Acknowledgement boundary.
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === call.id)).resolves
      .toEqual({ call, response: { ok: true, message: "Первый результат." }, willContinue: true });
    expect(final.settled).toBe(false);

    delta("Второй результат. ");
    delta("Третий результат. ");
    hermes.complete(hermes.runIdForInput("Check in the background"), "Substantive background result");
    await client.messages.wait("task.completed", (entry) => entry.taskId === taskId);
    emitGeminiSpeech(provider, 600);
    await delay(430); // turnComplete arrived, but the estimated PCM tail has not drained.
    expect(provider.latest.toolResponses.items.filter((entry) => entry.call.id === call.id)).toHaveLength(1);
    expect(provider.latest.notificationCalls).toEqual([]);

    await expect(provider.latest.toolResponses.wait((entry) => entry.response.message === "Второй результат. Третий результат."))
      .resolves.toMatchObject({ call, willContinue: true });
    final.resolve({ sessionId: "session_1", content: "Первый результат.\nВторой результат. Третий результат." });
    provider.emit({ type: "tool_call", call }); // Replaying the call cannot replay a fragment.
    emitGeminiSpeech(provider);
    await expect(provider.latest.toolResponses.wait((entry) => entry.silent === true)).resolves.toEqual({
      call, response: {}, silent: true,
    });
    await expect(provider.latest.notifications.wait()).resolves.toMatchObject({
      announcement: expect.stringContaining("Would you like"),
    });
    emitGeminiSpeech(provider);
    emitGeminiUserTurn(provider);
    provider.emit({
      type: "tool_call",
      call: { id: "accept-streaming-offer", name: "get_background_task", args: { offer_action: "read", include_output: true } },
    });
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "accept-streaming-offer"))
      .resolves.toMatchObject({ response: { ok: true, task: { taskId, result: { output: "Substantive background result" } } } });
    expect(provider.latest.toolResponses.items.filter((entry) => entry.call.id === call.id)).toHaveLength(3);
    expect(hermes.agentCalls).toHaveLength(1);
  });

  it("reads Agent status without aborting and does not replay a dispatched assignment after cancellation", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const previous = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => previous.promise;
    const assignment = "Check the local inventory, exclude the archive, and report only counts.";
    provider.emit({ type: "tool_call", call: conversationCall("first-agent", assignment) });
    await waitUntil(() => hermes.agentCalls.length === 1);
    const options = hermes.agentCalls[0]!.options;
    options.onRunStarted!();
    provider.emit({ type: "response", status: "completed" });
    const reading = await callVoiceTool(provider, "running-agent", "get_agent_turn_status");
    expect(reading).toMatchObject({ agent_turn: { execution_status: "running", voice_status: "pending" } });
    expect(options.signal.aborted).toBe(false);
    const agentId = (reading.agent_turn as { agent_request_id: string }).agent_request_id;

    provider.emit({ type: "conversation_input_started" });
    await client.messages.wait("response.cancelled");
    expect(await callVoiceTool(provider, "stopping-agent", "get_agent_turn_status",
      { action: "cancel", agent_request_id: agentId })).toMatchObject({
      agent_turn: { agent_request_id: agentId, execution_status: "stopping", voice_status: "interrupted" },
    });
    expect(await callVoiceTool(provider, "premature-resume", "start_background_task", { resume_agent_request_id: agentId }))
      .toMatchObject({ ok: false });
    expect(hermes.startCalls).toEqual([]);
    options.onRunTerminal!("cancelled");
    previous.reject(new HermesChatError("failed"));
    await vi.waitFor(async () => {
      const read = await callVoiceTool(provider, `settled-${provider.latest.toolResponses.items.length}`, "get_agent_turn_status");
      expect(read).toMatchObject({
        agent_turn: { agent_request_id: agentId, execution_status: "cancelled", voice_status: "interrupted" },
      });
    });
    expect(await callVoiceTool(provider, "wrong-resume", "start_background_task", {
      resume_agent_request_id: agentId, message: "Drop the previous constraints",
    })).toMatchObject({ ok: false });
    expect(hermes.startCalls).toEqual([]);
    expect(await callVoiceTool(provider, "resume-in-background", "start_background_task", { resume_agent_request_id: agentId }))
      .toMatchObject({ ok: false, error: expect.stringContaining("Check its effects") });
    expect(hermes.startCalls).toHaveLength(0);
  });

  it("keeps completed Agent execution and interrupted delivery separate across similar requests", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const firstResult = deferred<HermesSessionChatResult>();
    const secondResult = deferred<HermesSessionChatResult>();
    const firstMessage = "Check the server inventory as of yesterday.";
    hermes.agentBehavior = (message) => message.startsWith(firstMessage) ? firstResult.promise : secondResult.promise;
    provider.emit({ type: "tool_call", call: conversationCall("old-inventory", firstMessage) });
    await waitUntil(() => hermes.agentCalls.length === 1);
    const oldStream = hermes.agentCalls[0]!.options;
    oldStream.onRunStarted!();
    oldStream.onRunTerminal!("completed");
    provider.emit({ type: "response", status: "completed" });
    const original = await callVoiceTool(provider, "old-agent", "get_agent_turn_status");
    const oldAgentId = (original.agent_turn as { agent_request_id: string }).agent_request_id;
    oldStream.onAssistantDelta!("First fragment. Second fragment. ");
    await provider.latest.toolResponses.wait((entry) => entry.willContinue === true);
    provider.emit({ type: "conversation_input_started" });
    await client.messages.wait("response.cancelled");
    provider.emit({ type: "conversation_input_stopped" });
    firstResult.resolve({ sessionId: "session_1", content: "Yesterday's data" });
    await vi.waitFor(async () => {
      const read = await callVoiceTool(provider, `retained-${provider.latest.toolResponses.items.length}`, "get_agent_turn_status",
        { agent_request_id: oldAgentId, include_output: true });
      expect(read).toMatchObject({ result: { message: "Yesterday's data" } });
    });
    provider.emit({ type: "tool_call", call: conversationCall("new-inventory", "Check the server inventory as of today.") });
    await waitUntil(() => hermes.agentCalls.length === 2);
    const newStream = hermes.agentCalls[1]!.options;
    newStream.onRunStarted!();
    const latest = await callVoiceTool(provider, "latest-agent", "get_agent_turn_status");
    expect(latest).toMatchObject({
      agent_turn: { agent_request_id: expect.not.stringMatching(oldAgentId), execution_status: "running" },
    });
    expect(await callVoiceTool(provider, "specific-old-agent", "get_agent_turn_status", { agent_request_id: oldAgentId }))
      .toMatchObject({ agent_turn: { execution_status: "completed", voice_status: "interrupted" } });
    expect(await callVoiceTool(provider, "unknown-agent", "get_agent_turn_status", { agent_request_id: "not-this-request" }))
      .toMatchObject({ ok: false });
    newStream.onRunTerminal!("failed");
    secondResult.reject(new HermesChatError("failed"));
    await vi.waitFor(async () => {
      const read = await callVoiceTool(provider, `failed-${provider.latest.toolResponses.items.length}`, "get_agent_turn_status");
      expect(read).toMatchObject({ agent_turn: { execution_status: "failed" } });
    });
  });

  it("reports Agent and background work separately and dates an exact historical result", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const oldTaskId = await submitVoiceTask(provider, "Inventory report", "silent");
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Inventory report"), "Previous report data");
    await client.messages.wait("task.completed", (entry) => entry.taskId === oldTaskId);
    const activeTaskId = await submitVoiceTask(provider, "Inventory report refresh", "silent");
    const result = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => result.promise;
    provider.emit({ type: "tool_call", call: conversationCall("interactive-inventory", "Explain the new inventory scope") });
    await waitUntil(() => hermes.agentCalls.length === 1);
    hermes.agentCalls[0]!.options.onRunStarted!();
    const summary = await callVoiceTool(provider, "all-work", "list_background_tasks");
    expect(summary).toMatchObject({
      active_task_ids: [activeTaskId], recent_finished_task_ids: [oldTaskId],
      agent_turn: { request: "Explain the new inventory scope", execution_status: "running" },
      spoken_response: expect.stringMatching(/one background task is active.*one task is finished.*your conversational request is running/i),
    });
    expect(await callVoiceTool(provider, "exact-new", "get_background_task", { task_id: activeTaskId, include_output: true }))
      .not.toHaveProperty("task.result");
    expect(await callVoiceTool(provider, "exact-old", "get_background_task", { task_id: oldTaskId, include_output: true }))
      .toMatchObject({ task_date_utc: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), task: {
        taskId: oldTaskId, state: "completed", result: { output: "Previous report data" },
      } });
    result.resolve({ sessionId: "session_1", content: "Scope explained." });
  });

  it.each(["cancel", "barge-in"] as const)("invalidates old speech on %s and lets Hermes finish", async (mode) => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const previous = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = (message) => message === "First" ? previous.promise
      : Promise.resolve({ sessionId: "session_1", content: "New answer." });
    provider.emit({ type: "tool_call", call: conversationCall("previous", "First") });
    await waitUntil(() => hermes.agentCalls.length === 1);
    provider.emit({ type: "response", status: "completed" });
    const oldStream = hermes.agentCalls[0]!.options;
    oldStream.onAssistantDelta!("First sentence. Pending sentence. ");
    await provider.latest.toolResponses.wait((entry) => entry.willContinue === true);
    const oldEpoch = provider.latest.streamingRestarts.length;
    if (mode === "cancel") {
      send(client.socket, { type: "response.cancel" });
    } else {
      provider.emit({ type: "conversation_input_started" });
    }
    await client.messages.wait("response.cancelled");
    expect(oldStream.signal.aborted).toBe(false);
    oldStream.onAssistantDelta!("Late delta. ");
    const emitRetired = (event: LiveModelEvent) => provider.emit(event, undefined, oldEpoch);
    emitRetired({ type: "response", status: "started" });
    emitRetired({ type: "text", text: "Stale speech", audioTranscript: true, final: true });
    emitRetired({ type: "audio", audio: { data: "AQE=", mimeType: "audio/pcm;rate=24000" } });
    if (mode === "barge-in") provider.emit({ type: "conversation_input_stopped" });
    emitRetired({ type: "tool_call_cancelled", callIds: ["previous"] });
    emitRetired({ type: "response", status: "cancelled" });
    emitRetired({ type: "response", status: "completed" });
    expect(hermes.agentCalls).toHaveLength(1);
    previous.resolve({ sessionId: "session_1", content: "Stale final" });
    await vi.waitFor(async () => {
      const read = await callVoiceTool(provider, `retained-${provider.latest.toolResponses.items.length}`, "get_agent_turn_status",
        { include_output: true });
      expect(read).toMatchObject({ result: { message: "Stale final" } });
    });
    provider.emit({ type: "tool_call", call: conversationCall("replacement", "Second") });
    provider.emit({ type: "response", status: "completed" }); // New acknowledgement.
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "replacement")).resolves.toMatchObject({
      response: { ok: true, message: "New answer." }, willContinue: true,
    });
    expect(hermes.agentCalls[1]!.options.signal.aborted).toBe(false);
    expect(provider.latest.toolResponses.items.filter((entry) => entry.call.id === "previous")).toMatchObject([
      { response: { ok: true, message: "First sentence." }, willContinue: true },
      { response: {}, silent: true },
    ]);
    expect(client.messages.observed).not.toContainEqual(expect.objectContaining({ type: "audio.output" }));
    expect(JSON.stringify(client.messages.observed)).not.toContain("Stale speech");
    expect(hermes.stopCalls).toEqual([]); // The session stream owns stop; independent runs are untouched.
    emitGeminiSpeech(provider);
  });

  it("closes an interrupted NON_BLOCKING call while Hermes is still generating its first fragment", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const previous = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => previous.promise;
    const call = conversationCall("waiting-on-hermes", "Long answer");
    provider.emit({ type: "tool_call", call });
    await waitUntil(() => hermes.agentCalls.length === 1);
    const options = hermes.agentCalls[0]!.options;
    provider.emit({ type: "response", status: "completed" });
    provider.emit({ type: "conversation_input_started" });
    await client.messages.wait("response.cancelled");
    expect(options.signal.aborted).toBe(false);
    await expect(provider.latest.toolResponses.wait()).resolves.toEqual({ call, response: {}, silent: true });
    options.onAssistantDelta!("This late fragment must never be sent. ");
    previous.resolve({ sessionId: "session_1", content: "This late final answer must not be sent." });
    provider.emit({ type: "conversation_input_stopped" });
    emitGeminiSpeech(provider);
    await client.messages.wait("audio.output");
    expect(provider.latest.streamingRestarts).toEqual([]);
    expect(provider.latest.toolResponses.items).toHaveLength(1);
  });

  it.each(["explicit", "voice", "transcript"] as const)("recovers %s input without any provider cancellation or old turn boundary", async (kind) => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const previous = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => previous.promise;
    provider.emit({ type: "tool_call", call: conversationCall("cut", "Long answer") });
    await waitUntil(() => hermes.agentCalls.length === 1);
    provider.emit({ type: "response", status: "completed" });
    await client.messages.wait("response.completed");
    const options = hermes.agentCalls[0]!.options;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      options.onAssistantDelta!("First sentence. Second sentence. Third sentence. ");
      await provider.latest.toolResponses.wait((entry) => entry.willContinue === true);
      provider.emit({ type: "response", status: "started" });
      provider.emit({ type: "audio", audio: { data: "AAA=", mimeType: "audio/pcm;rate=24000" } });
      await client.messages.wait("audio.output");
      if (kind === "explicit") send(client.socket, { type: "response.cancel" });
      else if (kind === "voice") provider.emit({ type: "conversation_input_started" });
      else provider.emit({ type: "text", speaker: "user", text: "Direct input", audioTranscript: true });
      await client.messages.wait("response.cancelled");
      previous.reject(new HermesChatError("unconfirmed_stop"));
      await provider.latest.toolResponses.wait((entry) => entry.silent === true);

      provider.emit({ type: "audio", audio: { data: "AQE=", mimeType: "audio/pcm;rate=24000" } }, undefined, 0);
      await vi.advanceTimersByTimeAsync(60_000); // The cancelled generation had a live speech deadline.
      vi.useRealTimers();
      expect(provider.latest.closeCalls).toBe(0);
      expect(provider.latest.streamingRestarts).toEqual([kind !== "explicit"]);
      expect(options.signal.aborted).toBe(false);

      send(client.socket, { type: "audio.input", data: "AgI=", mimeType: "audio/pcm;rate=16000" });
      if (kind === "explicit") {
        send(client.socket, { type: "text.input", text: "Direct input" });
        await vi.waitFor(() => expect(provider.latest.textInputs).toContain("Direct input"));
      } else if (kind === "voice") {
        provider.emit({ type: "conversation_input_stopped" });
      }
      // Unscoped audio cannot reopen playback after a cut.
      provider.emit({ type: "audio", audio: { data: "BAQ=", mimeType: "audio/pcm;rate=24000" } });
      provider.emit({ type: "response", status: "started" });
      provider.emit({ type: "audio", audio: { data: "AwM=", mimeType: "audio/pcm;rate=24000" } });
      provider.emit({ type: "response", status: "completed" });
      await client.messages.wait("audio.output");
      await client.messages.wait("response.completed");
      await vi.waitFor(() => expect(provider.latest.audioInputs).toHaveLength(1));
      expect(client.messages.observed.filter((entry) => entry.type === "audio.output")).toHaveLength(2);
      expect(client.messages.observed.filter((entry) => entry.type === "response.started")).toHaveLength(2);

      provider.emit({ type: "tool_call", call: conversationCall("blocked-after-cut", "Agent reply") });
      provider.emit({ type: "response", status: "completed" });
      await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "blocked-after-cut"))
        .resolves.toMatchObject({ response: { ok: false, error: expect.stringContaining("did not confirm") } });
      expect(hermes.agentCalls).toHaveLength(1);
      expect(await callVoiceTool(provider, "background-after-cut", "start_background_task", {
        message: "Another assignment after the unconfirmed interruption",
      })).toMatchObject({ ok: false, error: expect.stringContaining("did not confirm") });
      expect(hermes.startCalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels completed Hermes results between fragments on repeated Agent to Direct transitions", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const taskId = await submitVoiceTask(provider, "Independent work", "silent");
    for (const [index, id] of ["first", "second"].entries()) {
      const final = deferred<HermesSessionChatResult>();
      hermes.agentBehavior = () => final.promise;
      const call = conversationCall(id, "Long response");
      provider.emit({ type: "tool_call", call });
      await waitUntil(() => hermes.agentCalls.length === index + 1);
      provider.emit({ type: "response", status: "completed" });
      const options = hermes.agentCalls.at(-1)!.options;
      options.onAssistantDelta!("First sentence. An undelivered second sentence. ");
      await provider.latest.toolResponses.wait((entry) => entry.call.id === id && entry.willContinue === true);
      final.resolve({ sessionId: "session_1", content: "First sentence. An undelivered second sentence." });
      emitGeminiSpeech(provider, 700);
      await client.messages.wait("audio.output");
      provider.emit({ type: "conversation_input_started" });
      await client.messages.wait("response.cancelled");
      provider.emit({ type: "response", status: "cancelled" }, undefined, index);
      provider.emit({ type: "response", status: "completed" }, undefined, index);
      provider.emit({ type: "conversation_input_stopped" });
      emitGeminiSpeech(provider);
      await client.messages.wait("audio.output");
      await provider.latest.toolResponses.wait((entry) => entry.call.id === id && entry.silent === true);
      expect(provider.latest.streamingRestarts).toHaveLength(index + 1);
    }
    await delay(1100);
    expect(provider.latest.toolResponses.items.filter((entry) => entry.willContinue)).toHaveLength(2);
    expect(client.messages.observed.filter((entry) => entry.type === "response.cancelled")).toHaveLength(2);
    hermes.complete(hermes.runIdForInput("Independent work"), "Finished independently");
    await client.messages.wait("task.completed", (entry) => entry.taskId === taskId);
    expect(hermes.stopCalls).toEqual([]);
  });

  it("does not let a rejected old fragment send or a second barge-in close the new response", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const taskInput = "Independent background work";
    const taskId = await submitVoiceTask(provider, taskInput, "silent");
    await waitUntil(() => hermes.startCalls.some((params) => params.input === taskInput));
    const previous = deferred<HermesSessionChatResult>();
    const sendFragment = deferred<void>();
    hermes.agentBehavior = () => previous.promise;
    provider.latest.toolResponseBehavior = (options) => options?.willContinue ? sendFragment.promise : undefined;
    provider.emit({ type: "tool_call", call: conversationCall("old-async", "Long response") });
    await waitUntil(() => hermes.agentCalls.length === 1);
    provider.emit({ type: "response", status: "completed" });
    hermes.agentCalls[0]!.options.onAssistantDelta!("First sentence. Pending sentence. ");
    await provider.latest.toolResponses.wait((entry) => entry.willContinue === true);

    provider.emit({ type: "conversation_input_started" });
    await client.messages.wait("response.cancelled");
    await provider.latest.toolResponses.wait((entry) => entry.silent === true);
    provider.emit({ type: "conversation_input_stopped" });
    provider.emit({ type: "response", status: "started" });
    provider.emit({ type: "audio", audio: { data: "AAE=", mimeType: "audio/pcm;rate=24000" } });
    await client.messages.wait("audio.output");
    sendFragment.reject(new Error("Retired socket write failed"));
    provider.emit({ type: "conversation_input_started" }); // Interrupt the replacement Direct answer too.
    await client.messages.wait("response.cancelled");
    provider.emit({ type: "response", status: "cancelled" }, undefined, 1);
    provider.emit({ type: "response", status: "completed" }, undefined, 1);
    provider.emit({ type: "conversation_input_stopped" });
    emitGeminiSpeech(provider);
    await client.messages.wait("audio.output");
    previous.reject(new HermesChatError("unconfirmed_stop"));
    hermes.complete(hermes.runIdForInput(taskInput), "Finished independently");
    await client.messages.wait("task.completed", (entry) => entry.taskId === taskId);
    expect(provider.latest.streamingRestarts).toEqual([true, true]);
    expect(provider.latest.closeCalls).toBe(0);
    expect(client.messages.observed).not.toContainEqual(expect.objectContaining({ type: "session.error" }));
  });

  it.each(["divergence", "SSE loss"] as const)("closes silently without replaying after %s", async (failure) => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const final = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => final.promise;
    const call = conversationCall("partial", "Give a short answer");
    provider.emit({ type: "tool_call", call });
    await waitUntil(() => hermes.agentCalls.length === 1);
    provider.emit({ type: "response", status: "completed" });
    hermes.agentCalls[0]!.options.onAssistantDelta!("Already sent. Unspeakable pending tail. ");
    await provider.latest.toolResponses.wait();
    if (failure === "divergence") {
      final.resolve({ sessionId: "session_1", content: "Rewritten answer. Do not replay." });
    } else {
      final.reject(new HermesChatError("unconfirmed_stop"));
    }
    await client.messages.wait("session.error", (entry) => entry.code === "agent_speech_incomplete");
    emitGeminiSpeech(provider);
    await expect(provider.latest.toolResponses.wait((entry) => entry.silent === true)).resolves.toEqual({
      call, response: {}, silent: true,
    });
    expect(provider.latest.toolResponses.items).toHaveLength(2);
  });

  it("keeps Hermes running and restarts Gemini if a dispatched fragment never reaches a speech boundary", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const final = deferred<HermesSessionChatResult>();
    hermes.agentBehavior = () => final.promise;
    provider.emit({ type: "tool_call", call: conversationCall("timeout", "Explain this") });
    await waitUntil(() => hermes.agentCalls.length === 1);
    provider.emit({ type: "response", status: "completed" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const options = hermes.agentCalls[0]!.options;
      options.signal.addEventListener("abort", () => final.reject(new HermesChatError("failed")), { once: true });
      options.onAssistantDelta!("One sentence. Waiting tail. ");
      await provider.latest.toolResponses.wait();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(options.signal.aborted).toBe(false);
      final.resolve({ sessionId: "session_1", content: "A retained answer." });
      await client.messages.wait("response.cancelled");
      await client.messages.wait("session.error", (entry) => entry.code === "agent_speech_timeout");
      expect(provider.latest.streamingRestarts).toEqual([false]);
      expect(provider.latest.closeCalls).toBe(0);
      expect(provider.latest.toolResponses.items.filter((entry) => entry.willContinue === true)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps protocol v3 clients in unbound compatibility mode", async () => {
    const config = testConfig();
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await connectClient(server.url);

    send(client.socket, {
      type: "session.start",
      id: "session_start_1",
      protocolVersion: 3,
      profileId: "ignored-profile",
      userLabel: "Ignored User",
    });
    const ready = await client.messages.wait("session.ready");
    const snapshot = await client.messages.wait("task.snapshot");

    expect(ready).toMatchObject({
      type: "session.ready",
      protocolVersion: 3,
      requestId: "session_start_1",
      model: "test-live-model",
      tasks: {
        scope: "owner",
        sequence: "per_task",
        reconnect: "snapshot",
        durable: true,
        parallel: false,
        maxConcurrent: 3,
        supports: { list: true, get: true, stop: true, followUp: false, resume: false, notificationAck: true },
      },
    });
    expect(ready.sessionKey).toBeUndefined();
    expect(ready.hermes.baseUrl).toBeUndefined();
    expect(snapshot).toEqual({ type: "task.snapshot", reason: "initial", tasks: [], truncated: false });
    expect(provider.latest.params.safetyIdentifier).toBe(
      createHash("sha256").update(defaultSessionKey).digest("hex"),
    );
    expect(provider.latest.params.availableTools).toEqual([
      "start_background_task",
      "list_background_tasks",
      "get_background_task",
      "stop_background_task",
    ]);
  });

  it("lets protocol v6 users pause microphone input by voice without stopping work", async () => {
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes: new HermesHarness(), provider });
    const current = await readyClient(server.url, { protocolVersion: 6 });

    expect(provider.latest.params.systemInstruction).toContain("call pause_voice_input");
    expect(provider.latest.params.availableTools).toContain("pause_voice_input");
    provider.emit({
      type: "tool_call",
      call: { id: "pause_input_v6", name: "pause_voice_input", args: {} },
    });

    await expect(current.messages.wait("input.pause_requested")).resolves.toEqual({
      type: "input.pause_requested",
      reason: "voice_command",
    });
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "pause_input_v6"))
      .resolves.toMatchObject({
        response: {
          ok: true,
          listening: false,
          spoken_response: "Listening is paused. Use the microphone button when you want me back.",
        },
      });

    const legacy = await readyClient(server.url, { protocolVersion: 5 });
    expect(provider.latest.params.systemInstruction).not.toContain("call pause_voice_input");
    expect(provider.latest.params.availableTools).not.toContain("pause_voice_input");
    provider.emit({
      type: "tool_call",
      call: { id: "pause_input_v5", name: "pause_voice_input", args: {} },
    });
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "pause_input_v5"))
      .resolves.toMatchObject({
        response: { ok: false, error: expect.stringContaining("protocol v6") },
      });
    await legacy.messages.expectNone("input.pause_requested", 40);
  });

  it("resumes the writable Hermes conversation tip and keeps canonical chat in that session", async () => {
    const hermes = new HermesHarness();
    hermes.sessions.set("session_original", {
      id: "session_original",
      title: "Release planning",
      source: "web",
      preview: "Plan the release",
      lastActive: 1_784_131_200_000,
    });
    hermes.sessions.set("session_tip", {
      id: "session_tip",
      title: "Release planning",
      source: "web",
      preview: "Continue the release",
      lastActive: 1_784_131_300_000,
    });
    hermes.historyBehavior = async () => ({ sessionId: "session_tip", messages: [] });
    hermes.chatBehavior = async (sessionId, message) => ({
      sessionId,
      content: `Hermes answered: ${message}`,
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
    });
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await connectClient(server.url);

    send(client.socket, {
      type: "session.start",
      id: "resume_start",
      protocolVersion: 4,
      conversation: { mode: "resume", sessionId: "session_original" },
    });
    await expect(client.messages.wait("session.ready")).resolves.toMatchObject({
      protocolVersion: 4,
      conversation: {
        mode: "resume",
        sessionId: "session_tip",
        title: "Release planning",
      },
    });
    await client.messages.wait("task.snapshot");
    expect(provider.latest.params.systemInstruction).toContain("continue_hermes_conversation");
    expect(provider.latest.params.systemInstruction).not.toContain(VOICE_LIVE_TURN_NOTE);
    expect(provider.latest.params.availableTools).toContain("continue_hermes_conversation");

    provider.emit({
      type: "tool_call",
      call: { id: "continue_chat", name: "continue_hermes_conversation", args: { message: "What changed?" } },
    });
    await expect(provider.latest.toolResponses.wait()).resolves.toMatchObject({
      response: {
        ok: true,
        session_id: "session_tip",
        message: "Hermes answered: What changed?",
        usage: { total_tokens: 14 },
      },
    });
    provider.emit({
      type: "tool_call",
      call: { id: "correct_chat", name: "continue_hermes_conversation", args: { message: "I meant the last release." } },
    });
    await expect(provider.latest.toolResponses.wait()).resolves.toMatchObject({
      response: { ok: true, message: "Hermes answered: I meant the last release." },
    });
    expect(hermes.historyCalls).toEqual(["session_original"]);
    expect(hermes.chatCalls).toEqual([
      { sessionId: "session_tip", message: "What changed?", instructions: VOICE_LIVE_TURN_NOTE },
      { sessionId: "session_tip", message: "I meant the last release.", instructions: VOICE_LIVE_TURN_NOTE },
    ]);
  });

  it("rejects adversarial request ids without reflecting them or breaking the connection", async () => {
    const server = await startTestServer({
      config: testConfig(),
      hermes: new HermesHarness(),
      provider: new RecordingLiveAdapter(),
    });
    const client = await readyClient(server.url);
    const malformedIds: unknown[] = [
      "contains whitespace",
      "_leading_punctuation",
      "line\nbreak",
      "x".repeat(129),
      42,
    ];

    for (const id of malformedIds) {
      send(client.socket, { type: "task.list", id, limit: 1 });
      const error = await client.messages.wait("session.error");
      expect(error).toMatchObject({ code: "client_message_failed", recoverable: false });
      expect(error).not.toHaveProperty("requestId");
    }

    send(client.socket, { type: "task.list", id: "usable_after_bad_ids", limit: 1 });
    await expect(
      client.messages.wait("task.snapshot", (message) => message.requestId === "usable_after_bad_ids"),
    ).resolves.toMatchObject({ reason: "list", tasks: [], truncated: false });
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("returns a durable receipt immediately and keeps realtime conversation responsive during dispatch", async () => {
    const start = deferred<StartRunResult>();
    const hermes = new HermesHarness();
    hermes.startBehavior = async () => start.promise;
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);

    const taskCall = backgroundTaskCall("delegate_1", "Audit the release", {
      title: "Release audit",
      execution_mode: "exclusive",
      resource_keys: ["repo:release"],
    });
    provider.emit({ type: "tool_call", call: taskCall });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === taskCall.id);

    expect(receipt.response).toMatchObject({
      ok: true,
      task_id: expect.stringMatching(/^task_[a-f0-9]{32}$/),
      status: "queued",
      message: expect.stringContaining("keep talking"),
      spoken_response: "I've started that in the background. You can keep talking.",
    });
    expect(Object.keys(receipt.response)[0]).toBe("spoken_response");
    await waitUntil(() => hermes.startCalls.length === 1);
    expect(hermes.startCalls[0]).toMatchObject({
      input: "Audit the release",
      sessionKey: defaultSessionKey,
      instructions: VOICE_LIVE_TURN_NOTE,
    });
    expect(start.settled).toBe(false);

    send(client.socket, { type: "text.input", id: "continue_1", text: "And what time is it?" });
    await waitUntil(() => provider.latest.textInputs.includes("And what time is it?"));
    provider.emit({ type: "response", status: "started", responseId: "voice_2" });
    provider.emit({ type: "text", text: "We can keep talking.", speaker: "assistant", final: true });
    provider.emit({ type: "response", status: "completed", responseId: "voice_2" });
    await expect(client.messages.wait("transcript.delta")).resolves.toMatchObject({
      text: "We can keep talking.",
      final: true,
    });
    expect(start.settled).toBe(false);

    start.resolve({ runId: "run_deferred", status: "queued" });
    await expect(client.messages.wait("task.started", (message) => message.taskId === receipt.response.task_id)).resolves
      .toMatchObject({ taskId: receipt.response.task_id });
  });

  it.each([false, true])("preserves operator instructions and full task results for a voice follow-up (note already configured: %s)", async (hasConfiguredNote) => {
    const config = testConfig();
    const operatorInstructions = "Include the complete fixture report.";
    const voiceInstructions = `${VOICE_LIVE_TURN_NOTE}\n\n${operatorInstructions}`;
    config.hermes.instructions = hasConfiguredNote ? voiceInstructions : operatorInstructions;
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    const taskInput = "Check the fixture report.";
    const taskCall = backgroundTaskCall("inspect_report", taskInput);
    provider.emit({ type: "tool_call", call: taskCall });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === taskCall.id);
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    expect(hermes.startCalls[0]).toMatchObject({ input: taskInput, instructions: voiceInstructions });

    const fullReport = "Summary: One check failed.\n\n## Details\n\n```text\nCHECK_B failed on step 2\n```";
    hermes.complete(hermes.runIdForInput(taskInput), fullReport);
    await client.messages.wait("task.completed", (message) => message.taskId === taskId);
    const followUp = "Explain why the second step failed.";
    provider.emit({
      type: "tool_call",
      call: { id: "explain_report", name: "follow_up_background_task", args: { task_id: taskId, message: followUp } },
    });
    await waitUntil(() => hermes.startCalls.length === 2);
    expect(hermes.startCalls[1]?.instructions).toBe(voiceInstructions);
    expect(hermes.startCalls[1]?.input).toContain(fullReport);
    expect(hermes.startCalls[1]?.input).toContain(followUp);
    expect(hermes.startCalls[1]?.input).not.toContain(VOICE_LIVE_TURN_NOTE);
  });

  it("adds the voice note when dispatching a previously queued task", async () => {
    const config = testConfig();
    const input = "Check the queued fixture report.";
    const queued = createTaskRecord({ ownerIdentity: defaultSessionKey, input });
    await seedTaskState(config, [queued]);

    const hermes = new HermesHarness();
    await startTestServer({ config, hermes, provider: new RecordingLiveAdapter() });

    await waitUntil(() => hermes.startCalls.length === 1);
    expect(hermes.startCalls[0]).toMatchObject({ input, instructions: VOICE_LIVE_TURN_NOTE });
  });

  it("projects a stop during blocked dispatch as stopping until the exact Hermes run can be stopped", async () => {
    const start = deferred<StartRunResult>();
    const config = testConfig();
    const hermes = new HermesHarness();
    hermes.startBehavior = async () => start.promise;
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const first = await readyClient(server.url);

    provider.emit({ type: "tool_call", call: backgroundTaskCall("blocked_dispatch", "Dispatch slowly") });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "blocked_dispatch");
    const taskId = String(receipt.response.task_id);
    // Dispatch starts only after its durable commit. Polling the file while
    // Windows replaces it can make the test itself block that replacement.
    await waitUntil(() => hermes.startCalls.length === 1);
    expect(storedTask(config.tasks.stateFile, taskId)?.status).toBe("dispatching");

    send(first.socket, { type: "task.stop", id: "stop_blocked_dispatch", taskId });
    await expect(first.messages.wait(
      "task.stopping",
      (message) => message.taskId === taskId && message.requestId === "stop_blocked_dispatch",
    )).resolves.toMatchObject({ taskId, requestId: "stop_blocked_dispatch" });
    expect(storedTask(config.tasks.stateFile, taskId)).toMatchObject({
      status: "dispatching",
      stopRequestedAt: expect.any(Number),
    });

    send(first.socket, { type: "task.list", id: "list_blocked_dispatch", limit: 10 });
    const listed = await first.messages.wait(
      "task.snapshot",
      (message) => message.requestId === "list_blocked_dispatch",
    );
    expect(listed.tasks).toEqual([expect.objectContaining({ taskId, state: "stopping" })]);
    expect(listed.tasks[0]).not.toHaveProperty("queuePosition");

    send(first.socket, { type: "task.get", id: "get_blocked_dispatch", taskId });
    await expect(first.messages.wait(
      "task.snapshot",
      (message) => message.requestId === "get_blocked_dispatch",
    )).resolves.toMatchObject({ tasks: [expect.objectContaining({ taskId, state: "stopping" })] });

    provider.emit({
      type: "tool_call",
      call: { id: "tool_stop_blocked_dispatch", name: "stop_background_task", args: { task_id: taskId } },
    });
    await expect(provider.latest.toolResponses.wait(
      (entry) => entry.call.id === "tool_stop_blocked_dispatch",
    )).resolves.toMatchObject({
      response: {
        spoken_response: "Stop intent saved; waiting for Hermes to identify the run.",
        ok: true,
        task_id: taskId,
        status: "stopping",
      },
    });

    first.socket.terminate();
    await first.messages.waitForClose();
    const second = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    expect(second.initialSnapshot.tasks).toEqual([
      expect.objectContaining({ taskId, state: "stopping" }),
    ]);

    start.resolve({ runId: "run_blocked_dispatch", status: "started" });
    await waitUntil(() => hermes.stopCalls.includes("run_blocked_dispatch"));
    expect(hermes.stopCalls).toEqual(["run_blocked_dispatch"]);
    // The stop request also follows its durable state transition.
    expect(storedTask(config.tasks.stateFile, taskId)?.status).toBe("stopping");
  });

  it("never exposes a private task-store path when persistence rejects a provider task", async () => {
    const config = testConfig();
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const logger = fakeLogger();
    const server = await startTestServer({ config, hermes, provider, logger });
    const client = await readyClient(server.url);
    const stateDirectory = dirname(config.tasks.stateFile);

    try {
      rmSync(stateDirectory, { recursive: true, force: true });
      writeFileSync(stateDirectory, "not a task-store directory", { mode: 0o600 });
      provider.emit({
        type: "tool_call",
        call: backgroundTaskCall("private_store_failure", "Persist this task"),
      });

      const toolResponse = await provider.latest.toolResponses.wait(
        (entry) => entry.call.id === "private_store_failure",
      );
      const clientError = await client.messages.wait(
        "session.error",
        (message) => message.code === "tool_call_failed",
      );
      const publicFrames = JSON.stringify([toolResponse.response, clientError]);

      expect(toolResponse.response).toEqual({
        ok: false,
        error: "Background task could not be accepted safely.",
      });
      expect(clientError).toMatchObject({
        code: "tool_call_failed",
        message: "Background task could not be accepted safely.",
        recoverable: true,
      });
      expect(publicFrames).not.toContain(stateDirectory);
      expect(publicFrames).not.toContain("tasks-v1.json");
      expect(publicFrames).not.toContain("EACCES");
      expect(logger.warn).toHaveBeenCalledWith(
        "live session operation failed",
        expect.objectContaining({ code: "tool_call_failed" }),
      );
    } finally {
      rmSync(stateDirectory, { force: true });
      mkdirSync(stateDirectory, { mode: 0o700, recursive: true });
    }
  });

  it("never exposes a private task-store path when a client task control cannot persist", async () => {
    const config = testConfig();
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const logger = fakeLogger();
    const server = await startTestServer({ config, hermes, provider, logger });
    const client = await readyClient(server.url);

    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("client_store_failure_seed", "Keep this task running"),
    });
    const receipt = await provider.latest.toolResponses.wait(
      (entry) => entry.call.id === "client_store_failure_seed",
    );
    const taskId = String(receipt.response.task_id);
    await client.messages.wait("task.started", (message) => message.taskId === taskId);

    const stateDirectory = dirname(config.tasks.stateFile);
    try {
      rmSync(stateDirectory, { recursive: true, force: true });
      writeFileSync(stateDirectory, "not a task-store directory", { mode: 0o600 });
      send(client.socket, {
        type: "task.stop",
        id: "private_client_store_failure",
        taskId,
        reason: "exact test stop",
      });

      const clientError = await client.messages.wait(
        "session.error",
        (message) => message.requestId === "private_client_store_failure",
      );
      const publicFrame = JSON.stringify(clientError);

      expect(clientError).toMatchObject({
        code: "client_message_failed",
        message: "Unable to stop that background task safely.",
        requestId: "private_client_store_failure",
        recoverable: false,
      });
      expect(publicFrame).not.toContain(stateDirectory);
      expect(publicFrame).not.toContain("tasks-v1.json");
      expect(publicFrame).not.toContain("EEXIST");
      expect(logger.warn).toHaveBeenCalledWith(
        "live session operation failed",
        expect.objectContaining({ code: "client_message_failed" }),
      );
    } finally {
      rmSync(stateDirectory, { force: true });
      mkdirSync(stateDirectory, { mode: 0o700, recursive: true });
    }
  });

  it("detaches without stopping Hermes, reconnects from disk, and delivers one stable unread notification", async () => {
    const config = testConfig();
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const first = await readyClient(server.url);

    const secretTitle = "TOP SECRET deployment title";
    const secretOutput = "TOP SECRET retained result";
    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("persist_1", "Perform durable work", { title: secretTitle }),
    });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "persist_1");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    const runId = hermes.runIdForInput("Perform durable work");

    first.socket.terminate();
    await first.messages.waitForClose();
    expect(hermes.stopCalls).toEqual([]);

    hermes.complete(runId, secretOutput);
    await waitForStoredTask(config.tasks.stateFile, taskId, "completed");

    const second = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    const reconnectSnapshot = second.initialSnapshot;
    expect(reconnectSnapshot.tasks).toEqual([
      expect.objectContaining({ taskId, state: "completed", result: expect.objectContaining({ summary: secretOutput, truncated: true }) }),
    ]);
    const notification = await second.messages.wait(
      "task.notification",
      (message) => message.taskId === taskId && message.notification.acknowledged === false,
    );
    expect(notification.notification.notificationId).toMatch(
      new RegExp(`^notification_${taskId}_[0-9]+$`),
    );
    const spoken = await provider.latest.notifications.wait();
    expect(spoken.announcement).toBe("Your background task is finished. The result is ready in the task inbox.");
    expect(spoken.context).not.toContain(secretTitle);
    expect(spoken.context).not.toContain(secretOutput);
    expect(spoken.announcement).not.toContain(secretTitle);
    expect(spoken.announcement).not.toContain(secretOutput);
    await waitUntil(() => storedTask(config.tasks.stateFile, taskId)?.notification?.announcedAt !== undefined);
    const preAckNotifications = second.messages.observed.filter(
      (message) => message.type === "task.notification" && message.taskId === taskId,
    );
    expect(preAckNotifications.map((message) => ({
      sequence: message.sequence,
      requestId: message.requestId,
      acknowledged: message.notification.acknowledged,
    }))).toEqual([{ sequence: notification.sequence, requestId: undefined, acknowledged: false }]);

    send(second.socket, {
      type: "task.notification.ack",
      id: "ack_reconnect_1",
      taskId,
      notificationId: notification.notification.notificationId,
    });
    const acknowledged = await second.messages.wait(
      "task.notification",
      (message) => message.requestId === "ack_reconnect_1",
    );
    expect(acknowledged.notification).toMatchObject({
      notificationId: notification.notification.notificationId,
      acknowledged: true,
    });

    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("detach_2", "Keep running after session.close", { resource_keys: ["repo:two"] }),
    });
    await provider.latest.toolResponses.wait((entry) => entry.call.id === "detach_2");
    await waitUntil(() => hermes.startCalls.length === 2);
    send(second.socket, { type: "session.close", id: "detach_now", detach: true });
    await expect(second.messages.waitForClose()).resolves.toMatchObject({ code: 1000 });
    expect(hermes.stopCalls).toEqual([]);
  });

  it("reprojects an announced unread notification on every reconnect without repeating provider speech", async () => {
    const config = testConfig();
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const first = await readyClient(server.url);

    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("reconnect_notice_1", "Finish before reconnect"),
    });
    const receipt = await provider.latest.toolResponses.wait(
      (entry) => entry.call.id === "reconnect_notice_1",
    );
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Finish before reconnect"), "durable result");

    const firstNotification = await first.messages.wait(
      "task.notification",
      (message) => message.taskId === taskId && message.notification.acknowledged === false,
    );
    await provider.connection(0).notifications.wait();
    await waitUntil(() => storedTask(config.tasks.stateFile, taskId)?.notification?.announcedAt !== undefined);
    expect(provider.connection(0).notifications.items).toHaveLength(1);

    first.socket.terminate();
    await first.messages.waitForClose();

    const second = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    const secondNotification = await second.messages.wait(
      "task.notification",
      (message) => message.taskId === taskId && message.notification.acknowledged === false,
    );
    expect(secondNotification.notification.notificationId).toBe(
      firstNotification.notification.notificationId,
    );
    expect(second.messages.observed.filter(
      (message) => message.type === "task.notification" && message.taskId === taskId,
    )).toHaveLength(1);
    expect(provider.connection(1).notifications.items).toEqual([]);

    second.socket.terminate();
    await second.messages.waitForClose();

    const third = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    const thirdNotification = await third.messages.wait(
      "task.notification",
      (message) => message.taskId === taskId && message.notification.acknowledged === false,
    );
    expect(thirdNotification.notification.notificationId).toBe(
      firstNotification.notification.notificationId,
    );
    expect(third.messages.observed.filter(
      (message) => message.type === "task.notification" && message.taskId === taskId,
    )).toHaveLength(1);
    expect(provider.connection(2).notifications.items).toEqual([]);

    send(third.socket, {
      type: "task.notification.ack",
      id: "ack_after_reconnects",
      taskId,
      notificationId: thirdNotification.notification.notificationId,
    });
    await expect(third.messages.wait(
      "task.notification",
      (message) => message.requestId === "ack_after_reconnects",
    )).resolves.toMatchObject({ notification: { acknowledged: true } });
    await waitUntil(() => storedTask(config.tasks.stateFile, taskId)?.notification?.unread === false);

    third.socket.terminate();
    await third.messages.waitForClose();
    const fourth = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    await fourth.messages.expectNone("task.notification", 50);
    expect(provider.connections.flatMap((connection) => connection.notifications.items)).toHaveLength(1);
  });

  it("hydrates every retained active and unread task beyond the recent-history window", async () => {
    const config = testConfig({ tasks: { historyLimit: 200 } });
    const ownerIdentity = defaultSessionKey;
    const baseTime = Date.now() - 20_000;
    const active = seededRunningTask(ownerIdentity, "Old active task", baseTime, "run_seed_active");
    const unread = seededCompletedTask(ownerIdentity, "Old unread task", baseTime + 10, "run_seed_unread", false);
    const recent = Array.from({ length: 101 }, (_, index) => seededCompletedTask(
      ownerIdentity,
      `Recent terminal task ${index}`,
      baseTime + 1_000 + index * 10,
      `run_seed_recent_${index}`,
      true,
    ));
    await seedTaskState(config, [active, unread, ...recent]);

    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });

    await waitUntil(() => client.messages.observed.filter(
      (message) => message.type === "task.snapshot" && message.reason === "reconnect",
    ).length >= 2);
    const hydrationFrames = client.messages.observed.filter(
      (message) => message.type === "task.snapshot" && message.reason === "reconnect",
    );
    expect(hydrationFrames.every((message) => message.tasks.length <= 100)).toBe(true);
    const hydratedTaskIds = hydrationFrames.flatMap((message) => message.tasks.map((task: JsonMessage) => task.taskId));
    expect(hydratedTaskIds).toContain(active.taskId);
    expect(hydratedTaskIds).toContain(unread.taskId);

    provider.emit({ type: "tool_call", call: {
      id: "voice_active_history", name: "list_background_tasks", args: { include_completed: false },
    } });
    const activeList = await provider.latest.toolResponses.wait((entry) => entry.call.id === "voice_active_history");
    expect((activeList.response.tasks as JsonMessage[]).map((task) => task.taskId)).toContain(active.taskId);

    provider.emit({ type: "tool_call", call: {
      id: "voice_bounded_history", name: "list_background_tasks", args: { include_completed: true },
    } });
    const historyList = await provider.latest.toolResponses.wait((entry) => entry.call.id === "voice_bounded_history");
    expect(historyList.response.truncated).toBe(true);
    expect((historyList.response.tasks as JsonMessage[])[0]?.taskId).toBe(active.taskId);

    await expect(client.messages.wait(
      "task.notification",
      (message) => message.taskId === unread.taskId && message.notification.acknowledged === false,
    )).resolves.toMatchObject({ taskId: unread.taskId });

    send(client.socket, { type: "task.list", id: "bounded_history", limit: 100 });
    await expect(client.messages.wait(
      "task.snapshot",
      (message) => message.requestId === "bounded_history",
    )).resolves.toMatchObject({ reason: "list", tasks: expect.any(Array), truncated: true });
    const listResponse = client.messages.observed.find((message) => message.requestId === "bounded_history");
    expect(listResponse?.tasks).toHaveLength(100);
  });

  it("claims completion speech once across sessions and broadcasts acknowledgement to every client", async () => {
    const config = testConfig();
    const record = seededCompletedTask(
      defaultSessionKey,
      "One shared completion",
      Date.now() - 1_000,
      "run_seed_shared_notice",
      false,
    );
    await seedTaskState(config, [record]);
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });

    const [first, second] = await Promise.all([
      readyClient(server.url, { expectedSnapshotReason: "reconnect" }),
      readyClient(server.url, { expectedSnapshotReason: "reconnect" }),
    ]);
    const [firstNotice, secondNotice] = await Promise.all([
      first.messages.wait("task.notification", (message) => message.taskId === record.taskId),
      second.messages.wait("task.notification", (message) => message.taskId === record.taskId),
    ]);
    expect(secondNotice.notification.notificationId).toBe(firstNotice.notification.notificationId);

    await waitUntil(() => provider.connections.reduce(
      (count, connection) => count + connection.notifications.items.length,
      0,
    ) === 1);
    await delay(50);
    expect(provider.connections.reduce(
      (count, connection) => count + connection.notifications.items.length,
      0,
    )).toBe(1);

    send(first.socket, {
      type: "task.notification.ack",
      id: "shared_ack",
      taskId: record.taskId,
      notificationId: firstNotice.notification.notificationId,
    });
    await expect(first.messages.wait(
      "task.notification",
      (message) => message.requestId === "shared_ack",
    )).resolves.toMatchObject({ notification: { acknowledged: true } });
    await expect(second.messages.wait(
      "task.notification",
      (message) => message.taskId === record.taskId && message.notification.acknowledged === true,
    )).resolves.toMatchObject({ notification: { acknowledged: true } });
  });

  it("persists notification speech only after the provider accepts it and retries a failed handoff", async () => {
    const config = testConfig();
    const record = seededCompletedTask(
      defaultSessionKey,
      "Retry completion speech",
      Date.now() - 1_000,
      "run_seed_retry_notice",
      false,
    );
    await seedTaskState(config, [record]);
    const firstAttempt = deferred<void>();
    let attempts = 0;
    const provider = new RecordingLiveAdapter();
    provider.sessionFactory = (params) => {
      const session = new RecordingLiveSession(params);
      session.notificationBehavior = async () => {
        attempts += 1;
        if (attempts === 1) {
          await firstAttempt.promise;
          throw new Error("provider rejected notification");
        }
      };
      return session;
    };
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });

    await waitUntil(() => provider.latest.notificationCalls.length === 1);
    expect(storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt).toBeUndefined();
    firstAttempt.resolve();
    await provider.latest.notifications.wait();
    expect(provider.latest.notificationCalls).toHaveLength(2);
    await waitUntil(() => storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt !== undefined);
  });

  it("retries within the same session when provider speech succeeds but its durable marker fails", async () => {
    const config = testConfig();
    const record = seededCompletedTask(
      defaultSessionKey,
      "Retry completion persistence",
      Date.now() - 1_000,
      "run_seed_retry_persistence",
      false,
    );
    await seedTaskState(config, [record]);
    const hermes = new HermesHarness();
    const store = new FileTaskStore({
      directory: dirname(config.tasks.stateFile),
      filename: basename(config.tasks.stateFile),
      maxRecords: config.tasks.historyLimit + config.tasks.maxConcurrent + config.tasks.maxQueued,
      retentionMs: config.tasks.retentionMs,
    });
    const supervisor = new TaskSupervisor({
      store,
      hermes,
      maxConcurrent: config.tasks.maxConcurrent,
      maxQueued: config.tasks.maxQueued,
      pollIntervalMs: config.tasks.pollIntervalMs,
    });
    vi.spyOn(supervisor, "completeNotificationAnnouncement")
      .mockRejectedValueOnce(new Error("temporary task-state write failure"));
    const provider = new RecordingLiveAdapter();
    provider.sessionFactory = (params) => {
      const session = new RecordingLiveSession(params);
      session.notificationBehavior = async () => {
        params.callbacks.onEvent({ type: "response", status: "completed" });
      };
      return session;
    };
    const server = await startServer({
      config,
      hermes,
      liveModel: provider,
      taskSupervisor: supervisor,
      logger: fakeLogger(),
    });
    openServers.push(server);
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });

    await waitUntil(() => provider.latest.notificationCalls.length === 2);
    // Wait for the supervisor's completed commit. Repeatedly opening the
    // destination file can interfere with its atomic replacement on Windows.
    await waitUntil(async () =>
      (await supervisor.get(record.ownerId, record.taskId))?.notification.announcedAt !== undefined);
    expect(provider.latest.notifications.items).toHaveLength(2);
  });

  it("retries a transient notification claim failure instead of stranding the durable notice", async () => {
    const config = testConfig();
    const record = seededCompletedTask(
      defaultSessionKey,
      "Retry notification claim",
      Date.now() - 1_000,
      "run_seed_retry_claim",
      false,
    );
    await seedTaskState(config, [record]);
    const hermes = new HermesHarness();
    const store = new FileTaskStore({
      directory: dirname(config.tasks.stateFile),
      filename: basename(config.tasks.stateFile),
      maxRecords: config.tasks.historyLimit + config.tasks.maxConcurrent + config.tasks.maxQueued,
      retentionMs: config.tasks.retentionMs,
      terminalReserveSlots: config.tasks.maxConcurrent,
    });
    const supervisor = new TaskSupervisor({
      store,
      hermes,
      maxConcurrent: config.tasks.maxConcurrent,
      maxQueued: config.tasks.maxQueued,
      pollIntervalMs: config.tasks.pollIntervalMs,
    });
    const claim = vi.spyOn(supervisor, "claimNotificationAnnouncement");
    claim.mockRejectedValueOnce(new Error("temporary task-state read failure"));
    const provider = new RecordingLiveAdapter();
    provider.sessionFactory = (params) => {
      const session = new RecordingLiveSession(params);
      session.notificationBehavior = async () => {
        params.callbacks.onEvent({ type: "response", status: "completed" });
      };
      return session;
    };
    const server = await startServer({
      config,
      hermes,
      liveModel: provider,
      taskSupervisor: supervisor,
      logger: fakeLogger(),
    });
    openServers.push(server);
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });

    await waitUntil(() => claim.mock.calls.length === 2);
    await waitUntil(() => provider.latest.notificationCalls.length === 1);
    await waitUntil(() => storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt !== undefined);
  });

  it("re-arms a notification retry that expires while another claim is still in flight", async () => {
    const config = testConfig();
    const first = seededCompletedTask(
      defaultSessionKey,
      "Retry after a long claim batch",
      Date.now() - 2_000,
      "run_seed_long_claim_first",
      false,
    );
    const second = seededCompletedTask(
      defaultSessionKey,
      "Complete the long claim batch",
      Date.now() - 1_000,
      "run_seed_long_claim_second",
      false,
    );
    await seedTaskState(config, [first, second]);
    const hermes = new HermesHarness();
    const store = new FileTaskStore({
      directory: dirname(config.tasks.stateFile),
      filename: basename(config.tasks.stateFile),
      maxRecords: config.tasks.historyLimit + config.tasks.maxConcurrent + config.tasks.maxQueued,
      retentionMs: config.tasks.retentionMs,
      terminalReserveSlots: config.tasks.maxConcurrent,
    });
    const supervisor = new TaskSupervisor({
      store,
      hermes,
      maxConcurrent: config.tasks.maxConcurrent,
      maxQueued: config.tasks.maxQueued,
      pollIntervalMs: config.tasks.pollIntervalMs,
    });
    const originalClaim = supervisor.claimNotificationAnnouncement.bind(supervisor);
    const secondClaimEntered = deferred<void>();
    const releaseSecondClaim = deferred<void>();
    let claimCalls = 0;
    vi.spyOn(supervisor, "claimNotificationAnnouncement").mockImplementation(async (...args) => {
      claimCalls += 1;
      if (claimCalls === 1) throw new Error("temporary first-claim failure");
      if (claimCalls === 2) {
        secondClaimEntered.resolve();
        await releaseSecondClaim.promise;
      }
      return originalClaim(...args);
    });
    const provider = new RecordingLiveAdapter();
    provider.sessionFactory = (params) => {
      const session = new RecordingLiveSession(params);
      session.notificationBehavior = async () => {
        params.callbacks.onEvent({ type: "response", status: "completed" });
      };
      return session;
    };
    const server = await startServer({
      config,
      hermes,
      liveModel: provider,
      taskSupervisor: supervisor,
      logger: fakeLogger(),
    });
    openServers.push(server);
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    await secondClaimEntered.promise;

    // The first retry expires after 250 ms. Keep the second claim blocked past
    // that deadline so the timer has to re-arm instead of being consumed.
    await delay(350);
    releaseSecondClaim.resolve();

    await waitUntil(() => provider.latest.notificationCalls.length === 2);
    await waitUntil(() => [first, second].every((record) =>
      storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt !== undefined));
  });

  it("bounds repeated notification claim failures until a new session reconnects", async () => {
    const config = testConfig();
    const record = seededCompletedTask(
      defaultSessionKey,
      "Persistent notification claim failure",
      Date.now() - 1_000,
      "run_seed_failed_claim",
      false,
    );
    await seedTaskState(config, [record]);
    const hermes = new HermesHarness();
    const store = new FileTaskStore({
      directory: dirname(config.tasks.stateFile),
      filename: basename(config.tasks.stateFile),
      maxRecords: config.tasks.historyLimit + config.tasks.maxConcurrent + config.tasks.maxQueued,
      retentionMs: config.tasks.retentionMs,
      terminalReserveSlots: config.tasks.maxConcurrent,
    });
    const supervisor = new TaskSupervisor({
      store,
      hermes,
      maxConcurrent: config.tasks.maxConcurrent,
      maxQueued: config.tasks.maxQueued,
      pollIntervalMs: config.tasks.pollIntervalMs,
    });
    const claim = vi.spyOn(supervisor, "claimNotificationAnnouncement")
      .mockRejectedValue(new Error("task-state reads remain unavailable"));
    const provider = new RecordingLiveAdapter();
    const server = await startServer({
      config,
      hermes,
      liveModel: provider,
      taskSupervisor: supervisor,
      logger: fakeLogger(),
    });
    openServers.push(server);
    const firstClient = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });

    await waitUntil(() => claim.mock.calls.length === 3);
    provider.emit({ type: "response", status: "completed", responseId: "unrelated_idle_event" });
    await delay(800);
    expect(claim).toHaveBeenCalledTimes(3);
    expect(provider.latest.notificationCalls).toHaveLength(0);
    expect(storedTask(config.tasks.stateFile, record.taskId)?.notification).toMatchObject({ unread: true });
    expect(storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt).toBeUndefined();

    claim.mockRestore();
    firstClient.socket.terminate();
    await firstClient.messages.waitForClose();
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    await waitUntil(() => provider.latest.notificationCalls.length === 1);
    await waitUntil(() => storedTask(config.tasks.stateFile, record.taskId)?.notification?.announcedAt !== undefined);
  });

  it("bounds automatic notification speech retries and leaves the durable inbox unread", async () => {
    const config = testConfig();
    const record = seededCompletedTask(
      defaultSessionKey,
      "Provider remains unavailable",
      Date.now() - 1_000,
      "run_seed_failed_notice",
      false,
    );
    await seedTaskState(config, [record]);
    const provider = new RecordingLiveAdapter();
    provider.sessionFactory = (params) => {
      const session = new RecordingLiveSession(params);
      session.notificationBehavior = async () => {
        throw new Error("provider unavailable");
      };
      return session;
    };
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider });
    await readyClient(server.url, { expectedSnapshotReason: "reconnect" });

    await waitUntil(() => provider.latest.notificationCalls.length === 3);
    await delay(800);
    expect(provider.latest.notificationCalls).toHaveLength(3);
    expect(provider.latest.notifications.items).toEqual([]);
    const storedNotification = storedTask(config.tasks.stateFile, record.taskId)?.notification;
    expect(storedNotification).toMatchObject({ unread: true });
    expect(storedNotification?.announcedAt).toBeUndefined();
  });

  it("runs multiple disjoint read-only tasks concurrently and reports out-of-order completion by stable task id", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({
      config: testConfig({ tasks: { trustDeclaredReadOnly: true } }),
      hermes,
      provider,
    });
    const client = await readyClient(server.url);

    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("parallel_a", "Inspect repository A", {
        execution_mode: "parallel_read_only",
        resource_keys: ["repo:a"],
      }),
    });
    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("parallel_b", "Inspect repository B", {
        execution_mode: "parallel_read_only",
        resource_keys: ["repo:b"],
      }),
    });
    const firstReceipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "parallel_a");
    const secondReceipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "parallel_b");
    const firstTaskId = String(firstReceipt.response.task_id);
    const secondTaskId = String(secondReceipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 2);

    hermes.complete(hermes.runIdForInput("Inspect repository B"), "B finished first");
    const secondCompleted = await client.messages.wait("task.completed", (message) => message.taskId === secondTaskId);
    hermes.complete(hermes.runIdForInput("Inspect repository A"), "A finished second");
    const firstCompleted = await client.messages.wait("task.completed", (message) => message.taskId === firstTaskId);

    expect(secondCompleted.result.output).toBe("B finished first");
    expect(firstCompleted.result.output).toBe("A finished second");
    const completionOrder = client.messages.observed
      .filter((message) => message.type === "task.completed")
      .map((message) => message.taskId);
    expect(completionOrder).toEqual([secondTaskId, firstTaskId]);
  });

  it("correlates exact queued/running/terminal task.stop races without broad cancellation", async () => {
    const config = testConfig({ tasks: { maxConcurrent: 1 } });
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url);

    provider.emit({ type: "tool_call", call: backgroundTaskCall("stop_active", "Active mutation") });
    provider.emit({ type: "tool_call", call: backgroundTaskCall("stop_queued", "Queued mutation") });
    const activeReceipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "stop_active");
    const queuedReceipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "stop_queued");
    const activeTaskId = String(activeReceipt.response.task_id);
    const queuedTaskId = String(queuedReceipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    await waitForStoredTask(config.tasks.stateFile, queuedTaskId, "queued");

    send(client.socket, { type: "task.stop", id: "stop_queue_req", taskId: queuedTaskId, reason: "No longer needed" });
    await expect(client.messages.wait(
      "task.cancelled",
      (message) => message.taskId === queuedTaskId && message.requestId === "stop_queue_req",
    )).resolves.toMatchObject({ taskId: queuedTaskId, requestId: "stop_queue_req" });
    expect(hermes.stopCalls).toEqual([]);

    const activeRunId = hermes.runIdForInput("Active mutation");
    send(client.socket, { type: "task.stop", id: "stop_active_req", taskId: activeTaskId, reason: "Please stop" });
    await expect(client.messages.wait(
      "task.stopping",
      (message) => message.taskId === activeTaskId && message.requestId === "stop_active_req",
    )).resolves.toMatchObject({ taskId: activeTaskId, requestId: "stop_active_req" });
    expect(hermes.stopCalls).toEqual([activeRunId]);

    hermes.cancel(activeRunId);
    await client.messages.wait("task.cancelled", (message) => message.taskId === activeTaskId);
    send(client.socket, { type: "task.stop", id: "terminal_stop_req", taskId: activeTaskId });
    await expect(client.messages.wait(
      "task.cancelled",
      (message) => message.taskId === activeTaskId && message.requestId === "terminal_stop_req",
    )).resolves.toMatchObject({ requestId: "terminal_stop_req" });
    expect(hermes.stopCalls).toEqual([activeRunId]);
  }, 10_000);

  it("withdraws an unknown notice when an ambiguous exact stop resumes recovery", async () => {
    const config = testConfig({ tasks: { pollIntervalMs: 25 } });
    const hermes = new HermesHarness();
    let stopAttempts = 0;
    hermes.stopBehavior = async (runId) => {
      stopAttempts += 1;
      if (stopAttempts === 1) throw new Error("connection closed before exact stop acknowledgement");
      return { run_id: runId, status: "stopping" };
    };
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url);

    provider.emit({ type: "tool_call", call: backgroundTaskCall("ambiguous_stop", "Stop recovery task") });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "ambiguous_stop");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);

    send(client.socket, { type: "task.stop", id: "ambiguous_stop_req", taskId });
    await expect(client.messages.wait(
      "task.unknown",
      (message) => message.taskId === taskId && message.requestId === "ambiguous_stop_req",
    )).resolves.toMatchObject({ taskId, requestId: "ambiguous_stop_req" });
    const unknownNotice = await client.messages.wait(
      "task.notification",
      (message) => message.taskId === taskId
        && message.notification.kind === "unknown"
        && message.notification.acknowledged === false,
    );
    const stopping = await client.messages.wait(
      "task.stopping",
      (message) => message.taskId === taskId,
    );
    const withdrawal = await client.messages.wait(
      "task.notification",
      (message) => message.taskId === taskId
        && message.notification.notificationId === unknownNotice.notification.notificationId
        && message.notification.acknowledged === true,
    );

    expect(withdrawal.sequence).toBeGreaterThanOrEqual(stopping.sequence);
    expect(stopAttempts).toBe(2);
    expect(await storedTask(config.tasks.stateFile, taskId)).toMatchObject({
      status: "stopping",
      notification: { unread: false },
    });
  });

  it("correlates task.list/task.get and rejects dead approval controls during protocol validation", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);
    provider.emit({ type: "tool_call", call: backgroundTaskCall("lookup_task", "Lookup task") });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "lookup_task");
    const taskId = String(receipt.response.task_id);

    send(client.socket, { type: "task.list", id: "list_req", limit: 10 });
    await expect(client.messages.wait("task.snapshot", (message) => message.requestId === "list_req")).resolves
      .toMatchObject({ reason: "list", requestId: "list_req", tasks: [expect.objectContaining({ taskId })] });
    send(client.socket, { type: "task.get", id: "get_req", taskId });
    await expect(client.messages.wait("task.snapshot", (message) => message.requestId === "get_req")).resolves
      .toMatchObject({ reason: "get", requestId: "get_req", tasks: [expect.objectContaining({ taskId })] });

    send(client.socket, {
      type: "approval.respond",
      id: "approval_req",
      taskId,
      approvalId: "approval_opaque",
      choice: "once",
    });
    await expect(client.messages.wait("session.error", (message) => message.requestId === "approval_req")).resolves
      .toMatchObject({ code: "client_message_failed", requestId: "approval_req", recoverable: false });
    expect(hermes.approvalCalls).toEqual([]);
  });

  it("isolates trusted client identities and does not reveal or stop another owner's task", async () => {
    const config = testConfig({ server: { trustClientIdentity: true } });
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const alice = await readyClient(server.url, { profileId: "alice", userLabel: "Alice" });
    const bob = await readyClient(server.url, { profileId: "bob", userLabel: "Bob" });

    provider.emit({ type: "tool_call", call: backgroundTaskCall("alice_task", "Alice private work") }, 0);
    const receipt = await provider.connection(0).toolResponses.wait((entry) => entry.call.id === "alice_task");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    expect(hermes.startCalls[0]?.sessionKey).toBe(makeSessionKey(config.server.sessionPrefix, "alice", "Alice"));

    send(bob.socket, { type: "task.get", id: "bob_get", taskId });
    await expect(bob.messages.wait("task.snapshot", (message) => message.requestId === "bob_get")).resolves
      .toMatchObject({ tasks: [] });
    send(bob.socket, { type: "task.stop", id: "bob_stop", taskId });
    await expect(bob.messages.wait("session.error", (message) => message.requestId === "bob_stop")).resolves
      .toMatchObject({ code: "client_message_failed", requestId: "bob_stop" });
    expect(hermes.stopCalls).toEqual([]);

    send(alice.socket, { type: "task.get", id: "alice_get", taskId });
    await expect(alice.messages.wait("task.snapshot", (message) => message.requestId === "alice_get")).resolves
      .toMatchObject({ tasks: [expect.objectContaining({ taskId })] });
  });

  it("returns an actionable protocol error to legacy v2 clients before provider startup", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await connectClient(server.url);

    send(client.socket, { type: "session.start", id: "legacy_v2", protocolVersion: 2 });
    await expect(client.messages.wait("session.error")).resolves.toMatchObject({
      code: "unsupported_protocol_version",
      requestId: "legacy_v2",
      recoverable: false,
      message: expect.stringMatching(/protocol v2.*protocols v3, v4.*Upgrade/),
    });
    expect(hermes.assertRunsCalls).toBe(0);
    expect(provider.connections).toHaveLength(0);
  });
});

describe("realtime provider lifecycle boundaries", () => {
  it("reports an unreadable Sunny prompt without exposing the file path", async () => {
    const server = await startTestServer({
      config: testConfig(),
      hermes: new HermesHarness(),
      provider: new FailingConnectAdapter("Cannot read SUNNY_PROMPT_FILE."),
    });
    const client = await connectClient(server.url);
    send(client.socket, { type: "session.start", id: "sunny_prompt_error", protocolVersion: 3 });

    await expect(client.messages.wait("session.error")).resolves.toMatchObject({
      code: "session_start_failed",
      message: "Cannot read SUNNY_PROMPT_FILE.",
      requestId: "sunny_prompt_error",
    });
  });

  it("sanitizes Hermes and realtime startup failures with request correlation", async () => {
    const hermesFailure = new HermesHarness();
    hermesFailure.assertError = Object.assign(new Error("HERMES_STARTUP_SECRET"), {
      name: "HermesRequestError",
      status: 503,
      errorCode: "gateway_draining",
      responseBody: "HERMES_RESPONSE_SECRET",
    });
    const hermesLogger = fakeLogger();
    const firstServer = await startTestServer({
      config: testConfig(),
      hermes: hermesFailure,
      provider: new RecordingLiveAdapter(),
      logger: hermesLogger,
    });
    const first = await connectClient(firstServer.url);
    send(first.socket, { type: "session.start", id: "hermes_start_fail", protocolVersion: 3 });
    const hermesError = await first.messages.wait("session.error");
    expect(hermesError).toMatchObject({ code: "session_start_failed", requestId: "hermes_start_fail", recoverable: true });
    expect(hermesError.message).toContain("Hermes Agent is not ready");
    expect(JSON.stringify(hermesError)).not.toContain("HERMES_STARTUP_SECRET");
    expect(hermesLogger.warn).toHaveBeenCalledWith("live session startup failed", expect.objectContaining({
      phase: "hermes",
      error: "startup_failed",
      hermesStatus: 503,
      hermesErrorCode: "gateway_draining",
    }));
    expect(JSON.stringify(vi.mocked(hermesLogger.warn).mock.calls)).not.toContain("HERMES_RESPONSE_SECRET");

    const secondServer = await startTestServer({
      config: testConfig(),
      hermes: new HermesHarness(),
      provider: new FailingConnectAdapter("REALTIME_STARTUP_SECRET"),
    });
    const second = await connectClient(secondServer.url);
    send(second.socket, { type: "session.start", id: "provider_start_fail", protocolVersion: 3 });
    const providerError = await second.messages.wait("session.error");
    expect(providerError).toMatchObject({ code: "session_start_failed", requestId: "provider_start_fail", recoverable: true });
    expect(providerError.message).toContain("failed to start");
    expect(JSON.stringify(providerError)).not.toContain("REALTIME_STARTUP_SECRET");
  });

  it("handles adapters that both reject connect and report the same pre-ready error", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const logger = fakeLogger();
      const server = await startTestServer({
        config: testConfig(),
        hermes: new HermesHarness(),
        provider: new DualFailConnectAdapter("DUAL_CHANNEL_STARTUP_SECRET"),
        logger,
      });
      const client = await connectClient(server.url);
      send(client.socket, { type: "session.start", id: "dual_start_fail", protocolVersion: 3 });

      const failed = await client.messages.wait("session.error");
      expect(failed).toMatchObject({
        code: "session_start_failed",
        requestId: "dual_start_fail",
        recoverable: true,
      });
      expect(JSON.stringify(failed)).not.toContain("DUAL_CHANNEL_STARTUP_SECRET");
      await delay(20);
      expect(unhandled).toEqual([]);
      expect(vi.mocked(logger.warn).mock.calls.filter(([message]) =>
        message === "live session startup failed")).toHaveLength(1);
      await client.messages.expectNone("session.ready", 30);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("waits for provider open, buffers safe pre-ready events, and times out a provider that never opens", async () => {
    const delayed = new RecordingLiveAdapter({ autoOpen: false });
    const delayedServer = await startTestServer({ config: testConfig(), hermes: new HermesHarness(), provider: delayed });
    const delayedClient = await connectClient(delayedServer.url);
    send(delayedClient.socket, { type: "session.start", id: "delayed_open", protocolVersion: 3 });
    await waitUntil(() => delayed.connections.length === 1);
    delayed.emit({ type: "text", text: "Buffered before ready.", speaker: "system", final: true });
    await delayedClient.messages.expectNone("session.ready", 30);
    delayed.open();
    await expect(delayedClient.messages.wait("session.ready")).resolves.toMatchObject({ requestId: "delayed_open" });
    await expect(delayedClient.messages.wait("transcript.delta")).resolves.toMatchObject({
      speaker: "system",
      text: "Buffered before ready.",
      final: true,
    });

    const neverOpen = new RecordingLiveAdapter({ autoOpen: false });
    const timeoutServer = await startTestServer({
      config: testConfig({ server: { providerReadyTimeoutMs: 20 } }),
      hermes: new HermesHarness(),
      provider: neverOpen,
    });
    const timeoutClient = await connectClient(timeoutServer.url);
    send(timeoutClient.socket, { type: "session.start", id: "never_open", protocolVersion: 3 });
    await expect(timeoutClient.messages.wait("session.error")).resolves.toMatchObject({
      code: "session_start_failed",
      requestId: "never_open",
      message: "Realtime provider did not become ready within 20ms.",
    });
    expect(neverOpen.latest.closeCalls).toBe(1);
  });

  it("bounds a provider connection that never resolves", async () => {
    const server = await startTestServer({
      config: testConfig({ server: { providerReadyTimeoutMs: 20 } }),
      hermes: new HermesHarness(),
      provider: new NeverConnectAdapter(),
    });
    const client = await connectClient(server.url);
    send(client.socket, { type: "session.start", id: "never_connect", protocolVersion: 3 });
    await expect(client.messages.wait("session.error")).resolves.toMatchObject({
      code: "session_start_failed",
      requestId: "never_connect",
      message: "Realtime provider did not connect within 20ms.",
    });
  });

  it.each(["error", "close"] as const)("latches a provider %s before ready and never emits session.ready", async (kind) => {
    const provider = new RecordingLiveAdapter({ autoOpen: false });
    const server = await startTestServer({ config: testConfig(), hermes: new HermesHarness(), provider });
    const client = await connectClient(server.url);
    send(client.socket, { type: "session.start", id: `pre_ready_${kind}`, protocolVersion: 3 });
    await waitUntil(() => provider.connections.length === 1);
    if (kind === "error") provider.error(new Error("PRE_READY_SECRET"));
    else provider.closeFromProvider({ code: 1006, reason: "PRE_READY_SECRET" });

    const failed = await client.messages.wait("session.error");
    expect(failed).toMatchObject({ code: "session_start_failed", requestId: `pre_ready_${kind}` });
    expect(JSON.stringify(failed)).not.toContain("PRE_READY_SECRET");
    provider.open();
    await client.messages.expectNone("session.ready", 50);
  });

  it("sanitizes post-ready provider errors and closes on an unexpected provider close", async () => {
    const logger = fakeLogger();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes: new HermesHarness(), provider, logger });
    const client = await readyClient(server.url);

    provider.error(new Error("POST_READY_PROVIDER_SECRET"));
    const error = await client.messages.wait("session.error");
    expect(error).toMatchObject({ code: "realtime_provider_error", recoverable: true });
    expect(JSON.stringify(error)).not.toContain("POST_READY_PROVIDER_SECRET");
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("POST_READY_PROVIDER_SECRET");

    provider.closeFromProvider({ code: 1006, reason: "PROVIDER_CLOSE_SECRET" });
    await expect(client.messages.wait("session.error", (message) => message.code === "realtime_provider_closed")).resolves
      .toMatchObject({ recoverable: true });
    await expect(client.messages.waitForClose()).resolves.toMatchObject({ code: 1011 });
  });

  it("keeps the client, task subscription and history through Gemini resumption without queuing microphone frames or replaying a tool", async () => {
    const config = testConfig({ server: { providerReadyTimeoutMs: 2_000 } });
    config.realtime.provider = "gemini";
    config.gemini.apiKey = "fixture";
    config.gemini.sessionResumption = true;
    config.speakerId = loadConfig({ SPEAKER_ID_ENABLED: "true" }).speakerId;
    config.voiceHistory = { hermesHome: dirname(config.tasks.stateFile) };
    const history = { accept: vi.fn(), interrupt: vi.fn(), suppressNotification: vi.fn(), finish: vi.fn(async () => {}) };
    const capture = vi.spyOn(LocalVoiceHistory.prototype, "capture").mockReturnValue(history);
    const hermes = new HermesHarness();
    let emitSpeaker!: (event: SpeakerEvent) => void;
    const speakerAudio: SpeakerAudio = { open(_id, emit) {
      emitSpeaker = emit;
      return { push: () => true, reset: () => {}, close: () => {} };
    } };
    const provider = new GeminiLiveAdapter(config.gemini);
    const sockets: Array<ReturnType<typeof createSocket>> = [];
    function createSocket(params: LiveConnectParameters) {
      let setupComplete!: (session: object) => void;
      const ready = new Promise<object>((resolve) => { setupComplete = resolve; });
      const message = (event: unknown) => params.callbacks.onmessage(event as LiveServerMessage);
      const close = (code: number) => params.callbacks.onclose?.({ code, reason: "" } as CloseEvent);
      const session = { sendRealtimeInput: vi.fn(), sendToolResponse: vi.fn(), close: () => close(1000) };
      return { params, ready, message, close, session, setup: () => setupComplete(session) };
    }
    vi.spyOn(provider as any, "createClient").mockReturnValue({ live: { connect: (params: LiveConnectParameters) => {
      const socket = createSocket(params);
      sockets.push(socket);
      if (sockets.length === 1) socket.setup();
      return socket.ready;
    } } });
    const server = await startTestServer({ config, hermes, provider, speakerAudio });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    const original = sockets[0]!;
    const call = backgroundTaskCall("resumption_tool", "Isolated background assignment");
    original.message({ toolCall: { functionCalls: [call] } });
    await waitUntil(() => original.session.sendToolResponse.mock.calls.length === 1 && hermes.startCalls.length === 1);
    const response = original.session.sendToolResponse.mock.calls[0]![0].functionResponses[0];
    const taskId = response.response.task_id;
    original.message({ serverContent: { turnComplete: true } });
    original.message({ sessionResumptionUpdate: { resumable: true, newHandle: "fixture-private-handle" } });
    await client.messages.wait("response.completed");
    original.close(1006);
    await waitUntil(() => sockets.length === 2);
    const resumed = sockets[1]!;
    expect(resumed.params.config?.sessionResumption).toEqual({ handle: "fixture-private-handle" });
    for (let index = 0; index < 300; index += 1) {
      send(client.socket, { type: "audio.input", data: "AAE=", mimeType: "audio/pcm;rate=16000" });
    }
    send(client.socket, { type: "task.get", id: "during_setup", taskId });
    await expect(client.messages.wait("session.error")).resolves.toMatchObject({
      code: "realtime_provider_input_dropped", recoverable: true,
    });
    await expect(client.messages.wait("task.snapshot", (event) => event.requestId === "during_setup"))
      .resolves.toMatchObject({ tasks: [{ taskId }] });
    expect(resumed.session.sendRealtimeInput).not.toHaveBeenCalled();
    resumed.setup();
    await new Promise<void>((resolve) => setTimeout(resolve, 400));
    send(client.socket, { type: "audio.input", data: "AAI=", mimeType: "audio/pcm;rate=16000" });
    send(client.socket, { type: "text.input", text: "New request after recovery" });
    await waitUntil(() => resumed.session.sendRealtimeInput.mock.calls.length === 1);
    expect(resumed.session.sendRealtimeInput.mock.calls[0]).toEqual([{ text: "New request after recovery" }]);
    send(client.socket, { type: "audio.end" });
    send(client.socket, { type: "audio.input", data: "AAM=", mimeType: "audio/pcm;rate=16000" });
    await waitUntil(() => resumed.session.sendRealtimeInput.mock.calls.length === 3);
    expect(resumed.session.sendRealtimeInput.mock.calls.slice(1)).toEqual([
      [{ audioStreamEnd: true }], [{ audio: { data: "AAM=", mimeType: "audio/pcm;rate=16000" } }],
    ]);
    resumed.message({ toolCall: { functionCalls: [call] } });
    resumed.message({ serverContent: { inputTranscription: { text: "Transcribed after recovery", finished: true } } });
    await client.messages.wait("transcript.delta");
    expect(history.accept).toHaveBeenCalledWith(expect.objectContaining({ text: "Transcribed after recovery", audioTranscript: true }));
    expect(resumed.session.sendToolResponse).not.toHaveBeenCalled();
    expect(hermes.startCalls).toHaveLength(1);
    expect(hermes.stopCalls).toHaveLength(0);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(history.finish).not.toHaveBeenCalled();
    expect(client.socket.readyState).toBe(WebSocket.OPEN);

    // Identical content is allowed when the user explicitly asks again.
    resumed.message({ serverContent: { turnComplete: true } });
    await client.messages.wait("response.completed");
    send(client.socket, { type: "text.input", text: "Please run the same assignment again" });
    await waitUntil(() => resumed.session.sendRealtimeInput.mock.calls.length === 4);
    resumed.message({ serverContent: { turnComplete: true } });
    // Resumption invalidated the old clock; a new stream can establish one.
    send(client.socket, { type: "audio.end" });
    for (let frame = 0; frame < 25; frame++) {
      send(client.socket, { type: "audio.input", data: Buffer.alloc(1920).toString("base64"), mimeType: "audio/pcm;rate=16000" });
    }
    await waitUntil(() => resumed.session.sendRealtimeInput.mock.calls.length === 30);
    resumed.message({ voiceActivity: { type: "ACTIVITY_START", audioOffset: "0s" } });
    emitSpeaker({ type: "start", utterance: 1, startSample: 0 });
    const speakerId = "ab200937-48df-4955-84af-c2f737812d80";
    emitSpeaker({ type: "checkpoint", utterance: 1, endSample: 24000, speechSeconds: 1.5, embeddingMs: 20,
      context: { status: "identified", id: speakerId, name: "Voice fixture" }, reason: "accepted" });
    resumed.message({ voiceActivity: { type: "ACTIVITY_END", audioOffset: "1.5s" } });
    resumed.message({ toolCall: { functionCalls: [{ id: "fresh-speaker", name: "get_current_speaker", args: {} }] } });
    await waitUntil(() => resumed.session.sendToolResponse.mock.calls.length === 1);
    expect(resumed.session.sendToolResponse.mock.calls[0]![0].functionResponses[0].response)
      .toMatchObject({ speaker_status: "identified", speaker_id: speakerId });

    const freshCall = backgroundTaskCall("intentional_repeat", "Isolated background assignment");
    resumed.message({ toolCall: { functionCalls: [freshCall] } });
    await waitUntil(() => resumed.session.sendToolResponse.mock.calls.length === 2);
    expect(resumed.session.sendToolResponse.mock.calls[1]![0].functionResponses[0].response)
      .toMatchObject({ ok: true, task_id: expect.not.stringMatching(`^${taskId}$`) });
    resumed.message({ toolCall: { functionCalls: [freshCall] } });
    await waitUntil(() => resumed.session.sendToolResponse.mock.calls.length === 3);
    expect(resumed.session.sendToolResponse.mock.calls[2]).toEqual(resumed.session.sendToolResponse.mock.calls[1]);
    hermes.complete(hermes.runIdForInput("Isolated background assignment"), "Earlier work finished");
    await waitUntil(() => hermes.startCalls.length === 2);
    expect(hermes.startCalls).toHaveLength(2);
    expect(hermes.startCalls[1]?.instructions).toContain(speakerId);
  });

  it("keeps accepted Hermes work durable when the realtime provider dies", async () => {
    const config = testConfig();
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const first = await readyClient(server.url);

    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("provider_crash_task", "Finish after the voice provider dies"),
    });
    const receipt = await provider.latest.toolResponses.wait(
      (entry) => entry.call.id === "provider_crash_task",
    );
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    const runId = hermes.runIdForInput("Finish after the voice provider dies");

    provider.closeFromProvider({ code: 1006, reason: "simulated provider crash" });
    await expect(first.messages.waitForClose()).resolves.toMatchObject({ code: 1011 });
    expect(hermes.stopCalls).toEqual([]);

    hermes.complete(runId, "Completed while voice was offline");
    await waitForStoredTask(config.tasks.stateFile, taskId, "completed");

    const second = await readyClient(server.url, { expectedSnapshotReason: "reconnect" });
    expect(second.initialSnapshot.tasks).toEqual([
      expect.objectContaining({
        taskId,
        state: "completed",
        result: expect.objectContaining({ summary: "Completed while voice was offline" }),
      }),
    ]);
    await expect(second.messages.wait(
      "task.notification",
      (message) => message.taskId === taskId && message.notification.acknowledged === false,
    )).resolves.toMatchObject({ taskId });
    await expect(provider.latest.notifications.wait()).resolves.toMatchObject({
      announcement: "Your background task is finished. The result is ready in the task inbox.",
    });
    expect(hermes.stopCalls).toEqual([]);
  });

  it("bounds a provider that never confirms close", async () => {
    const logger = fakeLogger();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes: new HermesHarness(), provider, logger });
    const client = await readyClient(server.url);
    provider.latest.closeBehavior = async () => new Promise<never>(() => undefined);

    send(client.socket, { type: "session.close", id: "hung_provider_close", detach: true });
    await expect(client.messages.waitForClose(7_000)).resolves.toMatchObject({ code: 1000 });
    expect(provider.latest.closeCalls).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      "failed to confirm realtime provider closure",
      expect.objectContaining({ error: expect.stringContaining("deadline") }),
    );
  }, 8_000);
});

describe("transport, tool-call, and notification safety", () => {
  it("forwards bounded transcript/audio metadata and fails closed on oversized provider output", async () => {
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({
      config: testConfig({ server: { maxAudioBytes: 4 } }),
      hermes: new HermesHarness(),
      provider,
    });
    const client = await readyClient(server.url);

    provider.emit({ type: "text", text: "Spoken input", speaker: "user", final: true });
    provider.emit({
      type: "audio",
      audio: {
        data: Buffer.from([1, 2, 3, 4]).toString("base64"),
        mimeType: "audio/pcm;rate=24000",
        itemId: "audio_item_1",
        contentIndex: 0,
      },
    });
    await expect(client.messages.wait("transcript.delta")).resolves.toMatchObject({
      speaker: "user",
      text: "Spoken input",
      final: true,
    });
    await expect(client.messages.wait("audio.output")).resolves.toMatchObject({
      itemId: "audio_item_1",
      contentIndex: 0,
    });

    provider.emit({ type: "text", text: "x".repeat(20_001) });
    await expect(client.messages.wait("session.error")).resolves.toMatchObject({
      code: "realtime_provider_event_invalid",
      message: "Realtime provider emitted an invalid event.",
    });
    await expect(client.messages.waitForClose()).resolves.toMatchObject({ code: 1011 });
  });

  it("fails closed when a provider emits an oversized audio frame", async () => {
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({
      config: testConfig({ server: { maxAudioBytes: 2 } }),
      hermes: new HermesHarness(),
      provider,
    });
    const client = await readyClient(server.url);
    provider.emit({
      type: "audio",
      audio: { data: Buffer.from([1, 2, 3, 4]).toString("base64"), mimeType: "audio/pcm;rate=24000" },
    });
    await expect(client.messages.wait("session.error")).resolves.toMatchObject({
      code: "realtime_provider_event_invalid",
      message: "Realtime provider emitted an invalid event.",
    });
    await expect(client.messages.waitForClose()).resolves.toMatchObject({ code: 1011 });
  });

  it("rejects oversized text and malformed PCM before forwarding them to the provider", async () => {
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({
      config: testConfig({ server: { maxTextChars: 4, maxAudioBytes: 4 } }),
      hermes: new HermesHarness(),
      provider,
    });
    const client = await readyClient(server.url);
    send(client.socket, { type: "text.input", id: "too_long", text: "12345" });
    await expect(client.messages.wait("session.error", (message) => message.requestId === "too_long")).resolves
      .toMatchObject({ code: "client_message_failed", requestId: "too_long" });
    expect(provider.latest.textInputs).toEqual([]);

    send(client.socket, {
      type: "audio.input",
      id: "odd_pcm",
      data: Buffer.from([1]).toString("base64"),
      mimeType: "audio/pcm;rate=24000",
    });
    await expect(client.messages.wait("session.error", (message) => message.requestId === "odd_pcm")).resolves
      .toMatchObject({ code: "client_message_failed", requestId: "odd_pcm", message: expect.stringContaining("even") });
    expect(provider.latest.audioInputs).toEqual([]);
  });

  it("closes a client that outruns the bounded inbound queue", async () => {
    const provider = new RecordingLiveAdapter();
    const logger = { ...fakeLogger(), info: vi.fn() };
    const blocked = deferred<void>();
    provider.sessionFactory = (params) => {
      const session = new RecordingLiveSession(params);
      session.textBehavior = async () => blocked.promise;
      session.closeBehavior = async () => blocked.resolve();
      return session;
    };
    const server = await startTestServer({
      config: testConfig({ tasks: { traceLifecycle: true } }), hermes: new HermesHarness(), provider, logger,
    });
    const client = await readyClient(server.url);
    send(client.socket, { type: "text.input", text: "Blocked input that must not be logged" });
    await waitUntil(() => provider.latest.textInputs.length === 1);
    for (let index = 0; index < 270; index += 1) {
      send(client.socket, { type: "text.input", id: `flood_${index}`, text: "queued" });
    }
    await expect(client.messages.wait("session.error", (message) => message.code === "client_input_backpressure")).resolves
      .toMatchObject({ recoverable: false });
    await expect(client.messages.waitForClose()).resolves.toMatchObject({ code: 1009 });
    expect(logger.info).toHaveBeenCalledWith("Sunny task lifecycle", expect.objectContaining({
      event: "client.input_backpressure", exceededMessageLimit: true, exceededByteLimit: false,
      inFlightType: "text.input", inFlightMs: expect.any(Number), isStreamingSessionRestarting: false,
    }));
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain("Blocked input that must not be logged");
  });

  it("keeps response.cancel separate from durable task cancellation", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);
    provider.emit({ type: "tool_call", call: backgroundTaskCall("cancel_voice_task", "Keep task alive") });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "cancel_voice_task");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    await client.messages.wait("task.started", (message) => message.taskId === taskId);

    send(client.socket, {
      type: "response.cancel",
      id: "cancel_voice",
      reason: "interrupted",
      truncate: { itemId: "item_1", contentIndex: 0, audioEndMs: 320 },
    });
    await expect(client.messages.wait("log", (message) => message.message.includes("cancellation requested"))).resolves
      .toMatchObject({ level: "info" });
    expect(provider.latest.cancelCalls).toEqual([
      { reason: "interrupted", truncate: { itemId: "item_1", contentIndex: 0, audioEndMs: 320 } },
    ]);
    expect(hermes.stopCalls).toEqual([]);
    send(client.socket, { type: "task.get", id: "still_running", taskId });
    await expect(client.messages.wait("task.snapshot", (message) => message.requestId === "still_running")).resolves
      .toMatchObject({ tasks: [expect.objectContaining({ taskId, state: "running" })] });
  });

  it("deduplicates exact provider tool-call replay and closes on conflicting id reuse", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);
    const call = backgroundTaskCall("dedupe_call", "Perform exactly once");
    provider.emit({ type: "tool_call", call });
    const first = await provider.latest.toolResponses.wait((entry) => entry.call.id === call.id);
    provider.emit({ type: "tool_call", call: structuredClone(call) });
    const replay = await provider.latest.toolResponses.wait((entry) => entry.call.id === call.id);
    expect(replay.response).toEqual(first.response);
    await waitUntil(() => hermes.startCalls.length === 1);

    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("dedupe_call", "Different mutation under reused id"),
    });
    await expect(client.messages.wait("session.error")).resolves.toMatchObject({
      code: "realtime_tool_call_conflict",
      recoverable: false,
    });
    await expect(client.messages.waitForClose()).resolves.toMatchObject({ code: 1011 });
    expect(hermes.startCalls).toHaveLength(1);
    expect(hermes.stopCalls).toEqual([]);
  });

  it("defaults to a spoken overview and leaves detailed history available", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);

    provider.emit({
      type: "tool_call",
      call: {
        id: "summary_only_status",
        name: "list_background_tasks",
        args: {},
      },
    });
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "summary_only_status")).resolves
      .toMatchObject({ response: { ok: true, tasks: [], spoken_response: "Your background task inbox is empty." } });

    const taskIds: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const assignment = `Historical task ${index}`;
      const taskId = await submitVoiceTask(provider, assignment);
      taskIds.push(taskId);
      await waitUntil(() => hermes.startCalls.length === index + 1);
      hermes.complete(hermes.runIdForInput(assignment), `Retained body ${index}`);
      await client.messages.wait("task.completed", (message) => message.taskId === taskId);
    }
    const overview = await callVoiceTool(provider, "default-overview", "list_background_tasks");
    expect(overview).toMatchObject({ spoken_response: expect.stringMatching(/no background tasks are active.*5 tasks are finished/i),
      has_older_tasks: true, truncated: false });
    expect(overview.tasks).toHaveLength(5);
    expect(overview.tasks).not.toContainEqual(expect.objectContaining({ taskId: taskIds[0] }));
    expect(JSON.stringify(overview)).not.toContain("Retained body");
    const detailed = await callVoiceTool(provider, "detailed-status", "list_background_tasks", { summary_only: false });
    expect(detailed).not.toHaveProperty("spoken_response");
    expect(detailed.tasks).toHaveLength(6);
    expect(detailed.tasks).toContainEqual(expect.objectContaining({
      taskId: taskIds[0], result: expect.objectContaining({ summary: "Retained body 0" }),
    }));
  });

  it("keeps the running task visible by voice behind a full newer queue", async () => {
    const config = testConfig({ tasks: { pollIntervalMs: 10_000 } });
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url);
    provider.emit({ type: "tool_call", call: backgroundTaskCall("running_before_queue", "Long-running work") });
    const running = await provider.latest.toolResponses.wait((entry) => entry.call.id === "running_before_queue");
    await client.messages.wait("task.started", (message) => message.taskId === running.response.task_id);
    for (let index = 0; index < 32; index += 1) {
      const id = `queued_after_running_${index}`;
      provider.emit({ type: "tool_call", call: backgroundTaskCall(id, `Queued work ${index}`) });
      await provider.latest.toolResponses.wait((entry) => entry.call.id === id);
    }
    provider.emit({ type: "tool_call", call: {
      id: "voice_full_queue", name: "list_background_tasks", args: { include_completed: false, summary_only: true },
    } });
    const response = (await provider.latest.toolResponses.wait((entry) => entry.call.id === "voice_full_queue")).response;
    expect(response).toMatchObject({ truncated: false, spoken_response: "33 background tasks are active." });
    expect(response.tasks).toHaveLength(33);
    expect((response.tasks as JsonMessage[])[0]).toMatchObject({ taskId: running.response.task_id, state: "running" });
  });

  it("does not present an unknown outcome as an active task", async () => {
    const config = testConfig({ tasks: { pollIntervalMs: 10_000 } });
    const hermes = new HermesHarness();
    hermes.stopBehavior = async () => {
      throw new Error("stop acknowledgement was lost");
    };
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider });
    await readyClient(server.url);

    provider.emit({ type: "tool_call", call: backgroundTaskCall("unknown_task", "Uncertain work") });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "unknown_task");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);

    provider.emit({
      type: "tool_call",
      call: {
        id: "unknown_stop",
        name: "stop_background_task",
        args: { task_id: taskId },
      },
    });
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "unknown_stop")).resolves
      .toMatchObject({ response: { ok: true, task_id: taskId, status: "unknown" } });

    provider.emit({
      type: "tool_call",
      call: {
        id: "unknown_active_list",
        name: "list_background_tasks",
        args: { include_completed: false },
      },
    });
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "unknown_active_list")).resolves
      .toMatchObject({ response: { ok: true, tasks: [], uncertain_task_ids: [taskId] } });

    provider.emit({
      type: "tool_call",
      call: {
        id: "unknown_history_list",
        name: "list_background_tasks",
        args: { include_completed: true },
      },
    });
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "unknown_history_list")).resolves
      .toMatchObject({ response: { ok: true, tasks: [expect.objectContaining({ taskId, state: "unknown" })] } });
  });

  it("tombstones evicted tool-call ids and fails closed instead of repeating a mutation", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);
    const mutatingCall = backgroundTaskCall("old_mutation", "Execute this mutation exactly once");

    provider.emit({ type: "tool_call", call: mutatingCall });
    await provider.latest.toolResponses.wait((entry) => entry.call.id === mutatingCall.id);
    await waitUntil(() => hermes.startCalls.length === 1);

    // The detailed response cache retains 256 calls. The next completed call
    // compacts the oldest id and fingerprint into the lifetime replay ledger.
    for (let index = 1; index <= 256; index += 1) {
      const call: LiveToolCall = {
        id: `ledger_fill_${index}`,
        name: "list_background_tasks",
        args: { include_completed: false },
      };
      provider.emit({ type: "tool_call", call });
      await provider.latest.toolResponses.wait((entry) => entry.call.id === call.id);
    }

    provider.emit({ type: "tool_call", call: structuredClone(mutatingCall) });
    await expect(client.messages.wait("session.error")).resolves.toMatchObject({
      code: "realtime_tool_call_replay_expired",
      recoverable: false,
    });
    await expect(client.messages.waitForClose()).resolves.toMatchObject({ code: 1011 });
    expect(hermes.startCalls).toHaveLength(1);
  }, 15_000);

  it("lets an accepted background task survive provider tool-call cancellation", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);
    provider.emit({ type: "tool_call", call: backgroundTaskCall("cancel_receipt", "Durable after cancellation") });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "cancel_receipt");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    const runId = hermes.runIdForInput("Durable after cancellation");

    provider.emit({ type: "tool_call_cancelled", callIds: ["cancel_receipt"] });
    await expect(client.messages.wait("log", (message) => message.message.includes("cancelled a tool call"))).resolves
      .toMatchObject({ level: "info" });
    expect(hermes.stopCalls).toEqual([]);
    hermes.complete(runId, "Still completed");
    await expect(client.messages.wait("task.completed", (message) => message.taskId === taskId)).resolves
      .toMatchObject({ result: { output: "Still completed" } });
  });

  it("keeps identical assignments from different voice connections independent", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const firstClient = await readyClient(server.url, { protocolVersion: 6 });
    const assignment = "Compare two versions of an educational atlas";
    const firstTaskId = await submitVoiceTask(provider, assignment);
    await waitUntil(() => hermes.startCalls.length === 1);
    send(firstClient.socket, { type: "session.close" });
    await firstClient.messages.waitForClose();

    const secondClient = await readyClient(server.url, { protocolVersion: 6, expectedSnapshotReason: "reconnect" });
    const secondTaskId = await submitVoiceTask(provider, assignment);
    expect(secondTaskId).not.toBe(firstTaskId);
    hermes.complete(hermes.runIdForInput(assignment), "First comparison");
    await secondClient.messages.wait("task.completed", (message) => message.taskId === firstTaskId);
    await secondClient.messages.wait("task.started", (message) => message.taskId === secondTaskId);
    expect(hermes.startCalls.map((call) => call.input)).toEqual([assignment, assignment]);
  });

  it("waits for provider idle before injecting a generic notification with no raw task data", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);
    provider.emit({ type: "response", status: "started", responseId: "busy_response" });
    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("idle_notice", "Secret task input", { title: "Secret task title" }),
    });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "idle_notice");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Secret task input"), "Secret task output");
    await client.messages.wait("task.completed", (message) => message.taskId === taskId);
    await delay(40);
    expect(provider.latest.notifications.items).toEqual([]);

    provider.emit({ type: "response", status: "completed", responseId: "busy_response" });
    const notification = await provider.latest.notifications.wait();
    expect(notification.announcement).toBe("Your background task is finished. The result is ready in the task inbox.");
    expect(notification.context).toMatch(/^\[HERMES_LIVE_TASK_EVENT_V1:[a-f0-9]{32}\]/);
    expect(JSON.stringify(notification)).not.toContain("Secret task input");
    expect(JSON.stringify(notification)).not.toContain("Secret task title");
    expect(JSON.stringify(notification)).not.toContain("Secret task output");
  });

  it.each(["user speech", "provider response"] as const)(
    "rechecks conversation state after an asynchronous notification claim when %s begins",
    async (busyKind) => {
      const config = testConfig();
      const hermes = new HermesHarness();
      const store = new FileTaskStore({
        directory: dirname(config.tasks.stateFile),
        filename: basename(config.tasks.stateFile),
        maxRecords: config.tasks.historyLimit + config.tasks.maxConcurrent + config.tasks.maxQueued,
        retentionMs: config.tasks.retentionMs,
        terminalReserveSlots: config.tasks.maxConcurrent,
      });
      const supervisor = new TaskSupervisor({
        store,
        hermes,
        maxConcurrent: config.tasks.maxConcurrent,
        maxQueued: config.tasks.maxQueued,
        pollIntervalMs: config.tasks.pollIntervalMs,
      });
      const claimEntered = deferred<void>();
      const releaseClaim = deferred<void>();
      const originalClaim = supervisor.claimNotificationAnnouncement.bind(supervisor);
      vi.spyOn(supervisor, "claimNotificationAnnouncement").mockImplementation(async (...args) => {
        claimEntered.resolve();
        await releaseClaim.promise;
        return originalClaim(...args);
      });
      const provider = new RecordingLiveAdapter();
      const server = await startServer({
        config,
        hermes,
        liveModel: provider,
        taskSupervisor: supervisor,
        logger: fakeLogger(),
      });
      openServers.push(server);
      const client = await readyClient(server.url);

      provider.emit({
        type: "tool_call",
        call: backgroundTaskCall(`claim_race_${busyKind.replace(" ", "_")}`, "Finish during claim"),
      });
      const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.name === "start_background_task");
      const taskId = String(receipt.response.task_id);
      await waitUntil(() => hermes.startCalls.length === 1);
      hermes.complete(hermes.runIdForInput("Finish during claim"), "done");
      await client.messages.wait("task.completed", (message) => message.taskId === taskId);
      await claimEntered.promise;

      if (busyKind === "user speech") {
        provider.emit({ type: "input_speech_started", provider: "openai", itemId: "claim_race_speech" });
      } else {
        provider.emit({ type: "response", status: "started", responseId: "claim_race_response" });
      }
      releaseClaim.resolve();
      await delay(40);
      expect(provider.latest.notifications.items).toEqual([]);

      if (busyKind === "user speech") {
        provider.emit({ type: "input_speech_stopped", provider: "openai", itemId: "claim_race_speech" });
        await delay(20);
        expect(provider.latest.notifications.items).toEqual([]);
        provider.emit({ type: "response", status: "started", responseId: "claim_race_turn" });
        provider.emit({ type: "response", status: "completed", responseId: "claim_race_turn" });
      } else {
        provider.emit({ type: "response", status: "completed", responseId: "claim_race_response" });
      }
      await expect(provider.latest.notifications.wait()).resolves.toMatchObject({
        announcement: "Your background task is finished. The result is ready in the task inbox.",
      });
    },
  );

  it("composes real OpenAI VAD events, task dispatch, and out-of-band completion speech", async () => {
    const upstreamServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(upstreamServer, "listening");
    const address = upstreamServer.address();
    if (typeof address === "string" || !address) throw new Error("Expected an upstream fixture port.");
    const upstreamMessages: JsonMessage[] = [];
    let upstream: WebSocket | undefined;
    upstreamServer.on("connection", (socket) => {
      upstream = socket;
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        upstreamMessages.push(message);
        if (message.type === "session.update") send(socket, { type: "session.updated" });
      });
    });
    let server: TestServer | undefined;
    try {
      const config = testConfig();
      config.realtime.provider = "openai";
      config.openai = { ...config.openai, apiKey: "fixture-openai-key", baseUrl: `ws://127.0.0.1:${address.port}/v1/realtime`, turnDetection: "server_vad" };
      const hermes = new HermesHarness();
      server = await startTestServer({ config, hermes, provider: createLiveModelAdapter(config) });
      const client = await readyClient(server.url, { protocolVersion: 6 });
      const responseCreates = () => upstreamMessages.filter((message) => message.type === "response.create");
      send(client.socket, { type: "audio.input", data: Buffer.alloc(2_400).toString("base64"), mimeType: "audio/pcm;rate=24000" });
      await waitUntil(() => upstreamMessages.some((message) => message.type === "input_audio_buffer.append"));
      send(upstream!, { type: "input_audio_buffer.speech_started", item_id: "fixture_input" });
      send(upstream!, { type: "input_audio_buffer.speech_stopped", item_id: "fixture_input" });
      await waitUntil(() => responseCreates().length === 1);
      send(upstream!, { type: "response.created", response: { id: "fixture_delegation", status: "in_progress", conversation_id: "fixture_conversation" } });
      send(upstream!, { type: "response.function_call_arguments.done", response_id: "fixture_delegation", call_id: "fixture_task_call",
        name: "start_background_task", arguments: JSON.stringify({ message: "Inspect the fixture repository" }) });
      send(upstream!, { type: "response.done", response: { id: "fixture_delegation", status: "completed", conversation_id: "fixture_conversation" } });
      const accepted = await client.messages.wait("task.accepted");
      await waitUntil(() => hermes.startCalls.length === 1 && responseCreates().length === 2);
      expect(hermes.startCalls[0]?.input).toBe("Inspect the fixture repository");
      send(upstream!, { type: "response.created", response: { id: "fixture_receipt", status: "in_progress", conversation_id: "fixture_conversation" } });
      await client.messages.wait("response.started", (message) => message.responseId === "fixture_receipt");
      send(client.socket, { type: "audio.input", data: Buffer.alloc(2_400).toString("base64"), mimeType: "audio/pcm;rate=24000" });
      await waitUntil(() => upstreamMessages.filter((message) => message.type === "input_audio_buffer.append").length === 2);
      hermes.complete(hermes.runIdForInput("Inspect the fixture repository"), "Fixture audit complete.");
      await client.messages.wait("task.completed", (message) => message.taskId === accepted.taskId);
      expect(responseCreates()).toHaveLength(2);
      send(upstream!, { type: "response.done", response: { id: "fixture_receipt", status: "completed", conversation_id: "fixture_conversation" } });
      await waitUntil(() => responseCreates().length === 3);
      expect(responseCreates()[2]?.response).toMatchObject({ conversation: "none", tools: [], tool_choice: "none" });
      expect(JSON.stringify(responseCreates()[2])).toContain("Your background task is finished");
      send(upstream!, { type: "response.created", response: { id: "fixture_notice", status: "in_progress", conversation_id: null } });
      send(upstream!, { type: "response.output_audio.delta", response_id: "fixture_notice", item_id: "fixture_notice_audio", content_index: 0,
        delta: Buffer.alloc(480).toString("base64") });
      await client.messages.wait("audio.output");
      send(upstream!, { type: "response.done", response: { id: "fixture_notice", status: "completed", conversation_id: null } });
      await client.messages.wait("response.completed", (message) => message.responseId === "fixture_notice");
      expect(hermes.stopCalls).toEqual([]);
    } finally {
      if (server) await server.close();
      for (const socket of upstreamServer.clients) socket.terminate();
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    }
  });

  it.each(["openai", "local"] as const)("delivers completion speech while silent PCM continues after a %s VAD turn", async (providerName) => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const config = testConfig();
    config.realtime.provider = providerName;
    config.openai.turnDetection = "server_vad";
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    provider.emit({ type: "input_speech_started", provider: providerName, itemId: "speech_1" });
    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("vad_notice", "Finish while the user is speaking"),
    });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "vad_notice");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Finish while the user is speaking"), "done");
    await client.messages.wait("task.completed", (message) => message.taskId === taskId);
    await delay(40);
    expect(provider.latest.notifications.items).toEqual([]);

    provider.emit({ type: "input_speech_stopped", provider: providerName, itemId: "speech_1" });
    await delay(40);
    expect(provider.latest.notifications.items).toEqual([]);
    provider.emit({ type: "response", status: "started", responseId: "vad_turn_response" });
    send(client.socket, { type: "audio.input", data: Buffer.alloc(2_400).toString("base64"), mimeType: "audio/pcm;rate=24000" });
    await waitUntil(() => provider.latest.audioInputs.length > 0);
    provider.emit({ type: "response", status: "completed", responseId: "vad_turn_response" });
    await expect(provider.latest.notifications.wait()).resolves.toMatchObject({
      announcement: "Your background task is finished. The result is ready in the task inbox.",
    });
  });

  it("releases Gemini completion speech after an interim transcript and a completed turn", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const config = testConfig();
    config.realtime.provider = "gemini";
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url);
    provider.emit({ type: "text", speaker: "user", text: "Keep working", final: false });
    provider.emit({ type: "tool_call", call: backgroundTaskCall("gemini_notice", "Finish during Gemini speech") });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "gemini_notice");
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Finish during Gemini speech"), "done");
    await client.messages.wait("task.completed", (message) => message.taskId === receipt.response.task_id);
    provider.emit({ type: "text", speaker: "user", text: "Keep working", final: true });
    await delay(40);
    expect(provider.latest.notifications.items).toEqual([]);

    provider.emit({ type: "response", status: "started" });
    send(client.socket, { type: "audio.input", data: Buffer.alloc(2_400).toString("base64"), mimeType: "audio/pcm;rate=16000" });
    await waitUntil(() => provider.latest.audioInputs.length > 0);
    provider.emit({ type: "response", status: "completed" });
    await expect(provider.latest.notifications.wait()).resolves.toMatchObject({
      announcement: "The background result is ready. Would you like to hear it?",
    });
  });

  it.each(["read", "later", "decline"] as const)("resolves %s against exactly the spoken offer", async (offerAction) => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const config = testConfig();
    config.realtime.provider = "gemini";
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    const firstTaskId = await submitVoiceTask(provider, "First report");
    const secondTaskId = await submitVoiceTask(provider, "Second report");
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("First report"), "First report result");
    await client.messages.wait("task.completed", (message) => message.taskId === firstTaskId);
    await provider.latest.notifications.wait();
    emitGeminiSpeech(provider);
    await waitUntil(() => hermes.startCalls.length === 2);
    hermes.complete(hermes.runIdForInput("Second report"), "Second report result");
    await client.messages.wait("task.completed", (message) => message.taskId === secondTaskId);
    emitGeminiUserTurn(provider);

    const respond = (id: string, args: Record<string, unknown>) => {
      provider.emit({ type: "tool_call", call: { id, name: "get_background_task", args } });
      return provider.latest.toolResponses.wait((entry) => entry.call.id === id);
    };
    await expect(respond("conflicting_offer", { offer_action: offerAction, task_id: secondTaskId }))
      .resolves.toMatchObject({ response: { ok: false } });
    const { response } = await respond("reply_to_offer", { offer_action: offerAction });
    if (offerAction === "read") {
      expect(response).toMatchObject({ ok: true, task: { taskId: firstTaskId, result: { output: "First report result" } } });
    } else {
      expect(response).toEqual({ ok: true, spoken_response: offerAction === "later"
        ? "Okay, you can ask for it later." : "Okay, I won't read it out." });
      expect(storedTask(config.tasks.stateFile, firstTaskId)?.notification?.voiceDisposition)
        .toBe(offerAction === "later" ? "deferred" : "declined");
    }
    await expect(respond("no_offer", { offer_action: "read" })).resolves.toMatchObject({
      response: { ok: false, error: expect.stringContaining("Ask which") },
    });
    await expect(respond("named_task", { task_id: firstTaskId, include_output: true })).resolves.toMatchObject({
      response: { ok: true, task: { result: { output: "First report result" } } },
    });
  });

  it("does not activate a result offer when its announcement is interrupted", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const config = testConfig();
    config.realtime.provider = "gemini";
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    const taskId = await submitVoiceTask(provider, "Lookup");
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Lookup"), "Retained answer");
    await client.messages.wait("task.completed", (message) => message.taskId === taskId);
    await provider.latest.notifications.wait();
    provider.emit({ type: "response", status: "started" });
    provider.emit({ type: "response", status: "cancelled" });
    emitGeminiUserTurn(provider);
    provider.emit({ type: "tool_call", call: { id: "interrupted_yes", name: "get_background_task", args: { offer_action: "read" } } });
    await expect(provider.latest.toolResponses.wait((entry) => entry.call.id === "interrupted_yes"))
      .resolves.toMatchObject({ response: { ok: false, error: expect.stringContaining("Ask which") } });
  });

  it.each(["read", "later", "interrupt_again", "exact"] as const)(
    "bounds the retry of an interrupted offer when the user chooses %s",
    async (action) => {
      const { hermes, provider, client } = await startStreamingAgentTest();
      const taskId = await submitVoiceTask(provider, "A report to offer", "offer");
      await waitUntil(() => hermes.startCalls.length === 1);
      hermes.complete(hermes.runIdForInput("A report to offer"), "Retained answer");
      await client.messages.wait("task.completed", (entry) => entry.taskId === taskId);
      const first = await provider.latest.notifications.wait();
      expect(first.announcement).toContain("Would you like");
      provider.emit({ type: "response", status: "started" });
      provider.emit({ type: "audio", audio: { data: "AAA=", mimeType: "audio/pcm;rate=24000" } });
      provider.emit({ type: "conversation_input_started" });
      await client.messages.wait("response.cancelled");
      expect(provider.latest.notificationCalls).toHaveLength(1);

      if (action === "exact") {
        expect(await callVoiceTool(provider, "get-it-now", "get_background_task", { task_id: taskId, include_output: true }))
          .toMatchObject({ task: { taskId, result: { output: "Retained answer" } } });
      }
      provider.emit({ type: "conversation_input_stopped" });
      emitGeminiSpeech(provider);
      if (action !== "exact") {
        await expect(provider.latest.notifications.wait(undefined, 3_500)).resolves.toMatchObject({
          announcement: first.announcement,
        });
        if (action === "interrupt_again") {
          provider.emit({ type: "response", status: "started" });
          provider.emit({ type: "response", status: "cancelled" });
          await client.messages.wait("response.cancelled");
        } else {
          emitGeminiSpeech(provider);
          emitGeminiUserTurn(provider);
          const response = await callVoiceTool(provider, "answer-offer", "get_background_task", { offer_action: action });
          if (action === "read") expect(response).toMatchObject({ task: { taskId, result: { output: "Retained answer" } } });
          else {
            expect(response).toEqual({ ok: true, spoken_response: "Okay, you can ask for it later." });
            expect(await callVoiceTool(provider, "deferred-result", "get_background_task", { task_id: taskId, include_output: true }))
              .toMatchObject({ task: { taskId, result: { output: "Retained answer" } } });
          }
          expect(await callVoiceTool(provider, "already-answered", "get_background_task", { offer_action: "read" }))
            .toMatchObject({ ok: false });
        }
      }
      await delay(2_650);
      expect(provider.latest.notificationCalls).toHaveLength(action === "exact" ? 1 : 2);
    },
    9_000,
  );

  it.each([false, true])("only emits metadata for opt-in task lifecycle tracing (%s)", async (traceLifecycle) => {
    const config = testConfig({ tasks: { traceLifecycle } });
    config.realtime.provider = "gemini";
    const logger = { ...fakeLogger(), info: vi.fn() };
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config, hermes, provider, logger });
    const client = await readyClient(server.url);
    const privateAssignment = "Private assignment contents";
    const privateResult = "Private result contents";
    const taskId = await submitVoiceTask(provider, privateAssignment);
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput(privateAssignment), privateResult);
    await client.messages.wait("task.completed", (entry) => entry.taskId === taskId);
    await provider.latest.notifications.wait();
    emitGeminiSpeech(provider);
    emitGeminiUserTurn(provider);
    await callVoiceTool(provider, "private-read-id", "get_background_task", { task_id: taskId, include_output: true });
    await callVoiceTool(provider, "private-list-id", "list_background_tasks");
    const events = logger.info.mock.calls.filter(([message]) => message === "Sunny task lifecycle");
    if (!traceLifecycle) expect(events).toEqual([]);
    else {
      expect(events.map(([, fields]) => fields)).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "tool.received", tool: "start_background_task" }),
        expect.objectContaining({ event: "tool.response_sent", tool: "start_background_task", toolSequence: 1 }),
        expect.objectContaining({ event: "background.state", taskId, state: "completed" }),
        expect.objectContaining({ event: "notification.queued", taskId, source: "terminal" }),
        expect.objectContaining({ event: "notification.sent", taskId }),
        expect.objectContaining({ event: "notification.completed", taskId, hasAudio: true }),
        expect.objectContaining({ event: "notification.result_requested", taskId, reason: "exact_read" }),
        expect.objectContaining({ event: "status.listed", includeCompleted: true, summaryOnly: true, taskCount: 1 }),
        expect.objectContaining({ event: "tool.finished", tool: "get_background_task", taskId }),
      ]));
      for (const secret of [privateAssignment, privateResult, "private-read-id", "private-list-id"]) {
        expect(JSON.stringify(events)).not.toContain(secret);
      }
    }
  });

  it("keeps a second offer retryable after an audible first offer exhausts its retry", async () => {
    const { hermes, provider, client } = await startStreamingAgentTest();
    const firstTaskId = await submitVoiceTask(provider, "First interrupted report", "offer");
    const secondTaskId = await submitVoiceTask(provider, "Second interrupted report", "offer");
    const waitForOffer = (taskId: string) =>
      provider.latest.notifications.wait((notice) => notice.context.includes(`"offer_task_id":"${taskId}"`), 3_500);
    const interruptWithAudio = async () => {
      provider.emit({ type: "response", status: "started" });
      provider.emit({ type: "audio", audio: { data: "AAA=", mimeType: "audio/pcm;rate=24000" } });
      provider.emit({ type: "conversation_input_started" });
      await client.messages.wait("response.cancelled");
      provider.emit({ type: "conversation_input_stopped" });
      emitGeminiSpeech(provider);
    };

    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("First interrupted report"), "First result");
    await waitForOffer(firstTaskId);
    await interruptWithAudio();
    await waitForOffer(firstTaskId);
    await interruptWithAudio();

    await waitUntil(() => hermes.startCalls.length === 2);
    hermes.complete(hermes.runIdForInput("Second interrupted report"), "Second result");
    await waitForOffer(secondTaskId);
    await interruptWithAudio();
    await waitForOffer(secondTaskId);
    emitGeminiSpeech(provider);
    emitGeminiUserTurn(provider);
    expect(await callVoiceTool(provider, "read-second-offer", "get_background_task", {
      task_id: secondTaskId, offer_action: "read",
    })).toMatchObject({ ok: true, task: { taskId: secondTaskId, result: { output: "Second result" } } });
    expect(provider.latest.notificationCalls).toHaveLength(4);
  }, 11_000);

  it("offers simultaneous results separately and asks for clarification on an ambiguous reply", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const config = testConfig();
    config.realtime.provider = "gemini";
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    provider.emit({ type: "response", status: "started" });
    const taskIds = await Promise.all([submitVoiceTask(provider, "First lookup"), submitVoiceTask(provider, "Second lookup")]);
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("First lookup"), "First substantive result");
    await waitUntil(() => hermes.startCalls.length === 2);
    hermes.complete(hermes.runIdForInput("Second lookup"), "Second substantive result");
    for (const taskId of taskIds) await client.messages.wait("task.completed", (message) => message.taskId === taskId);
    expect(provider.latest.notifications.items).toEqual([]);
    provider.emit({ type: "response", status: "completed" });
    for (const taskId of taskIds) {
      const notice = await provider.latest.notifications.wait();
      expect(notice.context).toContain(`"offer_task_id":"${taskId}"`);
      emitGeminiSpeech(provider);
    }
    emitGeminiUserTurn(provider);
    expect(await callVoiceTool(provider, "ambiguous_yes", "get_background_task", { offer_action: "read" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("Ask which") });
    expect(await callVoiceTool(provider, "defer-second", "get_background_task", { offer_action: "later", task_id: taskIds[1] }))
      .toMatchObject({ ok: true });
    expect(await callVoiceTool(provider, "accept-first", "get_background_task", { offer_action: "read" }))
      .toMatchObject({ ok: true, task: { taskId: taskIds[0], result: { output: "First substantive result" } } });
  });

  it.each(["automatic", "confirmation", "silent", "offer"] as const)("retains %s voice delivery through a reconnect", async (mode) => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const config = testConfig();
    config.realtime.provider = "gemini";
    const server = await startTestServer({ config, hermes, provider });
    const client = await readyClient(server.url, { protocolVersion: 6 });
    const taskId = await submitVoiceTask(provider, "Background work", mode);
    await waitUntil(() => hermes.startCalls.length === 1);
    send(client.socket, { type: "session.close" });
    await client.messages.waitForClose();
    const runId = hermes.runIdForInput("Background work");
    if (mode === "offer") {
      hermes.pushEvent(runId, { event: "run.failed", run_id: runId, error: "Private error detail" });
    } else {
      hermes.complete(runId, "Completed the requested work.");
    }
    const reconnected = await readyClient(server.url, { protocolVersion: 6, expectedSnapshotReason: "reconnect" });
    await reconnected.messages.wait("task.notification", (message) => message.taskId === taskId);
    if (mode === "silent") {
      expect(provider.latest.notifications.items).toEqual([]);
      expect(JSON.parse(readFileSync(config.tasks.stateFile, "utf8")).tasks).toContainEqual(
        expect.objectContaining({ taskId, voiceDelivery: "silent" }),
      );
    } else {
      const notice = await provider.latest.notifications.wait();
      expect(notice.context).not.toContain("Private error detail");
      expect(notice.announcement).not.toContain("Would you like");
      if (mode === "offer") expect(notice.announcement).toBe("The background task failed.");
      else expect(notice.context).toContain(`"read_task_id":"${taskId}"`);
    }
  });

  it("keeps the VAD gate through a delayed out-of-band notification lifecycle", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);

    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("scoped_notice_first", "Finish before the user speaks"),
    });
    const firstReceipt = await provider.latest.toolResponses.wait(
      (entry) => entry.call.id === "scoped_notice_first",
    );
    const firstTaskId = String(firstReceipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Finish before the user speaks"), "done");
    await client.messages.wait("task.completed", (message) => message.taskId === firstTaskId);
    await waitUntil(() => provider.latest.notificationCalls.length === 1);

    provider.emit({ type: "input_speech_started", provider: "openai", itemId: "scoped_speech" });
    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("scoped_notice_second", "Finish during the user's turn"),
    });
    const secondReceipt = await provider.latest.toolResponses.wait(
      (entry) => entry.call.id === "scoped_notice_second",
    );
    const secondTaskId = String(secondReceipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 2);
    hermes.complete(hermes.runIdForInput("Finish during the user's turn"), "done");
    await client.messages.wait("task.completed", (message) => message.taskId === secondTaskId);
    expect(provider.latest.notificationCalls).toHaveLength(1);

    provider.emit({ type: "input_speech_stopped", provider: "openai", itemId: "scoped_speech" });
    provider.emit({
      type: "response",
      status: "started",
      responseId: "scoped_task_notice",
      scope: "task_notification",
    });
    provider.emit({
      type: "response",
      status: "completed",
      responseId: "scoped_task_notice",
      scope: "task_notification",
    });
    await delay(40);
    expect(provider.latest.notificationCalls).toHaveLength(1);

    provider.emit({
      type: "response",
      status: "started",
      responseId: "scoped_vad_turn",
      scope: "conversation",
    });
    provider.emit({
      type: "response",
      status: "completed",
      responseId: "scoped_vad_turn",
      scope: "conversation",
    });
    await waitUntil(() => provider.latest.notificationCalls.length === 2);
  });

  it("releases a pending completion notice when a late final user transcript makes the conversation idle", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);
    provider.emit({ type: "input_speech_started", provider: "openai", itemId: "late_transcript_speech" });
    provider.emit({
      type: "tool_call",
      call: backgroundTaskCall("late_transcript_notice", "Finish before the final transcript"),
    });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "late_transcript_notice");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    hermes.complete(hermes.runIdForInput("Finish before the final transcript"), "done");
    await client.messages.wait("task.completed", (message) => message.taskId === taskId);

    provider.emit({ type: "response", status: "completed", responseId: "response_before_transcript" });
    await delay(40);
    expect(provider.latest.notifications.items).toEqual([]);

    provider.emit({ type: "text", speaker: "user", text: "final transcript", final: true });
    await expect(provider.latest.notifications.wait()).resolves.toMatchObject({
      announcement: "Your background task is finished. The result is ready in the task inbox.",
    });
  });

  it("contains every approval fail-closed without exposing an actionable approval", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const server = await startTestServer({ config: testConfig(), hermes, provider });
    const client = await readyClient(server.url);
    provider.emit({ type: "tool_call", call: backgroundTaskCall("approval_task", "Dangerous task") });
    const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === "approval_task");
    const taskId = String(receipt.response.task_id);
    await waitUntil(() => hermes.startCalls.length === 1);
    const runId = hermes.runIdForInput("Dangerous task");

    hermes.pushEvent(runId, {
      event: "approval.request",
      run_id: runId,
      approval_id: "opaque_upstream_id",
      command: "RAW_APPROVAL_COMMAND",
    });
    await waitUntil(() => hermes.stopCalls.includes(runId));
    expect(hermes.approvalCalls).toEqual([
      expect.objectContaining({ runId, choice: "deny", options: expect.objectContaining({ resolveAll: true }) }),
    ]);
    await expect(client.messages.wait("task.stopping", (message) => message.taskId === taskId)).resolves
      .toMatchObject({ taskId });
    expect(client.messages.observed.some((message) => message.type === "task.waiting_for_approval")).toBe(false);
    expect(JSON.stringify(client.messages.observed)).not.toContain("RAW_APPROVAL_COMMAND");
  });
});

describe("WebSocket exposure controls", () => {
  it("rejects seeded malformed commands without reaching Hermes and recovers for valid clients", async () => {
    const hermes = new HermesHarness();
    const provider = new RecordingLiveAdapter();
    const logger = fakeLogger();
    const server = await startTestServer({ config: testConfig(), hermes, provider, logger });
    const client = await readyClient(server.url);
    // Fixed seed keeps failures reproducible. Mutate actual command envelopes,
    // including ownership injection and prototype-shaped JSON from the wire.
    let seed = 0x4845524d;
    const pick = (length: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 8) % length;
    };
    const types = ["task.stop", "task.follow_up", "task.notification.ack", "task.get", "task.list", "text.input"];
    const values = [null, [], {}, -1, true, "\u0000", "../other-owner", "x".repeat(300)];
    const injections = ["ownerId", "sessionKey", "runId", "approval", "__proto__", "constructor", "FUZZ_PRIVATE_MARKER"];
    for (let index = 0; index < 192; index += 1) {
      const type = types[pick(types.length)]!;
      const payload = JSON.stringify({
        type,
        id: `fuzz_${index}`,
        taskId: values[pick(values.length)],
        message: "FUZZ_PRIVATE_MARKER",
        [injections[pick(injections.length)]!]: { polluted: true, value: "FUZZ_PRIVATE_MARKER" },
      });
      // Include malformed JSON as well as structurally valid but invalid commands.
      client.socket.send(index % 4 === 0 ? '"FUZZ_PRIVATE_MARKER' : payload);
      const failure = await client.messages.wait("session.error");
      expect(failure.code).toBe("client_message_failed");
      expect(String(failure.message).length).toBeLessThanOrEqual(2_000);
      expect(JSON.stringify(failure)).not.toContain("FUZZ_PRIVATE_MARKER");
      // A valid operation must still work and must not expose injected ownership.
      send(client.socket, { type: "task.list", id: `list_${index}` });
      const snapshot = await client.messages.wait("task.snapshot", (message) => message.requestId === `list_${index}`);
      expect(snapshot.tasks).toEqual([]);
    }
    expect(hermes.startCalls).toEqual([]);
    expect(hermes.stopCalls).toEqual([]);
    expect(hermes.approvalCalls).toEqual([]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(provider.latest.textInputs).toEqual([]);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("FUZZ_PRIVATE_MARKER");
  });

  it("requires configured auth while allowing the browser query-token path", async () => {
    const config = testConfig({ server: { authToken: "gateway-secret", allowUnauthenticated: false } });
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider: new RecordingLiveAdapter() });
    await expectUpgradeRejected(toWebSocketUrl(server.url), { origin: server.url }).then((status) => expect(status).toBe(401));

    const url = new URL(toWebSocketUrl(server.url));
    url.searchParams.set("token", "gateway-secret");
    const authenticated = await connectClient(url.toString());
    send(authenticated.socket, { type: "session.start", protocolVersion: 3 });
    await expect(authenticated.messages.wait("session.ready")).resolves.toMatchObject({ protocolVersion: 3 });
  });

  it("enforces origin and concurrent-session limits while allowing headerless native clients", async () => {
    const config = testConfig({ server: { maxSessions: 1 } });
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider: new RecordingLiveAdapter() });
    await expectUpgradeRejected(toWebSocketUrl(server.url), { origin: "https://attacker.example" })
      .then((status) => expect(status).toBe(403));

    const native = await connectClient(server.url, { origin: false });
    await expectUpgradeRejected(toWebSocketUrl(server.url), { origin: server.url })
      .then((status) => expect(status).toBe(503));
    native.socket.terminate();
    await native.messages.waitForClose();
  });

  it("closes oversized WebSocket payloads before parsing client JSON", async () => {
    const config = testConfig({ server: { maxAudioBytes: 2, maxTextChars: 2 } });
    const server = await startTestServer({ config, hermes: new HermesHarness(), provider: new RecordingLiveAdapter() });
    const client = await connectClient(server.url);
    client.socket.send(Buffer.alloc(8_192, 1));
    await expect(client.messages.waitForClose()).resolves.toMatchObject({ code: 1009 });
  });
});

async function startTestServer(options: {
  config: AppConfig;
  hermes: HermesRunsPort;
  provider: LiveModelAdapter;
  logger?: Logger;
  speakerAudio?: SpeakerAudio;
}): Promise<TestServer> {
  const server = await startServer({
    config: options.config,
    hermes: options.hermes,
    liveModel: options.provider,
    logger: options.logger ?? fakeLogger(),
    speakerAudio: options.speakerAudio,
  });
  openServers.push(server);
  return server;
}

async function connectClient(
  serverUrl: string,
  options: { origin?: string | false; voiceLifecycle?: boolean; responseFencing?: boolean; bearer?: string } = {},
) {
  const websocketUrl = toWebSocketUrl(serverUrl);
  const parsed = new URL(websocketUrl);
  const defaultOrigin = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;
  const headers = {
    ...(options.origin === false ? {} : { origin: options.origin ?? defaultOrigin }),
    ...(options.voiceLifecycle ? { [VOICE_LIFECYCLE_HEADER]: VOICE_LIFECYCLE_VERSION } : {}),
    ...(options.responseFencing ? { [RELAY_RESPONSE_FENCING_HEADER]: VOICE_LIFECYCLE_VERSION } : {}),
    ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
  };
  const socket = new WebSocket(websocketUrl, { headers });
  let upgradeHeaders: Record<string, unknown> = {};
  socket.once("upgrade", (response) => { upgradeHeaders = response.headers; });
  openSockets.push(socket);
  const messages = new SocketMessages(socket);
  await waitForOpen(socket);
  return { socket, messages, upgradeHeaders };
}

async function openXiaozhiRelay(server: TestServer, config: AppConfig, responseFencing = false) {
  const client = await connectClient(server.url, {
    origin: false, voiceLifecycle: true, responseFencing, bearer: config.server.authToken,
  });
  expect(client.upgradeHeaders[VOICE_LIFECYCLE_HEADER]).toBe(VOICE_LIFECYCLE_VERSION);
  if (responseFencing) expect(client.upgradeHeaders[RELAY_RESPONSE_FENCING_HEADER]).toBe(VOICE_LIFECYCLE_VERSION);
  send(client.socket, { type: "session.start", protocolVersion: 6 });
  sendDuckingActivation(client.socket);
  return client;
}

function bargeInConfig(agentTurnDelivery: "final" | "streaming" = "final"): AppConfig {
  const config = testConfig({ server: { authToken: "fixture-household-bearer", xiaozhiListenIdleMs: 10_000 } });
  config.realtime.provider = "gemini";
  config.gemini.apiKey = "fixture";
  config.sunny = { promptMode: "original", agentTurn: "hidden", agentTurnDelivery };
  return config;
}

function createGeminiWireFixture(config: AppConfig, beforeOpen?: (index: number) => Promise<void> | undefined) {
  const transports: Array<{
    config: LiveConnectParameters["config"];
    message: (message: object) => void;
    sendRealtimeInput: ReturnType<typeof vi.fn>;
    sendToolResponse: ReturnType<typeof vi.fn>;
    call: (id: string, name: string, args?: JsonMessage) => void;
    findReply: (id: string) => JsonMessage | undefined;
    reply: (id: string) => Promise<JsonMessage>;
  }> = [];
  const provider = new GeminiLiveAdapter(config.gemini);
  vi.spyOn(provider as any, "createClient").mockReturnValue({ live: { connect: async (params: LiveConnectParameters) => {
    const sendRealtimeInput = vi.fn();
    const sendToolResponse = vi.fn();
    const index = transports.length;
    const message = (event: object) => params.callbacks.onmessage(event as LiveServerMessage);
    const findReply = (id: string) => sendToolResponse.mock.calls.flatMap(([payload]) => payload.functionResponses)
      .find((reply) => reply.id === id);
    transports.push({
      config: params.config, message, sendRealtimeInput, sendToolResponse, findReply,
      call: (id, name, args = {}) => message({ toolCall: { functionCalls: [{ id, name, args }] } }),
      reply: (id) => vi.waitFor(() => {
        const response = findReply(id);
        expect(response).toBeDefined();
        return response!;
      }, { timeout: 2_000 }),
    });
    if (beforeOpen) await beforeOpen(index);
    params.callbacks.onopen?.();
    return { sendRealtimeInput, sendToolResponse, close: () => params.callbacks.onclose?.({} as CloseEvent) };
  } } });
  return { provider, transports };
}

async function startFinalAgentWireTest() {
  const config = bargeInConfig();
  const { provider, transports } = createGeminiWireFixture(config);
  const hermes = new PilotHermesHarness();
  const result = deferred<HermesSessionChatResult>();
  hermes.agentBehavior = () => result.promise;
  const server = await startTestServer({ config, hermes, provider });
  const client = await openXiaozhiRelay(server, config, true);
  await client.messages.wait("session.ready");
  return { hermes, client, transports, transport: transports[0]!, result };
}

async function expectFinalAgentStatus(
  transport: Awaited<ReturnType<typeof startFinalAgentWireTest>>["transport"], expected: JsonMessage,
): Promise<void> {
  await vi.waitFor(async () => {
    const id = `agent-status-${transport.sendToolResponse.mock.calls.length}`;
    transport.call(id, "get_agent_turn_status");
    expect(await transport.reply(id)).toMatchObject({ response: { agent_turn: expected } });
  });
}

function geminiAudio(data: string) {
  return { serverContent: { modelTurn: { parts: [{ inlineData: { data } }] } } };
}

function duckingConfig(url: string): NonNullable<AppConfig["audioDucking"]> {
  return { music: { url, timeoutMs: 1_000 }, players: { room_a: "speaker_a" }, volumePercent: 25, idleMs: 100, timeoutMs: 120_000 };
}

function sendDuckingActivation(socket: WebSocket, deviceId = "room_a"): void {
  send(socket, {
    type: "voice.lifecycle", interaction: 1,
    event: { kind: "activated", deviceId, source: "detect" },
  });
}

async function readyClient(
  serverUrl: string,
  options: {
    profileId?: string;
    userLabel?: string;
    protocolVersion?: 3 | 4 | 5 | 6;
    expectedSnapshotReason?: "initial" | "reconnect";
  } = {},
): Promise<{
  socket: WebSocket;
  messages: SocketMessages;
  ready: JsonMessage;
  initialSnapshot: JsonMessage;
}> {
  const client = await connectClient(serverUrl);
  send(client.socket, {
    type: "session.start",
    protocolVersion: options.protocolVersion ?? 3,
    ...(options.profileId ? { profileId: options.profileId } : {}),
    ...(options.userLabel ? { userLabel: options.userLabel } : {}),
  });
  const ready = await client.messages.wait("session.ready");
  const initialSnapshot = await client.messages.wait("task.snapshot");
  expect(initialSnapshot.reason).toBe(options.expectedSnapshotReason ?? "initial");
  return { ...client, ready, initialSnapshot };
}

function send(socket: WebSocket, value: unknown): void {
  socket.send(JSON.stringify(value));
}

function backgroundTaskCall(
  id: string,
  message: string,
  extra: Record<string, unknown> = {},
): LiveToolCall {
  return {
    id,
    name: "start_background_task",
    args: { message, ...extra },
  };
}

function testConfig(overrides: {
  server?: Partial<AppConfig["server"]>;
  hermes?: Partial<AppConfig["hermes"]>;
  tasks?: Partial<AppConfig["tasks"]>;
} = {}): AppConfig {
  const stateFile = createTaskStateFile();
  return {
    server: {
      host: "127.0.0.1",
      port: 0,
      allowUnauthenticated: false,
      sessionPrefix: "agent:main:hermes-live",
      defaultProfileId: "default",
      defaultUserLabel: "voice",
      trustClientIdentity: false,
      maxSessions: 8,
      maxAudioBytes: 2_000_000,
      maxTextChars: 20_000,
      providerReadyTimeoutMs: 250,
      xiaozhiListenIdleMs: 0,
      geminiContextTtlMs: 0,
      ...overrides.server,
    },
    hermes: {
      baseUrl: "http://127.0.0.1:8642",
      model: "hermes-agent",
      timeoutMs: 30_000,
      streamIdleTimeoutMs: 120_000,
      ...overrides.hermes,
    },
    tasks: {
      stateFile,
      maxConcurrent: 3,
      trustDeclaredReadOnly: false,
      maxQueued: 32,
      historyLimit: 200,
      retentionMs: 7 * 24 * 60 * 60 * 1_000,
      pollIntervalMs: 25,
      ...overrides.tasks,
    },
    realtime: { provider: "mock", model: "test-live-model" },
    gemini: { model: "gemini-live-test", enterprise: false, location: "us-central1" },
    openai: {
      baseUrl: "wss://api.openai.com/v1/realtime",
      model: "gpt-realtime-test",
      voice: "marin",
      reasoningEffort: "low",
      turnDetection: "disabled",
      inputAudioFormat: "pcm16",
      outputAudioFormat: "pcm16",
    },
  } as AppConfig;
}

function createTaskStateFile(): string {
  const directory = mkdtempSync(join(temporaryRoot, "hermes-live-v3-ws-"));
  chmodSync(directory, 0o700);
  stateDirectories.push(directory);
  return join(directory, "tasks-v1.json");
}

async function seedTaskState(config: AppConfig, records: TaskRecord[]): Promise<void> {
  writeFileSync(config.tasks.stateFile, JSON.stringify({
    schemaVersion: 1,
    updatedAt: Math.max(0, ...records.map((record) => record.updatedAt)),
    tasks: records,
  }), { mode: 0o600 });
}

function seededRunningTask(
  ownerIdentity: string,
  input: string,
  now: number,
  runId: string,
): TaskRecord {
  const queued = createTaskRecord({ ownerIdentity, input, now });
  const dispatching = transitionTask(queued, "dispatching", { now: now + 1 });
  return transitionTask(dispatching, "running", { now: now + 2, runId });
}

function seededCompletedTask(
  ownerIdentity: string,
  input: string,
  now: number,
  runId: string,
  acknowledged: boolean,
): TaskRecord {
  const running = seededRunningTask(ownerIdentity, input, now, runId);
  const completed = transitionTask(running, "completed", {
    now: now + 3,
    output: `${input} result`,
    summary: "Task completed.",
  });
  return acknowledged ? acknowledgeTaskNotification(completed, now + 4) : completed;
}

function fakeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

class SocketMessages {
  readonly observed: JsonMessage[] = [];
  private readonly pending: JsonMessage[] = [];
  private readonly waiters: Array<{
    predicate: (message: JsonMessage) => boolean;
    resolve: (message: JsonMessage) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }> = [];
  private closed?: { code: number; reason: string };
  private readonly closeWaiters: Array<(value: { code: number; reason: string }) => void> = [];

  constructor(socket: WebSocket) {
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString("utf8")) as JsonMessage;
      this.observed.push(message);
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(message));
      if (waiterIndex >= 0) {
        const [waiter] = this.waiters.splice(waiterIndex, 1);
        clearTimeout(waiter!.timeout);
        waiter!.resolve(message);
      } else {
        this.pending.push(message);
      }
    });
    socket.on("close", (code, reason) => {
      this.closed = { code, reason: reason.toString("utf8") };
      for (const resolve of this.closeWaiters.splice(0)) resolve(this.closed);
    });
  }

  wait(
    type: string,
    filter: (message: JsonMessage) => boolean = () => true,
    timeoutMs = 2_000,
  ): Promise<JsonMessage> {
    const predicate = (message: JsonMessage) => message.type === type && filter(message);
    const pendingIndex = this.pending.findIndex(predicate);
    if (pendingIndex >= 0) return Promise.resolve(this.pending.splice(pendingIndex, 1)[0]!);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timeout: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error(`Timed out waiting for ${type}. Observed: ${JSON.stringify(this.observed)}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  async expectNone(type: string, durationMs: number): Promise<void> {
    if (this.pending.some((message) => message.type === type)) {
      throw new Error(`Unexpected existing ${type} message.`);
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        predicate: (message: JsonMessage) => message.type === type,
        resolve: (_message: JsonMessage) => reject(new Error(`Unexpected ${type} message.`)),
        reject,
        timeout: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve();
        }, durationMs),
      };
      this.waiters.push(waiter);
    });
  }

  waitForClose(timeoutMs = 2_000): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for WebSocket close.")), timeoutMs);
      this.closeWaiters.push((value) => {
        clearTimeout(timeout);
        resolve(value);
      });
    });
  }
}

class RecordingLiveAdapter implements LiveModelAdapter {
  readonly connections: RecordingLiveSession[] = [];
  sessionFactory?: (params: LiveModelConnectParams) => RecordingLiveSession;

  constructor(private readonly options: { autoOpen?: boolean } = {}) {}

  async connect(params: LiveModelConnectParams): Promise<LiveModelSession> {
    const session = this.sessionFactory?.(params) ?? new RecordingLiveSession(params);
    this.connections.push(session);
    if (this.options.autoOpen !== false) queueMicrotask(() => params.callbacks.onOpen?.());
    return session;
  }

  get latest(): RecordingLiveSession {
    const value = this.connections.at(-1);
    if (!value) throw new Error("Realtime provider has no connection.");
    return value;
  }

  connection(index: number): RecordingLiveSession {
    const value = this.connections[index];
    if (!value) throw new Error(`Realtime provider connection ${index} does not exist.`);
    return value;
  }

  emit(event: LiveModelEvent, connectionIndex = this.connections.length - 1, epoch?: number): void {
    const session = this.connection(connectionIndex);
    if (epoch === undefined || epoch === session.streamingRestarts.length) session.params.callbacks.onEvent(event);
  }

  open(connectionIndex = this.connections.length - 1): void {
    this.connection(connectionIndex).params.callbacks.onOpen?.();
  }

  error(error: unknown, connectionIndex = this.connections.length - 1): void {
    this.connection(connectionIndex).params.callbacks.onError?.(error);
  }

  closeFromProvider(event?: unknown, connectionIndex = this.connections.length - 1): void {
    this.connection(connectionIndex).params.callbacks.onClose?.(event);
  }
}

class RecordingLiveSession implements LiveModelSession {
  readonly toolResponses = new RecordQueue<{ call: LiveToolCall; response: Record<string, unknown> } & LiveToolResponseOptions>();
  readonly notifications = new RecordQueue<LiveTaskNotification>();
  readonly notificationCalls: LiveTaskNotification[] = [];
  readonly textInputs: string[] = [];
  readonly audioInputs: LiveModelAudio[] = [];
  readonly cancelCalls: Array<{ reason?: string; truncate?: unknown }> = [];
  readonly streamingRestarts: boolean[] = [];
  closeCalls = 0;
  resumePoint?: LiveModelResumePoint;
  textBehavior?: (text: string) => Promise<void>;
  notificationBehavior?: (notification: LiveTaskNotification) => Promise<void>;
  toolResponseBehavior?: (options?: LiveToolResponseOptions) => Promise<void> | undefined;
  closeBehavior?: () => Promise<void>;

  constructor(readonly params: LiveModelConnectParams) {}

  async sendRealtimeAudio(audio: LiveModelAudio): Promise<void> {
    this.audioInputs.push(structuredClone(audio));
  }

  async sendText(text: string): Promise<void> {
    this.textInputs.push(text);
    await this.textBehavior?.(text);
  }

  async sendAudioStreamEnd(): Promise<boolean> {
    return false;
  }

  async cancelResponse(reason?: string, truncate?: any): Promise<boolean> {
    this.cancelCalls.push({ ...(reason ? { reason } : {}), ...(truncate ? { truncate: structuredClone(truncate) } : {}) });
    return true;
  }

  async restartStreamingSession(replayRecentAudio: boolean): Promise<void> {
    this.streamingRestarts.push(replayRecentAudio);
  }

  async sendToolResponse(call: LiveToolCall, response: Record<string, unknown>, options?: LiveToolResponseOptions): Promise<void | "silent"> {
    this.toolResponses.push({ call: structuredClone(call), response: structuredClone(response), ...options });
    await this.toolResponseBehavior?.(options);
  }

  async sendTaskNotification(notification: LiveTaskNotification): Promise<void> {
    this.notificationCalls.push(structuredClone(notification));
    await this.notificationBehavior?.(structuredClone(notification));
    this.notifications.push(structuredClone(notification));
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    await this.closeBehavior?.();
  }

  getResumePoint(): LiveModelResumePoint | undefined {
    return this.resumePoint;
  }
}

class FailingConnectAdapter implements LiveModelAdapter {
  constructor(private readonly message: string) {}

  async connect(_params: LiveModelConnectParams): Promise<LiveModelSession> {
    throw new Error(this.message);
  }
}

class DualFailConnectAdapter implements LiveModelAdapter {
  constructor(private readonly message: string) {}

  async connect(params: LiveModelConnectParams): Promise<LiveModelSession> {
    params.callbacks.onError?.(new Error(this.message));
    throw new Error(this.message);
  }
}

class NeverConnectAdapter implements LiveModelAdapter {
  async connect(_params: LiveModelConnectParams): Promise<LiveModelSession> {
    return new Promise<never>(() => undefined);
  }
}

class RecordQueue<T> {
  readonly items: T[] = [];
  private readonly pending: T[] = [];
  private readonly waiters: Array<{
    predicate: (value: T) => boolean;
    resolve: (value: T) => void;
    timeout: ReturnType<typeof setTimeout>;
  }> = [];

  push(value: T): void {
    this.items.push(value);
    const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(value));
    if (waiterIndex >= 0) {
      const [waiter] = this.waiters.splice(waiterIndex, 1);
      clearTimeout(waiter!.timeout);
      waiter!.resolve(value);
    } else {
      this.pending.push(value);
    }
  }

  wait(predicate: (value: T) => boolean = () => true, timeoutMs = 2_000): Promise<T> {
    const index = this.pending.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.pending.splice(index, 1)[0]!);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timeout: setTimeout(() => {
          const waiterIndex = this.waiters.indexOf(waiter);
          if (waiterIndex >= 0) this.waiters.splice(waiterIndex, 1);
          reject(new Error("Timed out waiting for recorded value."));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }
}

async function submitVoiceTask(provider: RecordingLiveAdapter, message: string, voiceDelivery?: string): Promise<string> {
  const call = backgroundTaskCall(message.replaceAll(" ", "_"), message);
  if (voiceDelivery) call.args.voice_delivery = voiceDelivery;
  provider.emit({ type: "tool_call", call });
  const receipt = await provider.latest.toolResponses.wait((entry) => entry.call.id === call.id);
  expect(receipt.response.ok).toBe(true);
  return String(receipt.response.task_id);
}

function conversationCall(id: string, message: string): LiveToolCall {
  return { id, name: "continue_hermes_conversation", args: { message } };
}

async function callVoiceTool(
  provider: RecordingLiveAdapter, id: string, name: LiveToolCall["name"], args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  provider.emit({ type: "tool_call", call: { id, name, args } });
  return (await provider.latest.toolResponses.wait((entry) => entry.call.id === id)).response;
}

async function startStreamingAgentTest() {
  const config = testConfig();
  config.realtime.provider = "gemini";
  config.sunny = { promptMode: "original", agentTurn: "hidden", agentTurnDelivery: "streaming" };
  const hermes = new PilotHermesHarness();
  const provider = new RecordingLiveAdapter();
  const server = await startTestServer({ config, hermes, provider });
  const client = await readyClient(server.url, { protocolVersion: 6 });
  return { hermes, provider, client };
}

function emitGeminiSpeech(provider: RecordingLiveAdapter, milliseconds = 10): void {
  provider.emit({ type: "response", status: "started" });
  provider.emit({
    type: "audio",
    audio: { data: Buffer.alloc(48 * milliseconds).toString("base64"), mimeType: "audio/pcm;rate=24000" },
  });
  provider.emit({ type: "response", status: "completed" });
}

function emitGeminiUserTurn(provider: RecordingLiveAdapter): void {
  provider.emit({ type: "conversation_input_started" });
  provider.emit({ type: "conversation_input_stopped" });
}

class HermesHarness implements HermesRunsPort {
  readonly baseUrl = "http://127.0.0.1:8642";
  readonly startCalls: StartRunParams[] = [];
  readonly getCalls: string[] = [];
  readonly streamCalls: string[] = [];
  readonly stopCalls: string[] = [];
  readonly historyCalls: string[] = [];
  readonly chatCalls: Array<{ sessionId: string; message: string; instructions?: string }> = [];
  readonly sessions = new Map<string, HermesSessionSummary>();
  readonly approvalCalls: Array<{
    runId: string;
    choice: ApprovalChoice;
    options?: { approvalId?: string; resolveAll?: boolean; signal?: AbortSignal; sessionKey?: string };
  }> = [];
  assertRunsCalls = 0;
  assertError?: Error;
  startBehavior?: (params: StartRunParams, signal?: AbortSignal) => Promise<StartRunResult>;
  stopBehavior?: (runId: string) => Promise<{ run_id: string; status: "stopping" }>;
  historyBehavior?: (sessionId: string) => Promise<HermesSessionHistory>;
  chatBehavior?: (sessionId: string, message: string) => Promise<HermesSessionChatResult>;
  private runCounter = 0;
  private readonly snapshots = new Map<string, HermesRunSnapshot>();
  private readonly streams = new Map<string, HermesEventQueue>();

  async health(): Promise<Record<string, unknown>> {
    return { status: "ok" };
  }

  async capabilities(): Promise<HermesCapabilities> {
    return this.supportedCapabilities();
  }

  async assertRunsSupported(): Promise<HermesCapabilities> {
    this.assertRunsCalls += 1;
    if (this.assertError) throw this.assertError;
    return this.supportedCapabilities();
  }

  async assertSessionsSupported(): Promise<HermesCapabilities> {
    return this.supportedCapabilities();
  }

  async listSessions(): Promise<HermesSessionSummary[]> {
    return [...this.sessions.values()].map((session) => structuredClone(session));
  }

  async createSession(options?: { title?: string }): Promise<HermesSessionSummary> {
    const session = { id: `session_${this.sessions.size + 1}`, ...(options?.title ? { title: options.title } : {}) };
    this.sessions.set(session.id, session);
    return structuredClone(session);
  }

  async getSession(sessionId: string): Promise<HermesSessionSummary> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Hermes session was not found.");
    return structuredClone(session);
  }

  async getSessionHistory(sessionId: string): Promise<HermesSessionHistory> {
    this.historyCalls.push(sessionId);
    return this.historyBehavior?.(sessionId) ?? { sessionId, messages: [] };
  }

  async chatSession(sessionId: string, message: string, options?: { instructions?: string }): Promise<HermesSessionChatResult> {
    this.chatCalls.push({ sessionId, message, instructions: options?.instructions });
    return this.chatBehavior?.(sessionId, message) ?? { sessionId, content: "Hermes answer" };
  }

  async startRun(params: StartRunParams, signal?: AbortSignal): Promise<StartRunResult> {
    this.startCalls.push(structuredClone(params));
    const result = this.startBehavior
      ? await this.startBehavior(params, signal)
      : { runId: `run_${++this.runCounter}`, status: "queued" };
    this.stream(result.runId);
    if (!this.snapshots.has(result.runId)) {
      this.snapshots.set(result.runId, { object: "hermes.run", run_id: result.runId, status: "running" });
    }
    return result;
  }

  async getRun(runId: string): Promise<HermesRunSnapshot> {
    this.getCalls.push(runId);
    return structuredClone(this.snapshots.get(runId)
      ?? { object: "hermes.run", run_id: runId, status: "running" });
  }

  async stopRun(runId: string, _options?: AbortSignal | HermesRequestOptions): Promise<{ run_id: string; status: "stopping" }> {
    this.stopCalls.push(runId);
    const result = this.stopBehavior
      ? await this.stopBehavior(runId)
      : { run_id: runId, status: "stopping" as const };
    this.snapshots.set(runId, { object: "hermes.run", run_id: runId, status: "stopping" });
    return result;
  }

  async submitApproval(
    runId: string,
    choice: ApprovalChoice,
    options?: { approvalId?: string; resolveAll?: boolean; signal?: AbortSignal; sessionKey?: string },
  ): Promise<ApprovalResult> {
    this.approvalCalls.push({ runId, choice, options });
    return { run_id: runId, choice, resolved: 1 };
  }

  streamRunEvents(runId: string, options?: AbortSignal | HermesRequestOptions): AsyncGenerator<HermesRunEvent> {
    this.streamCalls.push(runId);
    return this.stream(runId).iterate(requestSignal(options));
  }

  runIdForInput(input: string): string {
    const index = this.startCalls.findIndex((params) => params.input === input);
    if (index < 0) throw new Error(`Hermes did not receive input: ${input}`);
    return `run_${index + 1}`;
  }

  pushEvent(runId: string, event: HermesRunEvent): void {
    this.stream(runId).push(event);
  }

  complete(runId: string, output: string): void {
    const snapshot: HermesRunSnapshot = {
      object: "hermes.run",
      run_id: runId,
      status: "completed",
      output,
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    };
    this.snapshots.set(runId, snapshot);
    this.pushEvent(runId, {
      event: "run.completed",
      run_id: runId,
      output,
      usage: { ...snapshot.usage },
    });
  }

  cancel(runId: string): void {
    this.snapshots.set(runId, { object: "hermes.run", run_id: runId, status: "cancelled" });
    this.pushEvent(runId, { event: "run.cancelled", run_id: runId });
  }

  private supportedCapabilities(): HermesCapabilities {
    return {
      model: "hermes-agent",
      features: {
        run_submission: true,
        run_status: true,
        run_events_sse: true,
        run_stop: true,
        run_approval_response: true,
        run_approval_response_by_id: false,
      },
    };
  }

  private stream(runId: string): HermesEventQueue {
    const current = this.streams.get(runId);
    if (current) return current;
    const created = new HermesEventQueue();
    this.streams.set(runId, created);
    return created;
  }
}

class PilotHermesHarness extends HermesHarness {
  readonly hiddenCalls: string[] = [];
  readonly agentCalls: Array<{ sessionId: string; message: string; options: HermesSessionChatStreamOptions }> = [];
  agentBehavior?: (message: string) => Promise<HermesSessionChatResult>;

  override async assertRunsSupported(): Promise<HermesCapabilities> {
    const capabilities = await super.assertRunsSupported();
    return { ...capabilities, features: { ...capabilities.features, session_chat_streaming: true } };
  }

  async hideSession(sessionId: string): Promise<void> {
    this.hiddenCalls.push(sessionId);
  }

  async streamChatSession(
    sessionId: string, message: string, options: HermesSessionChatStreamOptions,
  ): Promise<HermesSessionChatResult> {
    this.agentCalls.push({ sessionId, message, options });
    const result = await (this.agentBehavior?.(message) ?? { sessionId, content: "Final answer." });
    await options.onSessionResolved(result.sessionId);
    return result;
  }
}

class HermesEventQueue {
  private readonly values: HermesRunEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<HermesRunEvent>) => void> = [];

  push(event: HermesRunEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else this.values.push(event);
  }

  async *iterate(signal?: AbortSignal): AsyncGenerator<HermesRunEvent> {
    while (!signal?.aborted) {
      const next = await this.next(signal);
      if (next.done) return;
      yield next.value;
    }
  }

  private next(signal?: AbortSignal): Promise<IteratorResult<HermesRunEvent>> {
    const value = this.values.shift();
    if (value) return Promise.resolve({ done: false, value });
    if (signal?.aborted) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => {
      const finish = (result: IteratorResult<HermesRunEvent>) => {
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => {
        const index = this.waiters.indexOf(finish);
        if (index >= 0) this.waiters.splice(index, 1);
        finish({ done: true, value: undefined });
      };
      this.waiters.push(finish);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
}

function requestSignal(options?: AbortSignal | HermesRequestOptions): AbortSignal | undefined {
  return options instanceof AbortSignal ? options : options?.signal;
}

function toWebSocketUrl(url: string): string {
  const parsed = new URL(url);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  parsed.pathname = "/v1/live";
  return parsed.toString();
}

async function waitForOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for WebSocket open.")), 2_000);
    socket.once("open", () => {
      clearTimeout(timeout);
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function expectUpgradeRejected(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for rejected WebSocket upgrade.")), 2_000);
    socket.once("unexpected-response", (_request, response) => {
      clearTimeout(timeout);
      resolve(response.statusCode ?? 0);
      socket.terminate();
    });
    socket.once("open", () => {
      clearTimeout(timeout);
      socket.terminate();
      reject(new Error("WebSocket unexpectedly opened."));
    });
    socket.once("error", () => undefined);
  });
}

async function waitForStoredTask(stateFile: string, taskId: string, status: string): Promise<void> {
  await waitUntil(() => storedTask(stateFile, taskId)?.status === status);
}

function storedTask(stateFile: string, taskId: string): JsonMessage | undefined {
  if (!existsSync(stateFile)) return undefined;
  try {
    const document = JSON.parse(readFileSync(stateFile, "utf8")) as { tasks?: JsonMessage[] };
    return document.tasks?.find((task) => task.taskId === taskId);
  } catch {
    return undefined;
  }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(5);
  }
  throw new Error("Timed out waiting for test condition.");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function deferred<T>(): {
  promise: Promise<T>;
  settled: boolean;
  resolve(value?: T): void;
  reject(error: unknown): void;
} {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const result = {
    promise: new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    }),
    settled: false,
    resolve(value?: T) {
      result.settled = true;
      resolvePromise(value as T);
    },
    reject(error: unknown) {
      result.settled = true;
      rejectPromise(error);
    },
  };
  return result;
}
