import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { AudioDuckingController } from "../src/application/live-gateway/audio-ducking-controller.js";
import type { PlayerVolumePort, PlayerVolumeSnapshot } from "../src/application/live-gateway/ports/player-volume.port.js";
import type { VoiceLifecycleMessage } from "../src/domain/protocol/voice-lifecycle.js";

const music = { url: "http://localhost/mcp", timeoutMs: 100 };
const settings = { music, players: { room_a: "a", room_b: "b", room_c: "a" }, volumePercent: 25, idleMs: 2_000, timeoutMs: 120_000 };
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const playbackAndIdleMs = 2_500;

function activate(deviceId = "room_a", interaction = 1): VoiceLifecycleMessage {
  return { type: "voice.lifecycle", interaction, event: { kind: "activated", deviceId, source: "detect" } };
}

function drain(generation: number, interaction = 1): VoiceLifecycleMessage {
  return { type: "voice.lifecycle", interaction, event: { kind: "output_drained", generation } };
}

class PlayerFixture implements PlayerVolumePort {
  readonly players = new Map<string, PlayerVolumeSnapshot>([
    ["a", { id: "a", state: "playing", volume: 60 }],
    ["b", { id: "b", state: "playing", volume: 40 }],
  ]);
  readonly writes: [string, number][] = [];
  readonly reads: string[] = [];
  isOffline = false;
  hasLostReceipt = false;
  hasDroppedWrite = false;
  beforeRead?: Promise<void>;
  beforeWrite?: Promise<void>;
  afterWrite?: Promise<void>;
  hasDelayedFeedback = false;

  async withPlayerVolume(playerId: string, operation: Parameters<PlayerVolumePort["withPlayerVolume"]>[1]): Promise<void> {
    this.reads.push(playerId);
    await this.beforeRead;
    if (this.isOffline) throw new Error("offline");
    const player = this.players.get(playerId);
    await operation(player && { ...player }, async (level, beforeSend) => {
      await this.beforeWrite;
      beforeSend();
      this.writes.push([playerId, level]);
      if (player && !this.hasDelayedFeedback && !this.hasDroppedWrite) player.volume = level;
      await this.afterWrite;
      if (this.hasLostReceipt || this.hasDroppedWrite) throw new Error("unknown outcome");
    });
  }
}

describe("audio ducking configuration", () => {
  it("is opt-in and does not require direct voice tools", () => {
    const env = {
      HERMES_LIVE_PROVIDER: "gemini",
      MUSIC_ASSISTANT_MCP_URL: music.url,
      AUDIO_DUCKING_PLAYERS: '{"02:00:00:00:00:02":"speaker_a"}',
    };
    expect(loadConfig(env).audioDucking).toBeUndefined();
    const enabled = { ...env, AUDIO_DUCKING_ENABLED: "true" };
    expect(loadConfig(enabled)).toMatchObject({
      audioDucking: { players: { "02:00:00:00:00:02": "speaker_a" }, volumePercent: 25, idleMs: 2_000, timeoutMs: 120_000 },
    });
    expect(loadConfig(enabled).directMusic).toBeUndefined();
    expect(loadConfig({ ...enabled, AUDIO_DUCKING_PLAYERS: '"speaker_a"' }).audioDucking).toBeUndefined();
    expect(loadConfig({ ...enabled, AUDIO_DUCKING_PLAYERS: '{"a":"speaker a"}' }).audioDucking).toBeUndefined();
    expect(loadConfig({ ...enabled, MUSIC_ASSISTANT_MCP_URL: "" }).audioDucking).toBeUndefined();
  });
});

