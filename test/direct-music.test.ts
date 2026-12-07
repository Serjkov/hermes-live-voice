import { afterEach, describe, expect, it, vi } from "vitest";
import { MusicAssistantAdapter } from "../src/adapters/outbound/mcp/music-assistant.adapter.js";
import { buildGeminiLiveConnectConfig } from "../src/adapters/outbound/realtime/gemini-live.adapter.js";
import { DIRECT_MUSIC_TOOLS } from "../src/application/live-gateway/ports/direct-music.port.js";
import type { VoiceVolumePolicy } from "../src/application/live-gateway/ports/player-volume.port.js";
import { AudioDuckingController } from "../src/application/live-gateway/audio-ducking-controller.js";
import { loadConfig } from "../src/config.js";
import { startMusicMcpFixture } from "./fixtures/music-assistant-mcp.js";

const cleanup: Array<() => Promise<void>> = [];
const track = { query: "Californication", artist: "Red Hot Chili Peppers" };
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup(options: Parameters<typeof startMusicMcpFixture>[0] & {
  defaultPlayer?: string; timeoutMs?: number; yandexProvider?: string;
} = {}) {
  const fixture = await startMusicMcpFixture(options);
  cleanup.push(fixture.close);
  const adapter = new MusicAssistantAdapter({
    url: fixture.url, token: options.token, defaultPlayer: options.defaultPlayer,
    yandexProvider: options.yandexProvider, fallbackToHermes: true, timeoutMs: options.timeoutMs ?? 2_000,
  });
  cleanup.push(() => adapter.close());
  const voice = adapter.createSession();
  const signal = new AbortController().signal;
  return { fixture, adapter, signal, call: (tool: typeof DIRECT_MUSIC_TOOLS[number], args = {}) => voice.execute(tool, args, signal) };
}

function startDucking(adapter: MusicAssistantAdapter, url: string, playerId: string) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const controller = new AudioDuckingController({
    music: { url, timeoutMs: 2_000 },
    players: { test_device: playerId }, volumePercent: 25, idleMs: 2_000, timeoutMs: 120_000,
  }, adapter, logger);
  cleanup.push(() => controller.close());
  const session = controller.createSession("test-voice");
  session.accept({ type: "voice.lifecycle", interaction: 1, event: { kind: "activated", deviceId: "test_device", source: "detect" } });
  return { controller, session, logger };
}

function pauseUserVolume() {
  let start!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  const policy: VoiceVolumePolicy = {
    getUserLevel: (player) => player.volume,
    refresh() {},
    async setUserLevel(_player, level, setLevel) {
      start();
      await blocked;
      await setLevel(level, () => {});
    },
  };
  return { policy, started, unblock };
}

describe("Direct music configuration", () => {
  const env = {
    HERMES_LIVE_PROVIDER: "gemini", DIRECT_MCP_ENABLED: "true", DIRECT_MCP_MUSIC_ENABLED: "true",
    MUSIC_ASSISTANT_MCP_URL: "https://music.example/mcp/v1",
  };
  it("requires both switches, a usable URL and Gemini; keeps the optional configuration non-fatal", () => {
    expect(loadConfig({}).directMusic).toBeUndefined();
    expect(loadConfig(env).directMusic).toMatchObject({ timeoutMs: 5_000, fallbackToHermes: true, silentSuccess: false });
    expect(loadConfig({ ...env, DIRECT_MCP_MUSIC_SILENT_SUCCESS: "false" }).directMusic?.silentSuccess).toBe(false);
    expect(loadConfig({ ...env, DIRECT_MCP_MUSIC_SILENT_SUCCESS: "true" }).directMusic?.silentSuccess).toBe(true);
    expect(loadConfig({ ...env, DIRECT_MCP_ENABLED: "false" }).directMusic).toBeUndefined();
    expect(loadConfig({ ...env, DIRECT_MCP_MUSIC_ENABLED: "false" }).directMusic).toBeUndefined();
    expect(loadConfig({ ...env, MUSIC_ASSISTANT_MCP_URL: "" }).directMusic).toBeUndefined();
    expect(loadConfig({ ...env, MUSIC_ASSISTANT_MCP_URL: "https://user:password@music.example" }).directMusic).toBeUndefined();
    expect(loadConfig({ ...env, HERMES_LIVE_PROVIDER: "openai" }).directMusic).toBeUndefined();
    expect(loadConfig({ ...env, DIRECT_MCP_TIMEOUT_MS: "invalid" }).directMusic?.timeoutMs).toBe(5_000);
    expect(loadConfig({ ...env, DIRECT_MCP_FALLBACK_TO_HERMES: "false" }).directMusic?.fallbackToHermes).toBe(false);
  });

  it("registers exactly four compact musical declarations alongside Hermes only when requested", () => {
    const disabled = buildGeminiLiveConnectConfig("Sunny", ["start_background_task"], "Charon");
    const enabled = buildGeminiLiveConnectConfig("Sunny", ["start_background_task", ...DIRECT_MUSIC_TOOLS], "Charon");
    expect(disabled.tools?.[0]?.functionDeclarations.map((tool) => tool.name)).toEqual(["start_background_task"]);
    expect(enabled.tools?.[0]?.functionDeclarations.map((tool) => tool.name)).toEqual(["start_background_task", ...DIRECT_MUSIC_TOOLS]);
    expect(enabled.systemInstruction).toContain("Use music_*");
    expect(disabled.systemInstruction).not.toContain("Use music_*");
    const publishedMusicSchema = JSON.stringify(enabled.tools?.[0]?.functionDeclarations.slice(1));
    expect(publishedMusicSchema.length).toBeLessThan(3_500);
    expect(publishedMusicSchema).not.toMatch(/tools\/list|playback_play_media|unrelated_tool/);
  });
});

