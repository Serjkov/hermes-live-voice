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
  queue_add_to_queue: schema({ ...queue, uri: text, option: text, index: integer }, ["queue_id", "uri"]),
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
  get_playlists: schema({}),
  get_queue: schema({ player: text, limit: integer }, ["player"]),
};

interface QueueItem extends Args { item_id: string; uri: string; name: string }
interface Queue { items: QueueItem[]; index?: number; shuffle: boolean; repeat: string; position: number }

export async function startMusicMcpFixture(options: { builtin?: boolean; builtinTextOnly?: boolean; token?: string } = {}) {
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
      { uri: "provider://track/original", name: "Californication", artists: ["Red Hot Chili Peppers"], album: "Californication" },
      { uri: "library://track/original", name: "Californication", artists: ["Red Hot Chili Peppers"], album: "Californication" },
    ] as Args[],
    artists: [{ uri: "provider://artist/band", name: "Red Hot Chili Peppers" }] as Args[],
    albums: [{ uri: "provider://album/original", name: "Californication", artist: "Red Hot Chili Peppers" }] as Args[],
    playlists: [{ uri: "yandex_music--Ab12Cd34://playlist/my_wave", name: "My Wave", owner: "Yandex Music" }] as Args[],
    radio: [{ uri: "library://radio/fm", name: "Fictional FM" }] as Args[],
  };
  let session: string | undefined;
  const switches = { offline: false, hangTool: "", blackoutReads: false, deferVolumeWrite: false, noOpTool: "" };
  const queues = new Map<string, Queue>();
  const pendingWrites: (() => void)[] = [];
  const pendingVolumeWrites: (() => void)[] = [];
  let inspectVolumeWrite: (() => Promise<void>) | undefined;
  let inspectSearch: (() => Promise<void>) | undefined;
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
      if (!options.builtin) res.setHeader("Mcp-Session-Id", session);
      send({
        protocolVersion: params.protocolVersion, serverInfo: { name: "music-test", version: "1" },
        capabilities: { tools: { listChanged: true }, ...(options.builtin ? {} : { resources: {} }) },
      });
      return;
    }
    if (!options.builtin && (!session || req.headers["mcp-session-id"] !== session)) {
      res.writeHead(404).end();
      return;
    }
    if (method === "tools/list") {
      send({ tools: [...toolSchemas].map(([name, inputSchema]) => ({ name, inputSchema })) });
      return;
    }
    if (method === "resources/read" && !options.builtin) {
      const item = catalog.playlists.find(({ uri }) => uri === params.uri);
      send({ contents: [{ uri: params.uri, mimeType: "application/json", text: JSON.stringify(item ?? null) }] });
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
    if (name.includes("search")) await inspectSearch?.();
    const result = name === switches.noOpTool ? undefined : runTool(name, args);
    if (switches.hangTool === name || (switches.blackoutReads && name.includes("search"))) return;
    const structuredContent = Array.isArray(result) ? { result } : result;
    if (options.builtin) {
      send({
        isError: false, content: [{ type: "text", text: JSON.stringify(result ?? {}) }],
        ...(options.builtinTextOnly ? {} : { structuredContent: result ?? {} }),
      });
    } else send(structuredContent ? { content: [], structuredContent } : { content: [] });

    function send(result: unknown) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/v1`;
  return {
    url, calls, methods, catalog, switches, toolSchemas, terminated, queues,
    applyDelayedVolumeWrites: () => pendingVolumeWrites.splice(0).forEach((apply) => apply()),
    applyDelayedWrites: () => pendingWrites.splice(0).forEach((apply) => apply()),
    inspectVolumeWrites: (inspect: () => Promise<void>) => { inspectVolumeWrite = inspect; },
    inspectSearch: (inspect: () => Promise<void>) => { inspectSearch = inspect; },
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
        player_id: entry.player_id, name: entry.name, state: entry.state, available: entry.available, powered: entry.powered,
        volume: entry.volume_level, muted: entry.volume_muted, is_group: entry.is_group, group_members: entry.group_members,
        now_playing: compactItem(currentItem(getQueue(String(entry.player_id)))),
      })) };
      case "library_search_tracks": return search(catalog.tracks, args);
      case "library_search_artists": return search(catalog.artists, args);
      case "library_search_albums": return search(catalog.albums, args);
      case "library_get_artist_albums": return { albums: catalog.albums };
      case "search_music": return { items: search(itemsFor(args.media_type), args)
        .map((item) => ({ ...item, media_type: args.media_type })) };
      case "get_playlists": return { playlists: catalog.playlists.slice(0, 500) };
      case "library_list_library_radio": return pageItems(catalog.radio, args);
      case "library_list_library_playlists": return pageItems(catalog.playlists, args);
      case "library_get_playlist_by_uri": return catalog.playlists.find((item) => item.uri === args.uri
        || Array.isArray(item.provider_mappings) && item.provider_mappings.some((mapping) =>
          `${mapping.provider_instance}://playlist/${mapping.item_id}` === args.uri));
      case "get_favorites": return { items: catalog.tracks.filter((track) => track.uri === "library://track/original") };
      case "queue_get_active_queue":
      case "get_queue": return projectQueue(args);
      case "play":
      case "playback_play_media":
      case "queue_add_to_queue": return enqueue(name, args);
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
      default: return control(name, args);
    }
  }

  function search(items: Args[], args: Args): Args[] {
    const words = normalize(args.query).split(" ").filter(Boolean);
    return items.filter((item) => {
      const description = normalize([item.name, item.artist, item.album, item.version, ...(Array.isArray(item.artists) ? item.artists : [])].join(" "));
      return words.every((word) => description.includes(word));
    }).slice(0, Number(args.limit ?? 25));
  }

  function normalize(value: unknown): string {
    return String(value ?? "").toLowerCase().replaceAll("ё", "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }

  function itemsFor(type: unknown): Args[] {
    switch (type) {
      case "track": return catalog.tracks;
      case "artist": return catalog.artists;
      case "album": return catalog.albums;
      case "radio": return catalog.radio;
      default: return catalog.playlists;
    }
  }

  function pageItems(items: Args[], args: Args): Args[] {
    const offset = Number(args.offset ?? 0);
    return items.slice(offset, offset + Number(args.limit ?? 50));
  }

  function getQueue(id: string): Queue {
    const existing = queues.get(id);
    if (existing) return existing;
    const created = { items: [], shuffle: false, repeat: "off", position: 0 };
    queues.set(id, created);
    return created;
  }

  function currentItem(state: Queue): QueueItem | undefined {
    return state.index === undefined ? undefined : state.items[state.index];
  }

  function updatePlayback(target: Args, state: Queue, playbackState = "playing"): void {
    target.state = playbackState;
    target.current_item = currentItem(state)?.name;
  }

  function compactItem(item: QueueItem | undefined): Args | null {
    if (!item) return null;
    return { uri: item.uri, name: item.name, artists: item.artists, album: item.album };
  }

  function projectQueue(args: Args): unknown {
    const target = lookupPlayer(args);
    if (!target) return null;
    const id = String(target.synced_to ?? target.active_group ?? target.player_id);
    const state = getQueue(id);
    if (options.builtin) return {
      player: target.name, queue: catalog.players.find(({ player_id }) => player_id === id)?.name,
      state: target.state, current_item: compactItem(currentItem(state)),
      next_items: state.items.slice(state.index === undefined ? 0 : state.index + 1, (state.index ?? -1) + 1 + Number(args.limit)).map(compactItem),
      shuffle: state.shuffle, repeat: state.repeat,
    };
    if (!state.items.length && target.state === "idle") return null;
    const offset = args.items_from_current ? state.index ?? 0 : 0;
    return {
      queue_id: id, current_index: state.index ?? null, item_count: state.items.length,
      shuffle: state.shuffle, repeat: state.repeat, available: true,
      items: state.items.slice(offset, offset + Number(args.include_items)).map((item, index) => ({
        item_id: item.item_id, index: index + offset, name: item.name, artists: item.artists,
      })),
    };
  }

  function enqueue(name: string, args: Args): unknown {
    const target = lookupPlayer(args);
    const uri = String(args.uri ?? args.media);
    const type = uri.split("://")[1]?.split("/")[0];
    const item = itemsFor(type).find((candidate) => candidate.uri === uri);
    if (!target || !item) return undefined;
    const state = getQueue(String(target.player_id));
    const mode = args.option ?? args.mode ?? "replace";
    const media = type === "track" || type === "radio" ? [item]
      : Array.isArray(item.tracks) ? item.tracks as Args[] : [catalog.tracks.find(({ uri }) => uri === "library://track/original") ?? item];
    const entries = media.map((track) => ({ ...track, uri: String(track.uri), name: String(track.name), item_id: randomUUID() }));
    const apply = () => {
      if (mode === "replace") {
        state.items = entries;
        state.index = 0;
        state.position = 0;
        updatePlayback(target, state);
      } else if (mode === "next") {
        state.items.splice((state.index ?? -1) + 1, 0, ...entries);
      } else {
        state.items.push(...entries);
      }
      if (state.index === undefined) state.index = 0;
    };
    if (Object.hasOwn(item, "deferred")) pendingWrites.push(apply);
    else apply();
    return name === "play" ? { player: target.name, playing: item }
      : { item_id: entries[0].item_id, name: entries[0].name, uri, option: mode };
  }

  function control(name: string, args: Args): unknown {
    if (name === "queue_transfer_queue") {
      const source = lookupPlayer({ queue_id: args.source_queue_id });
      const destination = lookupPlayer({ queue_id: args.target_queue_id });
      if (source && destination) {
        const state = getQueue(String(source.player_id));
        queues.set(String(destination.player_id), state);
        queues.delete(String(source.player_id));
        updatePlayback(destination, state, String(source.state));
        updatePlayback(source, getQueue(String(source.player_id)), "idle");
      }
      return undefined;
    }
    const player = lookupPlayer(args);
    if (!player) return undefined;
    const state = getQueue(String(player.player_id));
    const action = args.command ?? name.replace(/^playback_/, "").replace(/_track$/, "");
    if (action === "pause") updatePlayback(player, state, "paused");
    if (action === "resume" || action === "play") updatePlayback(player, state);
    if (action === "stop") updatePlayback(player, state, "idle");
    if (action === "next" && state.index !== undefined && state.index + 1 < state.items.length) {
      state.index++;
      updatePlayback(player, state);
    }
    if (action === "previous" && state.index !== undefined && state.index > 0) {
      state.index--;
      updatePlayback(player, state);
    }
    if (action === "seek") state.position = Number(args.position ?? args.value);
    if (typeof args.shuffle === "boolean" || name === "queue_set_shuffle") state.shuffle = Boolean(args.shuffle ?? args.enabled);
    if (typeof args.repeat === "string" || name === "queue_set_repeat") state.repeat = String(args.repeat ?? args.repeat_mode);
    return options.builtin ? { player: player.name, state: player.state } : undefined;
  }

  function lookupPlayer(args: Args) {
    return catalog.players.find((item) => item.player_id === (args.queue_id ?? args.player_id ?? args.player));
  }
}
