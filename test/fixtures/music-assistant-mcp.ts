import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

type Args = Record<string, unknown>;
const text = { type: "string" };
const integer = { type: "integer" };
const boolean = { type: "boolean" };
const queue = { queue_id: text };
const player = { player_id: text };
const search = { query: text, limit: integer };
const page = { offset: integer, limit: integer };
const schema = (properties: Args, required = Object.keys(properties)) => ({ type: "object", properties, required });

// Music Assistant FastMCP 2.10.14 names and input fields, with synthetic results.
const fastTools = {
  players_list_players: schema({ include_unavailable: boolean, include_disabled: boolean }, []),
  library_search_tracks: schema(search, ["query"]),
  library_search_artists: schema(search, ["query"]),
  library_search_albums: schema(search, ["query"]),
  library_get_artist_albums: schema({ uri: text }),
  library_list_library_playlists: schema(page, []),
  library_list_library_radio: schema(page, []),
  library_get_playlist_by_uri: schema({ uri: text }),
  playback_play_media: schema({ ...queue, uri: text, radio: boolean }, ["queue_id", "uri"]),
  playback_pause: schema(queue),
  playback_resume: schema(queue),
  playback_stop: schema(queue),
  playback_next_track: schema(queue),
  playback_previous_track: schema(queue),
  playback_seek: schema({ ...queue, position: integer }),
  queue_set_repeat: schema({ ...queue, repeat_mode: text }, ["queue_id"]),
  queue_set_shuffle: schema({ ...queue, enabled: boolean }),
  queue_transfer_queue: schema({ source_queue_id: text, target_queue_id: text }),
  queue_get_active_queue: schema({ ...player, include_items: integer, items_from_current: boolean, ...queue }, []),
  volume_volume_set: schema({ ...player, level: integer }),
  volume_group_volume_set: schema({ ...player, level: integer }),
  volume_volume_mute: schema({ ...player, muted: boolean }),
  unrelated_tool: schema({}),
};

const builtinTools = {
  get_players: schema({}),
  search_music: schema({ query: text, media_type: text, limit: integer }, ["query"]),
  play: schema({ player: text, media: text, mode: text }, ["player", "media"]),
  control_player: schema({ player: text, command: text, value: integer }, ["player", "command"]),
  set_volume: schema({ player: text, level: integer, muted: boolean }, ["player"]),
  set_playback_options: schema({ player: text, shuffle: boolean, repeat: text }, ["player"]),
  get_favorites: schema({ media_type: text, limit: integer }, []),
};

