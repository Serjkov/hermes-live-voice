import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioDuckingController } from "../src/application/live-gateway/audio-ducking-controller.js";
import { FileDuckingJournal } from "../src/adapters/outbound/mcp/file-ducking-journal.js";
import { MusicAssistantAdapter } from "../src/adapters/outbound/mcp/music-assistant.adapter.js";
import { startMusicMcpFixture } from "./fixtures/music-assistant-mcp.js";

describe.each([false, true])("durable audio ducking (built-in MCP: %s)", (builtin) => {
  let directory: string;
  let fixture: Awaited<ReturnType<typeof startMusicMcpFixture>>;
  const instances: { controller: AudioDuckingController; adapter: MusicAssistantAdapter }[] = [];
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const volumeTool = builtin ? "set_volume" : "volume_volume_set";
  const signal = new AbortController().signal;
  const volumeWrites = () => fixture.calls.filter(({ name }) => name === volumeTool).map(({ args }) => args.level);

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "hlv-ducking-"));
    fixture = await startMusicMcpFixture({ builtin });
    Object.assign(fixture.catalog.players[0]!, { state: "playing", volume_level: 60 });
    vi.clearAllMocks();
  });

  afterEach(async () => {
    for (const { controller, adapter } of instances.splice(0)) {
      await controller.close();
      await adapter.close();
    }
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function createController(timeoutMs = 1_000) {
    const music = { url: fixture.url, timeoutMs };
    const adapter = new MusicAssistantAdapter(music);
    const journal = new FileDuckingJournal(join(directory, "tasks.json"), music.url);
    const controller = new AudioDuckingController({
      music, players: { room: "speaker_a" }, volumePercent: 25, idleMs: 100, timeoutMs: 120_000,
    }, adapter, logger, journal);
    instances.push({ controller, adapter });
    await controller.load();
    controller.recover();
    return { controller, adapter, voice: adapter.createSession(controller) };
  }

  function activate(controller: AudioDuckingController) {
    const session = controller.createSession("room");
    session.accept({ type: "voice.lifecycle", interaction: 1, event: { kind: "activated", deviceId: "room", source: "detect" } });
    return session;
  }

  it("writes the journal before the MCP mutation and reconciles after restart", async () => {
    const first = await createController();
    const journalAtWrites: unknown[] = [];
    fixture.inspectVolumeWrites(async () => {
      const [journalName] = await readdir(directory);
      journalAtWrites.push(JSON.parse(await readFile(join(directory, journalName!), "utf8")));
    });
    activate(first.controller);
    await vi.waitFor(() => expect(volumeWrites()).toEqual([15]));
    expect(journalAtWrites[0]).toMatchObject({
      players: [["speaker_a", { phase: "duck", user: 60, applied: 15 }]],
    });
    // Drop the transport without releasing the old controller's session. The
    // external player and on-disk journal outlive this simulated process death.
    await first.adapter.close();
    await createController();
    await vi.waitFor(() => expect(fixture.catalog.players[0]!.volume_level).toBe(60));
    expect(volumeWrites()).toEqual([15, 60]);
    expect(journalAtWrites[1]).toMatchObject({
      players: [["speaker_a", { phase: "restore", user: 60, applied: 15 }]],
    });
  });

  it("preserves a different manual level across restart", async () => {
    const first = await createController();
    activate(first.controller);
    await vi.waitFor(() => expect(volumeWrites()).toEqual([15]));
    fixture.catalog.players[0]!.volume_level = 35;
    await first.adapter.close();
    await createController();
    await vi.waitFor(() => expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking restore skipped", expect.objectContaining({ volume: 35, reason: "volume_changed" }),
    ));
    expect(volumeWrites()).toEqual([15]);
    expect(fixture.catalog.players[0]!.volume_level).toBe(35);
  });

  it("reconciles delayed execution after the POST timed out and the voice session closed", async () => {
    const { controller } = await createController(350);
    fixture.switches.deferVolumeWrite = true;
    fixture.switches.hangTool = volumeTool;
    const session = activate(controller);
    await vi.waitFor(() => expect(volumeWrites()).toEqual([15]));
    await session.close();
    expect(fixture.catalog.players[0]!.volume_level).toBe(60);
    fixture.switches.deferVolumeWrite = false;
    fixture.switches.hangTool = "";
    fixture.applyDelayedVolumeWrites();
    await vi.waitFor(() => expect(fixture.catalog.players[0]!.volume_level).toBe(60));
    expect(volumeWrites()).toEqual([15, 60]);
  });

  it("reconciles after an outage during release without accumulating attenuation on the next wake", async () => {
    const { controller } = await createController();
    const session = activate(controller);
    await vi.waitFor(() => expect(volumeWrites()).toEqual([15]));
    fixture.switches.offline = true;
    await session.close();
    expect(volumeWrites()).toEqual([15]);
    fixture.switches.offline = false;
    await vi.waitFor(() => expect(fixture.catalog.players[0]!.volume_level).toBe(60), { timeout: 2_500 });
    const next = activate(controller);
    await vi.waitFor(() => expect(fixture.catalog.players[0]!.volume_level).toBe(15));
    await next.close();
    expect(volumeWrites()).toEqual([15, 60, 15, 60]);
  });

  it("refuses a relative command on ambiguous restore feedback without delegating to Hermes", async () => {
    const { controller, voice } = await createController();
    const session = activate(controller);
    await vi.waitFor(() => expect(volumeWrites()).toEqual([15]));
    expect((await voice.execute("music_status", { player: "speaker_a" }, signal)).response).toMatchObject({
      volume: 15, user_volume: 60, temporary_volume: 15,
    });
    fixture.switches.deferVolumeWrite = true;
    await session.close();
    expect((await voice.execute("music_status", { player: "speaker_a" }, signal)).response).toMatchObject({
      volume: 15, temporary_volume: 15, volume_restore_unconfirmed: true,
    });
    const request = await voice.execute("music_volume", { player: "speaker_a", action: "down", level: 10 }, signal);
    expect(request.response).toMatchObject({ ok: false, code: "volume_unconfirmed" });
    expect(request.fallbackRequest).toBeUndefined();
    expect(volumeWrites()).toEqual([15, 60]);
    fixture.switches.offline = true;
    const offline = await voice.execute("music_volume", { player: "speaker_a", action: "down", level: 10 }, signal);
    expect(offline.response.ok).toBe(false);
    expect(offline.fallbackRequest).toBeUndefined();
    fixture.switches.offline = false;
    fixture.applyDelayedVolumeWrites();
    fixture.switches.deferVolumeWrite = false;
    await vi.waitFor(() => expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking restore feedback settled", expect.objectContaining({ matchesRestore: true }),
    ));
    fixture.catalog.players[0]!.volume_level = 15;
    const manual = await voice.execute("music_volume", { player: "speaker_a", action: "down", level: 10 }, signal);
    expect(manual.response).toMatchObject({ ok: true, volume: 5 });
    expect(fixture.catalog.players[0]!.volume_level).toBe(5);
  });

  it("does not duck a speaker added to a group after it was configured", async () => {
    const { controller } = await createController();
    const [speaker, leader] = fixture.catalog.players;
    if (builtin) Object.assign(leader, { is_group: true, group_members: [speaker.name] });
    else Object.assign(speaker, { synced_to: leader.player_id });
    const session = activate(controller);
    await vi.waitFor(() => expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking skipped", expect.objectContaining({ reason: "player_grouped" }),
    ));
    await session.close();
    expect(volumeWrites()).toEqual([]);
    expect(speaker.volume_level).toBe(60);
  });

  it("ducks music started during the turn, then restores it", async () => {
    fixture.catalog.players[0]!.state = "idle";
    const { controller, voice } = await createController();
    const session = activate(controller);
    await vi.waitFor(() => expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking skipped", expect.objectContaining({ reason: "player_not_playing" }),
    ));
    const result = await voice.execute("music_play", { player: "speaker_a", query: "Californication", artist: "Red Hot Chili Peppers" }, signal);
    expect(result.response).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(fixture.catalog.players[0]!.volume_level).toBe(15));
    await session.close();
    expect(volumeWrites()).toEqual([15, 60]);
  });
});
