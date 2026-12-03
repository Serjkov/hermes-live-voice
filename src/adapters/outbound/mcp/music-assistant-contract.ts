import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

type JsonRecord = Record<string, unknown>;
export const MAX_MUSIC_LABEL_CHARS = 100;
const MAX_MCP_TEXT_BYTES = 512_000;

export function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

export function rows(value: unknown, key?: string): JsonRecord[] {
  const source = key ? record(value)?.[key] : value;
  return Array.isArray(source) ? source.map(record).filter((item) => item !== undefined) : [];
}

export function unpackMusicResult(result: CallToolResult): unknown {
  // FastMCP wraps typed lists in {"result": [...]} and older servers return JSON text.
  if (result.structuredContent) return Object.hasOwn(result.structuredContent, "result")
    ? result.structuredContent.result : result.structuredContent;
  const content = result.content[0];
  if (result.content.length === 1 && content?.type === "text" && Buffer.byteLength(content.text) <= MAX_MCP_TEXT_BYTES) {
    try { return JSON.parse(content.text); } catch { return undefined; }
  }
  return undefined;
}

export function supportsMusicCall(tool: Tool | undefined, args: JsonRecord): boolean {
  if (!tool || tool.execution?.taskSupport === "required") return false;
  const { properties, required } = tool.inputSchema;
  return (required ?? []).every((key) => Object.hasOwn(args, key))
    && Object.entries(args).every(([key, value]) => {
      const schema = record(properties?.[key]);
      return schema && (!Array.isArray(schema.enum) || schema.enum.includes(value))
        && (typeof schema.type !== "string" || schema.type === typeof value
          || (schema.type === "integer" && Number.isInteger(value)));
    });
}

export function normalizeMusicName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replaceAll("ё", "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function label(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/\S+:\/\/\S+|\bwww\.\S+/giu, "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim()
    .slice(0, MAX_MUSIC_LABEL_CHARS) || undefined;
}

export interface MusicItem {
  uri: string;
  name: string;
  artists: string[];
  album?: string;
  owner?: string;
}

export function readMusicItem(item: JsonRecord): MusicItem[] {
  const { uri, name, artists, artist, album, owner } = item;
  if (typeof uri !== "string" || !/^[\w.-]+:\/\/[\w]+\/[^?\p{C}\s]+$/u.test(uri) || !label(name)) return [];
  return [{
    uri,
    name: String(name),
    artists: Array.isArray(artists) ? artists.filter((entry): entry is string => typeof entry === "string")
      : typeof artist === "string" ? [artist] : [],
    album: typeof album === "string" ? album : undefined,
    owner: typeof owner === "string" ? owner : undefined,
  }];
}

export interface MusicPlayer {
  id: string;
  name: string;
  state?: string;
  volume?: number;
  muted?: boolean;
  powered?: boolean;
  isGroup?: boolean;
  track?: string;
  artist?: string;
  album?: string;
  queueOwnerId?: string;
}

const playbackStates = new Set(["idle", "playing", "paused", "buffering", "synced"]);

export function readMusicPlayer(item: JsonRecord, isBuiltin: boolean): MusicPlayer[] {
  const { player_id: id, name, state, available } = item;
  if (typeof id !== "string" || !id || typeof name !== "string" || !label(name) || available === false
      || item.enabled === false || item.needs_setup === true || ["unavailable", "disabled", "needs_setup"].includes(String(state))) {
    return [];
  }
  const nowPlaying = record(item.now_playing);
  const volume = isBuiltin ? item.volume : item.volume_level;
  const muted = isBuiltin ? item.muted : item.volume_muted;
  const queueOwnerId = item.synced_to || item.active_group;
  return [{
    id, name,
    state: typeof state === "string" && playbackStates.has(state) ? state : undefined,
    volume: typeof volume === "number" && Number.isFinite(volume) ? volume : undefined,
    muted: typeof muted === "boolean" ? muted : undefined,
    powered: typeof item.powered === "boolean" ? item.powered : undefined,
    isGroup: item.is_group === true || typeof item.group_volume === "number",
    track: label(isBuiltin ? nowPlaying?.name : item.current_item),
    artist: label(Array.isArray(nowPlaying?.artists) ? nowPlaying.artists.join(", ") : undefined),
    album: label(nowPlaying?.album),
    queueOwnerId: typeof queueOwnerId === "string" ? queueOwnerId : undefined,
  }];
}

export const searchTools = {
  track: "library_search_tracks",
  artist: "library_search_artists",
  album: "library_search_albums",
  playlist: "library_list_library_playlists",
  radio: "library_list_library_radio",
} as const;

export const playbackTools = {
  pause: "playback_pause",
  resume: "playback_resume",
  stop: "playback_stop",
  next: "playback_next_track",
  previous: "playback_previous_track",
  seek: "playback_seek",
} as const;