export async function startMusicMcpFixture(options: { builtin?: boolean; token?: string } = {}) {
  const toolSchemas = new Map(Object.entries(options.builtin ? builtinTools : fastTools));
  const calls: Array<{ name: string; args: Args }> = [];
  const methods: string[] = [];
  const terminated: string[] = [];
  const catalog = {
    players: [
      { player_id: "speaker_a", name: "Гостиная", state: "idle", available: true, volume_level: 45 },
      { player_id: "speaker_b", name: "Кухня", state: "idle", available: true, volume_level: 75 },
    ] as Args[],
    tracks: [
      { uri: "provider://track/karaoke", name: "Californication - Karaoke", artists: ["Red Hot Chili Peppers"] },
      { uri: "provider://track/cover", name: "Californication", artists: ["Fictional Cover Band"] },
      { uri: "provider://track/original", name: "Californication", artists: ["Red Hot Chili Peppers"] },
      { uri: "library://track/original", name: "Californication", artists: ["Red Hot Chili Peppers"], album: "Californication" },
    ] as Args[],
    artists: [{ uri: "provider://artist/band", name: "Red Hot Chili Peppers" }] as Args[],
    albums: [{ uri: "provider://album/original", name: "Californication", artist: "Red Hot Chili Peppers" }] as Args[],
    playlists: [{ uri: "yandex_music--Ab12Cd34://playlist/my_wave", name: "My Wave", owner: "Yandex Music" }] as Args[],
    radio: [{ uri: "library://radio/fm", name: "Fictional FM" }] as Args[],
  };
  let session: string | undefined;
  const switches = { offline: false, hangTool: "", blackoutReads: false, deferVolumeWrite: false };
  const pendingVolumeWrites: (() => void)[] = [];
  let inspectVolumeWrite: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    if (options.token && req.headers.authorization !== `Bearer ${options.token}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    if (req.method === "DELETE") {
      terminated.push(String(req.headers["mcp-session-id"]));
      res.writeHead(200).end();
      return;
    }
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(body).toString("utf8"));
    methods.push(method);
    if (switches.offline) {
      res.writeHead(503).end("private upstream error");
      return;
    }
    if (method === "initialize") {
      session = randomUUID();
      res.setHeader("Mcp-Session-Id", session);
      send({
        protocolVersion: params.protocolVersion, serverInfo: { name: "music-test", version: "1" },
        capabilities: { tools: { listChanged: true } },
      });
      return;
    }
    if (!session || req.headers["mcp-session-id"] !== session) {
      res.writeHead(404).end();
      return;
    }
    if (method === "tools/list") {
      send({ tools: [...toolSchemas].map(([name, inputSchema]) => ({ name, inputSchema })) });
      return;
    }
    if (method !== "tools/call") {
      res.writeHead(202).end();
      return;
    }
    const name = params.name as string;
    const args = params.arguments as Args;
    if (args.level !== undefined && ["set_volume", "volume_volume_set", "volume_group_volume_set"].includes(name)) {
      await inspectVolumeWrite?.();
    }
    calls.push({ name, args });
    const result = runTool(name, args);
    if (switches.hangTool === name || (switches.blackoutReads && name.includes("search"))) return;
    const structuredContent = Array.isArray(result) ? { result } : result;
    send(structuredContent ? { content: [], structuredContent } : { content: [] });

    function send(result: unknown) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/v1`;
  return {
    url, calls, methods, catalog, switches, toolSchemas, terminated,
    applyDelayedVolumeWrites: () => pendingVolumeWrites.splice(0).forEach((apply) => apply()),
    inspectVolumeWrites: (inspect: () => Promise<void>) => { inspectVolumeWrite = inspect; },
    expireSession: () => { session = undefined; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };

  function runTool(name: string, args: Args): unknown {
    switch (name) {
      case "players_list_players": return catalog.players;
      case "get_players": return { players: catalog.players.map((entry) => ({
        ...entry, volume: entry.volume_level, muted: entry.volume_muted,
        now_playing: entry.current_item && { name: entry.current_item, artists: ["Red Hot Chili Peppers"], album: "Fictional Album" },
      })) };
      case "library_search_tracks": return catalog.tracks;
      case "library_search_artists": return catalog.artists;
      case "library_search_albums": return catalog.albums;
      case "library_get_artist_albums": return { albums: catalog.albums };
      case "search_music": return { items: (args.media_type === "track" ? catalog.tracks : catalog.playlists)
        .map((item) => ({ ...item, media_type: args.media_type })) };
      case "library_list_library_radio": return catalog.radio;
      case "library_list_library_playlists": return catalog.playlists;
      case "library_get_playlist_by_uri": return catalog.playlists.find((item) => item.uri === args.uri);
      case "get_favorites": return { items: catalog.tracks.filter((track) => track.uri === "library://track/original") };
      case "queue_get_active_queue": return {
        current_index: 2, items: [{ index: 2, name: "Californication", artists: ["Red Hot Chili Peppers"], debug: "X".repeat(4_000) }],
      };
      case "play":
      case "playback_play_media": {
        const target = lookupPlayer(args);
        const item = [...catalog.tracks, ...catalog.playlists].find((item) => item.uri === (args.uri ?? args.media));
        if (target && item) Object.assign(target, { current_item: item.name, state: "playing" });
        return undefined;
      }
      case "set_volume":
      case "volume_volume_set":
      case "volume_group_volume_set":
      case "volume_volume_mute": {
        const target = lookupPlayer(args);
        if (target && args.level !== undefined) {
          const apply = () => {
            if (typeof target.group_volume === "number") target.group_volume = args.level;
            if (name !== "volume_group_volume_set" && target.volume_level != null) target.volume_level = args.level;
          };
          if (switches.deferVolumeWrite) pendingVolumeWrites.push(apply);
          else apply();
        }
        if (target && args.muted !== undefined) target.volume_muted = args.muted;
        return undefined;
      }
      default: return undefined;
    }
  }

  function lookupPlayer(args: Args) {
    return catalog.players.find((item) => item.player_id === (args.queue_id ?? args.player_id ?? args.player));
  }
}