describe("Music Assistant over Streamable HTTP", () => {
  it.each([false, true])("guards a relative write across voice connections (lost MCP response: %s)", async (lostResponse) => {
    const { adapter, fixture, signal } = await setup({ defaultPlayer: "speaker_a", timeoutMs: 250 });
    const first = adapter.createSession();
    const request = { action: "up", level: 5 };
    const write = "volume_volume_set";
    if (lostResponse) fixture.switches.hangTool = write;
    expect((await first.execute("music_volume", request, signal, true)).response)
      .toMatchObject(lostResponse ? { code: "outcome_unknown" } : { confirmed: true });

    fixture.switches.hangTool = "";
    const second = adapter.createSession();
    expect(second.hasUnconfirmedMutation()).toBe(true);
    expect((await second.execute("music_volume", request, signal, true)).response)
      .toMatchObject({ code: "previous_command_unconfirmed" });
    expect(fixture.calls.filter(({ name }) => name === write)).toHaveLength(1);
    expect((await second.execute("music_status", {}, signal)).response)
      .toMatchObject({ previous_command_confirmed: true });
    expect((await second.execute("music_volume", request, signal)).response).toMatchObject({ confirmed: true });
    expect(fixture.calls.filter(({ name }) => name === write).map(({ args }) => args.level)).toEqual([50, 55]);
  });

  it("searches by exact title, prefers a visible library original, and plays it on the explicitly named speaker", async () => {
    const { call, fixture } = await setup({ token: "fixture-token", defaultPlayer: "speaker_a" });
    const result = await call("music_play", { ...track, player: "кухня", report_result: true });
    expect(result.response).toMatchObject({ ok: true, confirmed: true, player: "Кухня", track: "Californication", artist: "Red Hot Chili Peppers" });
    expect(fixture.queues.get("speaker_b")?.items[0]?.uri).toBe("library://track/original");
    expect(fixture.catalog.players[1]).toMatchObject({ state: "playing", current_item: "Californication" });
    expect(fixture.catalog.players[0]?.state).toBe("idle");
    expect(result.metrics).toMatchObject({ mcpCalls: expect.any(Number), playerMs: expect.any(Number), searchMs: expect.any(Number), commandMs: expect.any(Number) });
  });

  it("combines title and artist, honors the source, and plays karaoke only when requested", async () => {
    const { call, fixture } = await setup({ defaultPlayer: "Гостиная" });
    const args = { query: "Californication", artist: "Red Hot Chili Peppers", provider: "provider" };
    expect((await call("music_play", args)).response.ok).toBe(true);
    expect(fixture.calls).toContainEqual({ name: "library_search_tracks", args: {
      query: "Californication Red Hot Chili Peppers", limit: 25,
    } });
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe("provider://track/original");
    expect((await call("music_play", { ...args, version: "karaoke" })).response.ok).toBe(true);
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe("provider://track/karaoke");
    expect((await call("music_play", { ...args, artist: "Different Artist" })).response).toMatchObject({ ok: false, code: "not_found" });
  });

  it("uses explicit, remembered, device, then default and never learns a target from status", async () => {
    const { call, fixture, adapter, signal } = await setup({ defaultPlayer: "speaker_a" });
    expect((await call("music_control", { action: "pause", player: "speaker_b" })).response.player).toBe("Кухня");
    expect((await call("music_control", { action: "resume" })).response.player).toBe("Кухня");
    expect(fixture.catalog.players[1]?.state).toBe("playing");
    expect((await call("music_status", { player: "speaker_a" })).response.player).toBe("Гостиная");
    expect((await call("music_control", { action: "stop" })).response.player).toBe("Кухня");
    expect(fixture.catalog.players[1]?.state).toBe("idle");
    const second = adapter.createSession();
    fixture.catalog.players[1].state = "playing";
    expect((await second.execute("music_status", {}, signal)).response.player).toBe("Гостиная");
    second.setDevicePlayer("speaker_b");
    expect((await second.execute("music_control", { action: "pause" }, signal)).response.player).toBe("Кухня");
    expect(fixture.catalog.players[1]?.state).toBe("paused");
    expect(fixture.methods.filter((method) => method === "initialize")).toHaveLength(1);
  });

  it("does not pick an ambiguous speaker and refreshes the directory when a new one is named", async () => {
    const { call, fixture } = await setup();
    const undecided = await call("music_control", { action: "next" });
    expect(undecided.response).toMatchObject({ ok: false, code: "choose_player" });
    expect(undecided.fallbackRequest).toBeUndefined();
    fixture.catalog.players.push({ player_id: "speaker_c", name: "Осенняя", state: "idle", available: true });
    expect((await call("music_play", { ...track, player: "Осенняя" })).response.player).toBe("Осенняя");
    expect(fixture.queues.get("speaker_c")?.items[0]?.uri).toBe("library://track/original");
  });

  it("clamps volume, serializes relative changes, and returns bounded current music and speaker information", async () => {
    const { call, fixture, adapter, signal } = await setup({ defaultPlayer: "speaker_a" });
    expect((await call("music_play", track)).response.ok).toBe(true);
    await Promise.all([call("music_volume", { action: "up" }), adapter.createSession().execute("music_volume", { action: "up" }, signal)]);
    expect(fixture.calls.filter((call) => call.name === "volume_volume_set").map((call) => call.args.level)).toEqual([55, 65]);
    expect((await call("music_volume", { action: "set", level: 101 })).response.volume).toBe(100);
    expect((await call("music_volume", { action: "mute" })).response.muted).toBe(true);
    expect((await call("music_volume", { action: "unmute" })).response.muted).toBe(false);
    const status = (await call("music_status")).response;
    expect(status).toMatchObject({ player: "Гостиная", track: "Californication", artist: "Red Hot Chili Peppers", volume: 100, muted: false, state: "playing" });
    expect(Buffer.byteLength(JSON.stringify(status))).toBeLessThan(256);
    expect(JSON.stringify(status)).not.toMatch(/speaker_a|XXXX|:\/\/|current_index/);
    expect(fixture.calls.at(-1)).toMatchObject({ args: { items_from_current: true } });
    expect((await call("music_status", { list_players: true })).response).toMatchObject({ count: 2, players: [{ player: "Гостиная" }, { player: "Кухня" }] });
  });

  it.each([undefined, 35])("ducks a Universal Player and preserves an external volume change (%s)", async (externalVolume) => {
    const playerId = "up1234abcd";
    const { call, fixture, adapter, signal } = await setup({ defaultPlayer: playerId });
    const speaker = fixture.catalog.players[0];
    Object.assign(speaker, {
      player_id: playerId, state: "playing", volume_level: null, group_volume: 60,
      volume_muted: null, group_volume_muted: false, powered: true,
    });
    const { controller, session, logger } = startDucking(adapter, fixture.url, playerId);
    await vi.waitFor(() => expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking volume command acknowledged", expect.objectContaining({ playerId, duckedVolume: 15 }),
    ));
    expect(speaker).toMatchObject({ volume_level: null, group_volume: 15 });
    const voice = adapter.createSession(controller);
    expect((await voice.execute("music_volume", { action: "down", level: 20 }, signal)).response).toMatchObject({ ok: true, volume: 40 });
    expect(speaker.group_volume).toBe(10);
    if (externalVolume !== undefined) speaker.group_volume = externalVolume;
    await session.close();
    expect((await call("music_status")).response).toMatchObject({ volume: externalVolume ?? 40, muted: false });
    expect(fixture.calls.filter(({ name }) => name.startsWith("volume_"))).toEqual(
      (externalVolume === undefined ? [15, 10, 40] : [15, 10]).map((level) =>
        ({ name: "volume_volume_set", args: { player_id: playerId, level } })),
    );
    if (externalVolume !== undefined) expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking restore skipped", expect.objectContaining({ reason: "volume_changed", volume: externalVolume, expectedVolume: 10 }),
    );
  });

  it("uses the official group command for an explicit voice request but never ducks a sync group", async () => {
    const playerId = "up1234abcd";
    const { call, fixture, adapter } = await setup({ defaultPlayer: playerId });
    Object.assign(fixture.catalog.players[0], {
      player_id: playerId, state: "playing", volume_level: null, group_volume: 60, group_volume_muted: false,
    });
    Object.assign(fixture.catalog.players[1], { state: "synced", synced_to: playerId });
    const { session, logger } = startDucking(adapter, fixture.url, playerId);
    await vi.waitFor(() => expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking skipped", expect.objectContaining({ playerId, reason: "group_restore_unsafe", volume: 60, isGroup: true }),
    ));
    await session.close();
    expect(fixture.calls.filter(({ name }) => name.startsWith("volume_"))).toEqual([]);
    expect((await call("music_volume", { action: "up", level: 5 })).response).toMatchObject({ ok: true, volume: 65 });
    expect(fixture.calls).toContainEqual({ name: "volume_group_volume_set", args: { player_id: playerId, level: 65 } });
    expect(fixture.catalog.players[0]?.group_volume).toBe(65);
  });

  it("diagnoses missing write permission before attempting automatic volume changes", async () => {
    const { fixture, adapter } = await setup();
    Object.assign(fixture.catalog.players[0], { state: "playing", group_volume: 45 });
    fixture.toolSchemas.delete("volume_volume_set");
    const { session, logger } = startDucking(adapter, fixture.url, "speaker_a");
    await vi.waitFor(() => expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking skipped", expect.objectContaining({ reason: "volume_tool_unavailable", volume: 45, isGroup: false }),
    ));
    await session.close();
    expect(fixture.calls.map(({ name }) => name)).toEqual(["players_list_players"]);
  });

  it("does not restore an individual level after its Universal Player becomes a sync leader", async () => {
    const playerId = "up1234abcd";
    const { fixture, adapter } = await setup();
    Object.assign(fixture.catalog.players[0], {
      player_id: playerId, state: "playing", volume_level: null, group_volume: 60,
    });
    const { session, logger } = startDucking(adapter, fixture.url, playerId);
    await vi.waitFor(() => expect(fixture.catalog.players[0].group_volume).toBe(15));
    Object.assign(fixture.catalog.players[1], { state: "synced", synced_to: playerId });
    await session.close();
    expect(logger.debug).toHaveBeenCalledWith(
      "Audio ducking restore skipped", expect.objectContaining({ reason: "group_restore_unsafe", volume: 15 }),
    );
    expect(fixture.calls.filter(({ name }) => name.startsWith("volume_"))).toEqual([
      { name: "volume_volume_set", args: { player_id: playerId, level: 15 } },
    ]);
  });

  it("uses the Yandex playlist identifier only after resolving it and maps the stable queue controls", async () => {
    const { call, fixture } = await setup({ defaultPlayer: "speaker_a", yandexProvider: "yandex_music--Ab12Cd34" });
    expect((await call("music_play", { media_type: "wave" })).response).toMatchObject({ ok: true, title: "My Wave" });
    expect(fixture.calls).toContainEqual({ name: "library_get_playlist_by_uri", args: { uri: "yandex_music--Ab12Cd34://playlist/my_wave" } });
    expect((await call("music_control", { action: "shuffle", enabled: false })).response.ok).toBe(true);
    expect((await call("music_control", { action: "repeat", repeat: "one" })).response.ok).toBe(true);
    const seek = await call("music_control", { action: "seek", position: 22 });
    expect(seek.response).toMatchObject({ ok: false, accepted: true, confirmed: false, code: "outcome_unknown" });
    expect(fixture.queues.get("speaker_a")?.position).toBe(22);
    expect((await call("music_status", { resolve_pending: true })).response.previous_command_unconfirmed).toBe(true);
    expect((await call("music_control", { action: "transfer", target_player: "Кухня" })).response).toMatchObject({ target_player: "Кухня" });
    expect(fixture.calls).toContainEqual({ name: "queue_transfer_queue", args: { source_queue_id: "speaker_a", target_queue_id: "speaker_b" } });
    expect(fixture.catalog.players[1]?.state).toBe("playing");
    expect(fixture.queues.get("speaker_a")?.items).toEqual([]);
    expect((await call("music_control", { action: "pause" })).response).toMatchObject({ player: "Кухня", confirmed: true });
    expect(fixture.catalog.players[1]?.state).toBe("paused");
  });

  it("plays named artists, a named or unspecified album by an artist, and visible playlists and radio", async () => {
    const { call, fixture } = await setup({ defaultPlayer: "speaker_a" });
    expect((await call("music_play", { media_type: "artist", query: "Red Hot Chili Peppers" })).response).toMatchObject({ ok: true, title: "Red Hot Chili Peppers" });
    expect((await call("music_play", { media_type: "album", artist: "Red Hot Chili Peppers" })).response).toMatchObject({ ok: true, title: "Californication" });
    expect(fixture.calls).toContainEqual({ name: "library_get_artist_albums", args: { uri: "provider://artist/band" } });
    expect((await call("music_play", { media_type: "album", query: "Californication", artist: "Red Hot Chili Peppers" })).response.ok).toBe(true);
    fixture.catalog.playlists.push({ name: "Workout", uri: "library://playlist/123" });
    expect((await call("music_play", { media_type: "playlist", query: "Workout" })).response).toMatchObject({ ok: true, title: "Workout" });
    expect((await call("music_play", { media_type: "radio", query: "Fictional FM" })).response).toMatchObject({ ok: true, title: "Fictional FM" });
    expect((await call("music_play", { media_type: "genre", query: "Jazz" })).response).toMatchObject({ ok: false, code: "unsupported" });
  });

  it("recognizes the builtin catalog without assuming the FastMCP namespace", async () => {
    const { call, fixture } = await setup({ builtin: true, defaultPlayer: "speaker_a" });
    const result = await call("music_play", { query: "Californication", artist: "Red Hot Chili Peppers" });
    expect(result.response.ok).toBe(true);
    expect(fixture.calls).toContainEqual({ name: "play", args: { player: "speaker_a", media: "library://track/original", mode: "replace" } });
    expect((await call("music_status")).response).toMatchObject({ artist: "Red Hot Chili Peppers", album: "Californication" });
    expect((await call("music_control", { action: "stop" })).response.confirmed).toBe(true);
    expect((await call("music_play", { media_type: "favorites" })).response.ok).toBe(true);
    expect(fixture.calls).toContainEqual({ name: "get_favorites", args: { media_type: "track", limit: 5 } });
    expect((await call("music_control", { action: "transfer", target_player: "Кухня" })).fallbackRequest).toContain('"action":"transfer"');
  });

  it("handles outages and expired sessions, reconnecting and reusing a replacement session", async () => {
    const { call, fixture, adapter } = await setup({ defaultPlayer: "speaker_a" });
    fixture.switches.offline = true;
    const unavailable = await call("music_control", { action: "next", report_result: true });
    expect(unavailable.response).toMatchObject({ ok: false, code: "unavailable" });
    expect(unavailable.fallbackRequest).toContain('"action":"next"');
    expect(unavailable.fallbackRequest).not.toContain("report_result");
    expect(JSON.stringify(unavailable)).not.toContain("private upstream error");
    fixture.switches.offline = false;
    expect((await call("music_status")).response.ok).toBe(true);
    fixture.expireSession();
    expect((await call("music_status")).response.ok).toBe(true);
    expect((await call("music_play", track)).response.confirmed).toBe(true);
    expect(fixture.methods.filter((method) => method === "initialize")).toHaveLength(3);
    await adapter.close();
    expect(fixture.terminated).toHaveLength(1);
  });

  it("permits fallback after a read timeout and never repeats or delegates a sent mutation with no receipt", async () => {
    const { call, fixture } = await setup({ defaultPlayer: "speaker_a", timeoutMs: 250 });
    fixture.switches.hangTool = "library_search_tracks";
    const beforeMutation = await call("music_play", { query: "Californication" });
    expect(beforeMutation.response).toMatchObject({ ok: false, code: "timeout" });
    expect(beforeMutation.fallbackRequest).toContain("Californication");
    expect(fixture.calls.some((item) => item.name === "playback_play_media")).toBe(false);
    fixture.switches.hangTool = "volume_volume_set";
    const afterMutation = await call("music_volume", { action: "up" });
    expect(afterMutation.response).toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(afterMutation.fallbackRequest).toBeUndefined();
    expect(fixture.catalog.players[0].volume_level).toBe(55);
    expect(fixture.calls.filter((item) => item.name === "volume_volume_set")).toHaveLength(1);
    fixture.switches.hangTool = "";
    expect((await call("music_status")).response.volume).toBe(55);
  });

  it.each([false, true])("confirms actual queue changes, supports each position and checks playback (built-in: %s)", async (builtin) => {
    const { call, fixture } = await setup({ builtin, builtinTextOnly: builtin, defaultPlayer: "speaker_a" });
    for (const [id, name] of [["first", "Первая"], ["second", "Вторая"], ["next", "Следующая"]]) {
      fixture.catalog.tracks.push({ uri: `library://track/${id}`, name, artists: ["Исполнитель"] });
    }
    expect((await call("music_play", { query: "Первая", mode: "replace" })).response.confirmed).toBe(true);
    expect((await call("music_play", { query: "Вторая", mode: "add" })).response.confirmed).toBe(true);
    expect((await call("music_play", { query: "Следующая", mode: "next" })).response.confirmed).toBe(true);
    expect(fixture.queues.get("speaker_a")?.items.map(({ name }) => name)).toEqual(["Первая", "Следующая", "Вторая"]);
    expect((await call("music_status", { queue: true })).response.queue).toMatchObject({
      current: { title: "Первая" }, upcoming: [{ title: "Следующая" }, { title: "Вторая" }],
    });
    expect((await call("music_control", { action: "next" })).response.confirmed).toBe(true);
    expect(fixture.catalog.players[0]?.current_item).toBe("Следующая");
    expect((await call("music_control", { action: "previous" })).response.confirmed).toBe(true);
    expect(fixture.catalog.players[0]?.current_item).toBe("Первая");
    expect((await call("music_control", { action: "pause" })).response.confirmed).toBe(true);
    expect(fixture.catalog.players[0]?.state).toBe("paused");
    expect((await call("music_control", { action: "resume" })).response.confirmed).toBe(true);
    expect(fixture.catalog.players[0]?.state).toBe("playing");
    expect((await call("music_control", { action: "stop" })).response.confirmed).toBe(true);
    expect(fixture.catalog.players[0]?.state).toBe("idle");
  });

  it.each([false, true])("detects no-op receipts, waits for delayed updates and lets an explicit retry through (built-in: %s)", async (builtin) => {
    const { call, fixture, adapter, signal } = await setup({ builtin, defaultPlayer: "speaker_a" });
    const write = builtin ? "play" : "queue_add_to_queue";
    fixture.switches.noOpTool = write;
    expect((await call("music_play", track)).response).toMatchObject({ ok: false, accepted: true, code: "outcome_unknown" });
    expect(fixture.catalog.players[0]?.state).toBe("idle");
    fixture.switches.noOpTool = "";
    expect((await call("music_play", track)).response.code).toBe("previous_command_unconfirmed");
    expect(fixture.calls.filter(({ name }) => name === write)).toHaveLength(1);
    expect((await call("music_play", { ...track, confirm_retry: true })).response.confirmed).toBe(true);

    fixture.catalog.tracks.push({ uri: "library://track/delayed", name: "Песня с задержкой", deferred: true });
    const previousWrites = fixture.calls.filter(({ name }) => name === write).length;
    const pending = call("music_play", { query: "Песня с задержкой" });
    await vi.waitFor(() => expect(fixture.calls.filter(({ name }) => name === write)).toHaveLength(previousWrites + 1));
    expect(fixture.catalog.players[0]?.current_item).toBe("Californication");
    expect((await adapter.createSession().execute("music_status", { player: "speaker_b" }, signal)).response.ok).toBe(true);
    expect((await call("music_status", { resolve_pending: true })).response.previous_command_in_progress).toBe(true);
    fixture.applyDelayedWrites();
    expect((await pending).response.confirmed).toBe(true);
    expect(fixture.catalog.players[0]?.current_item).toBe("Песня с задержкой");
  });

  it.each([false, true])("disambiguates Russian titles by artist, album and edition without replacing on a miss (built-in: %s)", async (builtin) => {
    const { call, fixture } = await setup({ builtin, defaultPlayer: "speaker_a" });
    fixture.catalog.tracks.push(
      { uri: "provider://track/a", name: "Ёлки", artists: ["Север"], album: "Первый" },
      { uri: "provider://track/b", name: "Ёлки", artists: ["Юг"], album: "Второй" },
      { uri: "provider://track/remix", name: "Ёлки", artists: ["Юг"], album: "Второй", version: "Ремикс" },
    );
    expect((await call("music_play", { query: "Елки" })).response).toMatchObject({ code: "ambiguous_music", choices: ["Ёлки — Север — Первый", "Ёлки — Юг — Второй"] });
    expect(fixture.queues.get("speaker_a")?.items ?? []).toEqual([]);
    expect((await call("music_play", { query: "Елки", artist: "Юг", album: "Второй", version: "remix" })).response.confirmed).toBe(true);
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe("provider://track/remix");
    expect((await call("music_play", { query: "Елочки", artist: "Юг" })).response.code).toBe("not_found");
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe("provider://track/remix");
  });

  it.each([false, true])("never substitutes a Yandex account or MA favorites (built-in: %s)", async (builtin) => {
    const configured = "yandex_music--Aa12Bb34";
    const other = "yandex_music--Cc56Dd78";
    const { call, fixture, adapter, signal } = await setup({ builtin, yandexProvider: configured, defaultPlayer: "speaker_a" });
    fixture.catalog.playlists = [
      { name: "Моя волна", uri: `${other}://playlist/my_wave`, tracks: [{ uri: `${other}://track/selected`, name: "Из другого аккаунта" }] },
      { name: "Мои треки", uri: `${other}://playlist/123`, tracks: [{ uri: `${other}://track/personal`, name: "Личный трек" }] },
      { name: "My Favorites", uri: "library://playlist/liked_tracks" },
    ];
    expect((await call("music_play", { media_type: "wave" })).response.code).toBe("account_unverified");
    expect((await call("music_play", { media_type: "favorites" })).response.code).toBe("account_unverified");
    expect((await call("music_play", { media_type: "playlist", query: "Мои треки", personal: true })).response.code).toBe("not_found");
    expect(fixture.queues.get("speaker_a")?.items ?? []).toEqual([]);
    const newVoice = adapter.createSession();
    expect((await newVoice.execute("music_play", { media_type: "wave", provider: other }, signal)).response.confirmed).toBe(true);
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe(`${other}://track/selected`);
    expect((await call("music_play", { media_type: "playlist", query: "Мои треки", personal: true, provider: other })).response.confirmed).toBe(true);
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe(`${other}://track/personal`);
  });

  it("plays saved Yandex library aliases only when all mappings identify the same account and playlist", async () => {
    const account = "yandex_music--Aa12Bb34";
    const { call, fixture } = await setup({ yandexProvider: account, defaultPlayer: "speaker_a" });
    const mapping = (itemId: string, instance = account) => ({ provider_domain: "yandex_music", provider_instance: instance, item_id: itemId });
    fixture.catalog.playlists = [
      { uri: "library://playlist/7", name: "Моя волна", provider_mappings: [mapping("my_wave")],
        tracks: [{ uri: `${account}://track/own`, name: "Трек волны" }] },
      { uri: "library://playlist/8", name: "Мой плейлист", provider_mappings: [mapping("321")],
        tracks: [{ uri: `${account}://track/named`, name: "Трек плейлиста" }] },
      { uri: "library://playlist/9", name: "My Favorites",
        provider_mappings: [mapping("liked_tracks"), mapping("liked_tracks", "yandex_music--Cc56Dd78")] },
    ];
    expect((await call("music_play", { media_type: "wave" })).response.confirmed).toBe(true);
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe(`${account}://track/own`);
    expect((await call("music_play", { media_type: "playlist", query: "Мой плейлист", personal: true })).response.confirmed).toBe(true);
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe(`${account}://track/named`);
    expect((await call("music_play", { media_type: "favorites" })).response.code).toBe("account_unverified");
    expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe(`${account}://track/named`);
    expect(fixture.methods.filter((method) => method === "resources/read")).toHaveLength(3);
  });

  it.each([false, true])("rechecks live membership after a search and never switches group topology (built-in: %s)", async (builtin) => {
    const { call, fixture } = await setup({ builtin, defaultPlayer: "speaker_b" });
    fixture.inspectSearch(async () => {
      const [leader, member] = fixture.catalog.players;
      if (builtin) Object.assign(leader, { is_group: true, group_members: [member.name] });
      else Object.assign(member, { synced_to: leader.player_id });
    });
    expect((await call("music_play", track)).response.code).toBe("choose_group");
    expect(fixture.catalog.players.map(({ state }) => state)).toEqual(["idle", "idle"]);
    expect(fixture.calls.some(({ name }) => name === "play" || name === "queue_add_to_queue")).toBe(false);
  });

  it("uses the built-in active queue name as a second check when the roster does not expose membership", async () => {
    const { call, fixture } = await setup({ builtin: true, defaultPlayer: "speaker_b" });
    Object.assign(fixture.catalog.players[1], { state: "playing", synced_to: "speaker_a" });
    expect((await call("music_control", { action: "stop" })).response.code).toBe("choose_group");
    expect(fixture.catalog.players[1]?.state).toBe("playing");
    expect(fixture.calls.some(({ name }) => name === "control_player")).toBe(false);
  });

  it.each([false, true])("finds saved playlists and stations beyond the old window (built-in: %s)", async (builtin) => {
    const { call, fixture } = await setup({ builtin, defaultPlayer: "speaker_a" });
    for (const [media_type, items] of [["playlist", fixture.catalog.playlists], ["radio", fixture.catalog.radio]] as const) {
      items.push(...Array.from({ length: 602 }, (_, index) => ({ name: `Элемент ${index}`, uri: `library://${media_type}/${index}` })));
      const name = `Нужный ${media_type}`;
      const uri = `library://${media_type}/target`;
      items.push({ name, uri, tracks: [{ uri: "library://track/target", name: "Нужный трек" }] });
      expect((await call("music_play", { media_type, query: name })).response.confirmed).toBe(true);
      expect(fixture.queues.get("speaker_a")?.items[0]?.uri).toBe(media_type === "radio" ? uri : "library://track/target");
    }
  });

  it.each([false, true])("keeps local volume transactions off other speakers and never hands off a busy write (built-in: %s)", async (builtin) => {
    const { adapter, call, fixture, signal } = await setup({ builtin, defaultPlayer: "speaker_a", timeoutMs: 350 });
    const { policy, started, unblock } = pauseUserVolume();
    const voice = adapter.createSession(policy);
    fixture.catalog.players.forEach((player) => { player.state = "playing"; });
    const first = voice.execute("music_volume", { level: 50, action: "set", player: "speaker_a" }, signal);
    await started;
    try {
      const busy = call("music_control", { action: "pause" });
      expect((await call("music_control", { action: "pause", player: "speaker_b" })).response.confirmed).toBe(true);
      expect(fixture.catalog.players[1]?.state).toBe("paused");
      const result = await busy;
      expect(result.response.code).toBe("music_busy");
      expect(result.fallbackRequest).toBeUndefined();
      expect(fixture.catalog.players[0]?.state).toBe("playing");
    } finally {
      unblock();
      await first;
    }
  });

  it.each([false, true])("orders volume changes for a group and its member on the same lane (built-in: %s)", async (builtin) => {
    const { adapter, call, fixture, signal } = await setup({ builtin, defaultPlayer: "speaker_a", timeoutMs: 350 });
    const [leader, member] = fixture.catalog.players;
    if (builtin) Object.assign(leader, { is_group: true, group_members: [member.name] });
    else {
      leader.group_volume = 45;
      member.synced_to = leader.player_id;
    }
    const { policy, started, unblock } = pauseUserVolume();
    const first = adapter.createSession(policy).execute("music_volume", { level: 50, action: "set", player: "speaker_a" }, signal);
    await started;
    try {
      const competing = await call("music_volume", { action: "set", level: 60, player: "speaker_b" });
      expect(competing.response.code).toBe("music_busy");
      expect(competing.fallbackRequest).toBeUndefined();
      expect(member.volume_level).toBe(75);
    } finally {
      unblock();
      await first;
    }
  });

  it("does not substitute a different queue mode and fences an outstanding Hermes handoff", async () => {
    const { fixture, adapter, signal } = await setup({ defaultPlayer: "speaker_a" });
    const voice = adapter.createSession();
    fixture.toolSchemas.delete("queue_add_to_queue");
    fixture.catalog.players[0].state = "playing";
    const result = await voice.execute("music_play", { ...track, mode: "next" }, signal, true);
    expect(result.response.code).toBe("unsupported");
    expect(result.fallbackRequest).toContain('"mode":"next"');
    expect(result.releaseFallback).toBeTypeOf("function");
    expect(fixture.calls.some(({ name }) => name === "playback_play_media")).toBe(false);
    expect((await adapter.createSession().execute("music_control", { action: "stop" }, signal)).response.code).toBe("music_busy");
    result.releaseFallback?.("unconfirmed");
    expect((await voice.execute("music_control", { action: "stop" }, signal)).response.code).toBe("previous_command_unconfirmed");
    expect((await voice.execute("music_status", { resolve_pending: true }, signal)).response.retry_guard_cleared).toBe(true);
    expect((await voice.execute("music_control", { action: "stop" }, signal)).response.confirmed).toBe(true);
  });
});