describe("audio ducking", () => {
  let players: PlayerFixture;
  let controller: AudioDuckingController;

  beforeEach(() => {
    vi.useFakeTimers();
    players = new PlayerFixture();
    controller = new AudioDuckingController(settings, players, logger);
  });
  afterEach(async () => {
    await controller.close();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("never chooses an unbound device's player, or an inactive, quiet or unknown player", async () => {
    const session = controller.createSession("unbound");
    session.accept(activate("unmapped"));
    expect(players.reads).toEqual([]);
    for (const snapshot of [
      { id: "a", state: "idle", volume: 60 },
      { id: "a", state: "playing", volume: 0 },
      { id: "a", state: "playing", volume: 60, powered: false },
      { id: "a", state: "playing", volume: 60, muted: true },
      { id: "a", state: "playing", volume: 60, isGroup: true },
      { id: "a", state: "playing" },
      { id: "a", volume: 60 },
    ]) {
      players.players.set("a", snapshot);
      const active = controller.createSession("inactive-a");
      active.accept(activate());
      await vi.advanceTimersByTimeAsync(0);
      await active.close();
    }
    expect(players.reads).toEqual(Array(7).fill("a"));
    expect(players.writes).toEqual([]);
  });

  it("waits for the matching relay drain and then the estimated playout and follow-up window", async () => {
    const session = controller.createSession("one-question");
    session.accept(activate());
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const generation = session.beginResponse();
    session.observeOutput(300);
    session.completeResponse();
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15]]);
    session.accept(drain(generation));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs - 1);
    expect(players.writes).toEqual([["a", 15]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("stays ducked for follow-ups, barge-in and delayed drains of previous responses", async () => {
    const session = controller.createSession("conversation");
    session.accept(activate());
    const first = session.beginResponse();
    session.completeResponse();
    session.accept(drain(first));
    await vi.advanceTimersByTimeAsync(1_500);
    session.observeInput(true);
    const second = session.beginResponse();
    session.accept(drain(first));
    session.accept(activate("room_a", 2));
    session.cancelResponse(false); // Provider interrupted because a new utterance is in progress.
    expect(session.completeResponse()).toBeUndefined(); // Late provider completion after cancellation.
    session.accept(drain(second));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs * 2);
    expect(players.writes).toEqual([["a", 15]]);
    const final = session.beginResponse();
    session.observeOutput(300);
    session.completeResponse();
    session.accept(drain(final)); // The previous interaction cannot release the current one.
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15]]);
    session.accept(drain(final, 2));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("keeps legitimate long audio queued past the watchdog, and still times out a lost boundary", async () => {
    const session = controller.createSession("long-response");
    session.accept(activate());
    session.beginResponse();
    session.observeOutput(settings.timeoutMs + 10_000);
    await vi.advanceTimersByTimeAsync(settings.timeoutMs * 2);
    expect(players.writes).toEqual([["a", 15]]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    expect(logger.warn).toHaveBeenCalledWith("Audio ducking watchdog expired", expect.any(Object));
  });

  it.each(["silent", "failed", "ended"] as const)("releases after %s", async (boundary) => {
    const session = controller.createSession(boundary);
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    if (boundary === "silent") session.accept(drain(session.completeResponse()!));
    if (boundary === "failed") session.failResponse();
    if (boundary === "ended") session.accept({ type: "voice.lifecycle", interaction: 1, event: { kind: "ended" } });
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("releases a player only after its last owner, independently of other rooms", async () => {
    const first = controller.createSession("first");
    const second = controller.createSession("second");
    const otherRoom = controller.createSession("other");
    first.accept(activate());
    second.accept(activate("room_c"));
    otherRoom.accept(activate("room_b"));
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15], ["b", 10]]);
    await first.close();
    await otherRoom.close();
    expect(players.writes).toEqual([["a", 15], ["b", 10], ["b", 40]]);
    await second.close();
    expect(players.writes.at(-1)).toEqual(["a", 60]);
  });

  it("does not turn a quiet but positive volume into mute", async () => {
    players.players.get("a")!.volume = 2;
    const session = controller.createSession("quiet");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await session.close();
    expect(players.writes).toEqual([["a", 1], ["a", 2]]);
  });

  it.each([
    [{ volume: 35 }, [["a", 15]]],
    [{ muted: true }, [["a", 15]]],
    [{ powered: false }, [["a", 15]]],
    [{ state: "idle" }, [["a", 15], ["a", 60]]],
    [{ state: "paused" }, [["a", 15], ["a", 60]]],
  ])("does not override user changes or affect playback (%j)", async (change, expected) => {
    const session = controller.createSession("user-command");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    Object.assign(players.players.get("a")!, change);
    await session.close();
    expect(players.writes).toEqual(expected);
  });

  it("never writes after a pending read returns for an already released interaction", async () => {
    let read!: () => void;
    players.beforeRead = new Promise((resolve) => { read = resolve; });
    const session = controller.createSession("late-read");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const closed = session.close();
    read();
    await closed;
    expect(players.writes).toEqual([]);
  });

  it("fails safely if MA is offline and can handle the next interaction", async () => {
    const session = controller.createSession("offline");
    players.isOffline = true;
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await session.close();
    expect(players.writes).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith("Audio ducking MCP operation failed", { playerId: "a", operation: "duck" });
    players.isOffline = false;
    const next = controller.createSession("online");
    next.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await next.close();
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("finds music started externally late in a long active turn and stops checking on release", async () => {
    const speaker = players.players.get("a")!;
    speaker.state = "idle";
    const session = controller.createSession("long-turn-starts-with-music-off");
    session.accept(activate());
    session.beginResponse();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(players.writes).toEqual([]);
    speaker.state = "playing";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(players.writes).toEqual([["a", 15]]);
    await session.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    const reads = players.reads.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(players.reads).toHaveLength(reads);
  });

  it("checks a lost duck receipt and never repeats an unconfirmed restore", async () => {
    players.hasLostReceipt = true;
    const session = controller.createSession("unknown-outcome");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await session.close();
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(players.reads).toEqual(["a", "a", "a"]);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("cancels a restore superseded before its write", async () => {
    const first = controller.createSession("first");
    first.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    let write!: () => void;
    players.beforeWrite = new Promise((resolve) => { write = resolve; });
    const closed = first.close();
    await vi.advanceTimersByTimeAsync(0);
    const second = controller.createSession("second");
    second.accept(activate());
    write();
    await closed;
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15]]);
    await second.close();
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("does not apply the coefficient twice when MA still reports the old ducked level after restore", async () => {
    const session = controller.createSession("previous");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    let acknowledge!: () => void;
    players.afterWrite = new Promise((resolve) => { acknowledge = resolve; });
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(0);
    const next = controller.createSession("next");
    next.accept(activate());
    players.players.get("a")!.volume = 15; // Device feedback may lag the command receipt.
    acknowledge();
    await closing;
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    await next.close();
  });

  it("does not use a historical base for relative commands while restore feedback is ambiguous", async () => {
    const first = controller.createSession("first");
    first.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    players.hasDelayedFeedback = true;
    await first.close();
    const speaker = players.players.get("a")!;
    expect(speaker.volume).toBe(15);
    expect(controller.getUserLevel(speaker)).toBeUndefined();

    await vi.advanceTimersByTimeAsync(716);
    const next = controller.createSession("next");
    next.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    speaker.volume = 60;
    players.hasDelayedFeedback = false;
    await vi.advanceTimersByTimeAsync(250);
    await next.close();
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15], ["a", 60]]);
  });

  it("treats a different level after a restore as the new user level", async () => {
    const first = controller.createSession("first");
    first.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await first.close();
    players.players.get("a")!.volume = 44;
    const next = controller.createSession("next");
    next.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await next.close();
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    const later = controller.createSession("later");
    later.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await later.close();
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 11], ["a", 44]]);
  });

  it("does not issue a restore until a delayed duck is observed on a fresh read", async () => {
    const session = controller.createSession("delayed-duck");
    players.hasDelayedFeedback = true;
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(250);
    expect(players.writes).toEqual([["a", 15]]);
    players.players.get("a")!.volume = 15;
    players.hasDelayedFeedback = false;
    await vi.advanceTimersByTimeAsync(250);
    await closing;
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("waits for delayed duck and voice volume feedback before restoring the newest user level", async () => {
    const session = controller.createSession("delayed");
    const speaker = players.players.get("a")!;
    players.hasDelayedFeedback = true;
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getUserLevel(speaker)).toBe(60);
    speaker.volume = 15;
    await players.withPlayerVolume("a", async (player, setLevel) => controller.setUserLevel(player!, 40, setLevel));
    expect(controller.getUserLevel(speaker)).toBeUndefined();
    speaker.volume = 10;
    expect(controller.getUserLevel(speaker)).toBe(40);
    await players.withPlayerVolume("a", async (player, setLevel) => controller.setUserLevel(player!, 48, setLevel));
    expect(controller.getUserLevel(speaker)).toBeUndefined();
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15], ["a", 10], ["a", 12]]);
    speaker.volume = 12;
    players.hasDelayedFeedback = false;
    await vi.advanceTimersByTimeAsync(250);
    await closing;
    expect(players.writes).toEqual([["a", 15], ["a", 10], ["a", 12], ["a", 48]]);
  });

  it.each(["offline", "missing", "muted", "grouped", "powered_off"] as const)(
    "keeps the original level through %s during release", async (failure) => {
      const session = controller.createSession("temporarily-unavailable");
      session.accept(activate());
      await vi.advanceTimersByTimeAsync(0);
      const speaker = players.players.get("a")!;
      players.isOffline = failure === "offline";
      if (failure === "missing") players.players.delete("a");
      speaker.muted = failure === "muted";
      speaker.isGroupMember = failure === "grouped";
      speaker.powered = failure !== "powered_off";
      await session.close();
      expect(players.writes).toEqual([["a", 15]]);
      players.isOffline = speaker.muted = speaker.isGroupMember = false;
      speaker.powered = true;
      players.players.set("a", speaker);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    },
  );

  it.each([false, true])("restores a late duck after its feedback window (lost receipt: %s)", async (hasLostReceipt) => {
    players.hasDelayedFeedback = true;
    players.hasLostReceipt = hasLostReceipt;
    const session = controller.createSession("late-write");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await session.close();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(players.writes).toEqual([["a", 15]]);
    players.players.get("a")!.volume = 15;
    players.hasDelayedFeedback = players.hasLostReceipt = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("retains a lost restore without retrying it or treating its level as a new baseline", async () => {
    const session = controller.createSession("lost-restore");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    players.hasDroppedWrite = true;
    await session.close();
    players.hasDroppedWrite = false;
    await vi.advanceTimersByTimeAsync(15_000);
    const next = controller.createSession("next");
    next.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await next.close();
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    expect(controller.getUserLevel(players.players.get("a")!)).toBeUndefined();
  });

  it("does not restore the old base or re-duck a late write after a conflicting manual change", async () => {
    const speaker = players.players.get("a")!;
    players.hasDelayedFeedback = players.hasLostReceipt = true;
    const session = controller.createSession("late-write-with-manual-change");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await session.close();
    speaker.volume = 35;
    await vi.advanceTimersByTimeAsync(3_000);
    speaker.volume = 15; // Music Assistant ultimately applies the earlier write.
    players.hasDelayedFeedback = players.hasLostReceipt = false;
    await vi.advanceTimersByTimeAsync(15_000);
    const next = controller.createSession("next");
    next.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    await next.close();
    expect(players.writes).toEqual([["a", 15]]);
    expect(controller.getUserLevel(speaker)).toBeUndefined();
  });

  it("does not discard a terminal boundary on a late final user transcript", async () => {
    const session = controller.createSession("late-transcript");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const generation = session.beginResponse();
    session.observeOutput(300);
    session.completeResponse();
    session.observeInputTranscript(true);
    session.accept(drain(generation));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs + 300 - 1);
    session.observeInputTranscript(true);
    expect(players.writes).toEqual([["a", 15]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("releases after a cancelled response without treating its late completion as a new turn", async () => {
    const session = controller.createSession("cancel-without-speech");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    session.beginResponse();
    session.observeOutput(5_000);
    session.cancelResponse();
    expect(session.completeResponse()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("keeps the player binding after the watchdog releases volume and reacquires for a task notice", async () => {
    const session = controller.createSession("watchdog-then-notice");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(settings.timeoutMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    session.prepareNotification();
    await vi.advanceTimersByTimeAsync(0);
    const generation = session.beginResponse();
    session.observeOutput(1_000);
    session.completeResponse();
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15]]);
    session.accept(drain(generation));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15], ["a", 60]]);
  });

  it("releases an empty manual listen without ending the conversation", async () => {
    const session = controller.createSession("empty-manual-listen");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    session.observeInputEnd();
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    session.beginResponse();
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15]]);
    await session.close();
  });

  it("cancels imminent restoration on Gemini speech and holds through request processing and relay drain", async () => {
    const session = controller.createSession("follow-up-vad");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const first = session.beginResponse();
    session.completeResponse();
    session.accept(drain(first));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs - 1);
    session.observeSpeechActivity("ACTIVITY_START", 4_000);
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs * 2);
    expect(logger.debug).toHaveBeenCalledWith("Audio ducking cancelled pending restore",
      expect.objectContaining({ reason: "gemini_vad", remainingMs: 1 }));
    expect(players.writes).toEqual([["a", 15]]);
    session.observeSpeechActivity("ACTIVITY_END", 9_000);
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs * 2);
    expect(players.writes).toEqual([["a", 15]]);
    const next = session.beginResponse();
    session.observeOutput(300);
    session.completeResponse();
    session.accept(drain(first));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15]]);
    session.accept(drain(next));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("reacquires after idle and defers drain restoration during accepted speech", async () => {
    const session = controller.createSession("late-vad");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const first = session.beginResponse();
    session.completeResponse();
    session.accept(drain(first));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs + 50);
    session.observeSpeechActivity("ACTIVITY_END", 2_500); // Start for this utterance was missing.
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    session.observeSpeechActivity("ACTIVITY_START", 3_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15]]);
    expect(logger.debug).toHaveBeenCalledWith("Audio ducking speech activity",
      expect.objectContaining({ source: "gemini_vad", audioOffsetMs: 3_000, sinceIdleReleaseMs: 50 }));

    const next = session.beginResponse();
    expect(session.completeResponse()).toBe(next);
    session.accept(drain(next));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs * 2);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15]]);
    session.observeSpeechActivity("ACTIVITY_END", 6_000);
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15], ["a", 60]]);
  });

  it("accepts a silent turn boundary after new VAD reacquires a released player", async () => {
    const session = controller.createSession("new-silent-turn");
    session.accept(activate());
    session.completeSilentTool();
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    expect(session.completeResponse()).toBeUndefined();
    session.observeSpeechActivity("ACTIVITY_START");
    session.observeSpeechActivity("ACTIVITY_END");
    expect(session.completeResponse()).toEqual(expect.any(Number));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15], ["a", 60]]);
  });

  it("does not restore for cancellation of an earlier response during barge-in processing", async () => {
    const session = controller.createSession("vad-barge-in");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    session.beginResponse();
    session.observeSpeechActivity("ACTIVITY_START", 1_000);
    session.observeSpeechActivity("ACTIVITY_END", 1_500);
    session.cancelResponse();
    expect(session.completeResponse()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs * 2);
    expect(players.writes).toEqual([["a", 15]]);
    const next = session.beginResponse();
    session.completeResponse();
    session.accept(drain(next));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("falls back to transcripts without a VAD start and to the watchdog without a VAD end", async () => {
    const session = controller.createSession("vad-fallback");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const first = session.beginResponse();
    session.completeResponse();
    session.accept(drain(first));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    session.observeInputTranscript(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.debug).toHaveBeenCalledWith("Audio ducking acquired",
      expect.objectContaining({ reason: "transcript" }));
    session.observeSpeechActivity("ACTIVITY_START");
    const next = session.beginResponse();
    session.completeResponse();
    session.accept(drain(next));
    await vi.advanceTimersByTimeAsync(settings.timeoutMs - 1);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15], ["a", 60]]);
  });

  it("settles speech on microphone stop and ducks for an accepted start on reopened input", async () => {
    const session = controller.createSession("vad-stream-reopen");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    session.observeSpeechActivity("ACTIVITY_START", 9_000);
    session.observeInputEnd();
    const previous = session.beginResponse();
    session.completeResponse();
    session.accept(drain(previous));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    session.observeSpeechActivity("ACTIVITY_START", 200);
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15]]);
    await session.close();
  });

  it("uses the PCM estimate even when the relay sends the drain early", async () => {
    const session = controller.createSession("early-drain");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const generation = session.beginResponse();
    session.observeOutput(6_000);
    session.completeResponse();
    session.accept(drain(generation));
    await vi.advanceTimersByTimeAsync(6_000 + playbackAndIdleMs - 1);
    expect(players.writes).toEqual([["a", 15]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("bounds a missing drain without closing the listening connection", async () => {
    const session = controller.createSession("missing-drain");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    session.beginResponse();
    session.observeOutput(500);
    session.completeResponse();
    await vi.advanceTimersByTimeAsync(500 + 5_000 + playbackAndIdleMs - 1);
    expect(players.writes).toEqual([["a", 15]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
    session.observeSpeechActivity("ACTIVITY_START");
    await vi.advanceTimersByTimeAsync(0);
    expect(players.writes).toEqual([["a", 15], ["a", 60], ["a", 15]]);
    await session.close();
  });

  it("settles an in-progress response at a subsequent terminal boundary without new media", async () => {
    const session = controller.createSession("continued-response");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const generation = session.beginResponse();
    session.observeOutput(500);
    session.completeResponse(true);
    session.accept(drain(generation));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(players.writes).toEqual([["a", 15]]);
    expect(session.completeResponse()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("keeps a valid idle deadline when an old interim transcript arrives without new VAD", async () => {
    const session = controller.createSession("late-interim");
    session.accept(activate());
    await vi.advanceTimersByTimeAsync(0);
    const generation = session.beginResponse();
    session.completeResponse();
    session.accept(drain(generation));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs - 1);
    session.observeInputTranscript(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });

  it("does not carry a missing speech end into a new wake", async () => {
    const session = controller.createSession("wake-after-missing-end");
    session.accept(activate());
    session.observeSpeechActivity("ACTIVITY_START");
    session.accept(activate("room_a", 2));
    const generation = session.beginResponse();
    session.completeResponse();
    session.accept(drain(generation, 2));
    await vi.advanceTimersByTimeAsync(playbackAndIdleMs);
    expect(players.writes).toEqual([["a", 15], ["a", 60]]);
  });
});
