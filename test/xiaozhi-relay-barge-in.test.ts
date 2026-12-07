import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const activation = { playbackInteraction: 1 };
let sources: { app: string; provider: string };

beforeAll(() => {
  const directory = mkdtempSync(join(tmpdir(), "sunny-relay-"));
  try {
    mkdirSync(join(directory, "providers"));
    for (const file of ["app.js", "providers/hermes-live.js"]) {
      writeFileSync(join(directory, file), gunzipSync(readFileSync(join(root, "test/fixtures/xiaozhi-relay", `${file}.gz`))));
    }
    const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
    expect(git("hash-object", "app.js", "providers/hermes-live.js").split(/\r?\n/u)).toEqual([
      "77ea2454b886b19be5b69c1a0bb8f64f8593bbee", "eaa747f7c98f17e13f8f104b74e55480cb6e1575",
    ]);
    for (const patch of [
      "xiaozhi-audio-ducking.patch", "xiaozhi-audio-ducking-lifecycle.patch",
      "xiaozhi-audio-ducking-drain-timeout.patch", "xiaozhi-barge-in.patch",
    ]) {
      git("apply", "--check", join(root, patch));
      git("apply", join(root, patch));
    }
    sources = {
      app: readFileSync(join(directory, "app.js"), "utf8"),
      provider: readFileSync(join(directory, "providers/hermes-live.js"), "utf8"),
    };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

afterEach(() => vi.useRealTimers());

describe("Xiaozhi assembled relay", () => {
  it("discards queued Opus, unencoded PCM and delayed encoder callbacks on successive cuts", async () => {
    const { device, gateway, encoders, microphone } = await openRelay();
    const first = encoders[0]!;
    gateway.receive({ type: "response.started", playbackGeneration: 1, ...activation });
    gateway.receive(media(1, 21));
    gateway.receive(media(1, 22));
    gateway.receive(media(1, 23, 100)); // Sub-frame PCM must not be padded after abort.
    gateway.receive({ type: "transcript.delta", speaker: "assistant", text: "Old text.", playbackGeneration: 1 });
    first.flushOne();
    device.receive({ type: "abort", reason: "wake_word_detected" });
    expect(first.destroyed).toBe(true);
    first.flushOne(); // Simulates a callback already scheduled when the encoder was retired.
    gateway.receive({ type: "response.completed", playbackGeneration: 1, ...activation });
    gateway.receive(media(1, 24));
    vi.advanceTimersByTime(180);
    expect(device.audio).toEqual([]);
    expect(device.messages.some(({ state }) => state === "sentence_start")).toBe(false);
    expect(gateway.messages.filter(({ type }) => type === "response.cancel").at(-1)).toMatchObject({ playbackGeneration: 1 });

    device.emit("message", Buffer.from([8]), true);
    expect(microphone.destroyed).toBe(false);
    expect(gateway.messages.at(-1)).toMatchObject({ type: "audio.input", data: "CA==" });

    gateway.receive({ type: "response.started", playbackGeneration: 2, playbackInteraction: 2 });
    gateway.receive(media(2, 31, 100));
    gateway.receive({ type: "response.completed", playbackGeneration: 1, ...activation });
    gateway.receive({ type: "response.cancelled", playbackGeneration: 1 });
    gateway.receive({ type: "response.failed", playbackGeneration: 1 });
    gateway.receive({ type: "transcript.delta", speaker: "assistant", text: "Late text.", playbackGeneration: 1 });
    expect(encoders).toHaveLength(2);
    expect(encoders[1]!.pending).toHaveLength(0);
    gateway.receive(media(2, 31, 2_780));
    gateway.receive({ type: "response.cancelled", playbackGeneration: 2 });
    expect(encoders[1]!.destroyed).toBe(true);
    encoders[1]!.flushOne();

    gateway.receive({ type: "response.started", playbackGeneration: 3, playbackInteraction: 2 });
    gateway.receive(media(3, 41));
    gateway.receive({ type: "response.completed", playbackGeneration: 2, playbackInteraction: 2 });
    gateway.receive({ type: "response.completed", playbackGeneration: 3, playbackInteraction: 2 });
    encoders[2]!.flushOne();
    vi.advanceTimersByTime(120);
    expect(device.audio).toEqual([41]);
    expect(gateway.messages.filter(({ event }) => event?.kind === "output_drained")).toEqual([
      { type: "voice.lifecycle", interaction: 2, event: { kind: "output_drained", generation: 3 } },
    ]);
  });

  it("keeps unscoped device abort fenced until its exact gateway acknowledgement", async () => {
    const { device, gateway, encoders } = await openRelay();
    device.receive({ type: "abort" }); // No response from the old turn has reached the device yet.
    const request = gateway.messages.filter(({ type }) => type === "response.cancel").at(-1)!;
    expect(request.playbackGeneration).toBeUndefined();
    gateway.receive({ type: "response.started", playbackGeneration: 1, ...activation });
    gateway.receive({ type: "response.cancelled", requestId: "unrelated" });
    gateway.receive(media(1, 51));
    expect(encoders[1]!.pending).toHaveLength(0);
    gateway.receive({ type: "response.cancelled", requestId: request.id });
    gateway.receive({ type: "response.started", playbackGeneration: 2, ...activation });
    gateway.receive(media(2, 52));
    expect(encoders[1]!.pending).toHaveLength(1);
  });

  it("retains normal tts:stop semantics and never reports a drain after a transport timeout", async () => {
    const { device, gateway, encoders } = await openRelay();
    device.bufferedAmount = 1;
    gateway.receive({ type: "response.started", playbackGeneration: 1, ...activation });
    gateway.receive(media(1, 61));
    gateway.receive({ type: "response.completed", playbackGeneration: 1, ...activation });
    encoders[0]!.flushOne();
    vi.advanceTimersByTime(4_900);
    expect(device.audio).toEqual([61]);
    expect(device.messages.some(({ state }) => state === "stop")).toBe(false);
    vi.advanceTimersByTime(250);
    expect(device.messages.filter(({ state }) => state === "stop")).toHaveLength(1);
    expect(device.messages.some(({ type }) => type === "abort")).toBe(false);
    expect(gateway.messages.some(({ event }) => event?.kind === "output_drained")).toBe(false);
    expect(encoders[0]!.destroyed).toBe(false);
  });
});

function media(playbackGeneration: number, sample: number, bytes = 2_880) {
  return { type: "audio.output", playbackGeneration, data: Buffer.alloc(bytes, sample).toString("base64") };
}

type Frame = {
  type: string; state?: string; playbackGeneration?: number; id?: string;
  event?: { kind: string; generation?: number };
};

class FixtureSocket extends EventEmitter {
  static readonly OPEN = 1;
  readonly readyState = FixtureSocket.OPEN;
  readonly messages: Frame[] = [];
  readonly audio: number[] = [];
  bufferedAmount = 0;

  send(message: string | Buffer) {
    if (Buffer.isBuffer(message)) this.audio.push(message[0]!);
    else this.messages.push(JSON.parse(message) as Frame);
  }

  receive(message: object) {
    this.emit("message", JSON.stringify(message), false);
  }
}

class FixtureEncoder extends EventEmitter {
  readonly pending: Buffer[] = [];
  destroyed = false;
  get writableLength() { return this.pending.length; }
  write(pcm: Buffer) { this.pending.push(pcm); }
  destroy() { this.destroyed = true; }
  flushOne() {
    const pcm = this.pending.shift();
    if (pcm) this.emit("data", pcm.subarray(0, 1));
  }
}

async function openRelay() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const encoders: FixtureEncoder[] = [];
  const microphone = new FixtureEncoder();
  microphone.write = (pcm) => { microphone.emit("data", pcm); };
  let gateway!: FixtureSocket;
  class GatewaySocket extends FixtureSocket {
    constructor() {
      super();
      gateway = this;
    }
  }
  const module: { exports?: unknown } = {};
  runInNewContext(sources.provider, {
    module, Buffer, URL, process: { env: {} }, performance, setTimeout, clearTimeout,
    require(name: string) {
      if (name === "./base") return class extends EventEmitter {
        constructor(readonly config: object) { super(); }
      };
      if (name === "ws") return GatewaySocket;
      if (name === "node:crypto") return { randomUUID };
      throw new Error(`Unexpected relay import ${name}`);
    },
  });
  const device = new FixtureSocket();
  const relayServer = new EventEmitter();
  // Execute the actual connection handler without booting the unrelated HTTP/MCP server.
  const start = sources.app.indexOf("wssXiaozhi.on('connection'");
  const end = sources.app.indexOf("\nserver.listen(", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const log = () => undefined;
  runInNewContext(sources.app.slice(start, end), {
    wssXiaozhi: relayServer, crypto: { randomUUID }, URL, performance, process,
    logger: { info: log, warn: log, debug: log, error: log },
    devices: { fixture: { token: "fixture", llm_backend: "hermes_live", output_transcription: true } },
    WebSocket: FixtureSocket, providersConfig: [{ id: "hermes_live" }], BUILTIN_MCP_ID: "unused",
    mcpClients: new Map(), mcpCallbacks: new Map(), HermesLiveProvider: module.exports,
    prism: { opus: {
      Decoder: function () { return microphone; },
      Encoder: function () {
        const encoder = new FixtureEncoder();
        encoders.push(encoder);
        return encoder;
      },
    } },
    setInterval, clearInterval,
  });
  relayServer.emit("connection", device, { url: "/", headers: {
    host: "localhost", authorization: "Bearer fixture", "device-id": "fixture",
  } });
  device.receive({ type: "hello" });
  gateway.emit("upgrade", { headers: {
    "x-hermes-live-voice-lifecycle": "1", "x-hermes-live-response-fencing": "1",
  } });
  gateway.emit("open");
  device.receive({ type: "listen", state: "start", mode: "realtime" });
  gateway.receive({ type: "session.ready", protocolVersion: 6, realtime: { audio: {
    input: { enabled: true, mimeType: "audio/pcm;rate=16000" },
    output: { enabled: true, mimeType: "audio/pcm;rate=24000" }, turnDetection: "provider",
  } } });
  await new Promise<void>((resolve) => process.nextTick(resolve));
  return { device, gateway, encoders, microphone };
}
