import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { PlayerVolumeSnapshot } from "../../../application/live-gateway/ports/player-volume.port.js";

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
  if (result.content.length === 1 && content?.type === "text") return parseMusicJson(content.text);
  return undefined;
}

export function parseMusicJson(text: string | undefined): unknown {
  if (text !== undefined && Buffer.byteLength(text) <= MAX_MCP_TEXT_BYTES) {
    try { return JSON.parse(text); } catch { return undefined; }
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
  version?: string;
}

export function readMusicItem(item: JsonRecord): MusicItem[] {
  const { uri, name, artists, artist, album, owner, version } = item;
  if (typeof uri !== "string" || !/^[\w.-]+:\/\/[\w]+\/[^?\p{C}\s]+$/u.test(uri) || !label(name)) return [];
  return [{
    uri,
    name: String(name),
    artists: Array.isArray(artists) ? artists.filter((entry): entry is string => typeof entry === "string")
      : typeof artist === "string" ? [artist] : [],
    album: typeof album === "string" ? album : undefined,
    owner: typeof owner === "string" ? owner : undefined,
    version: typeof version === "string" ? version : undefined,
  }];
}

export interface MusicPlayer extends PlayerVolumeSnapshot {
  name: string;
  track?: string;
  artist?: string;
  album?: string;
  queueOwnerId?: string;
  trackUri?: string;
}

const playbackStates = new Set(["idle", "playing", "paused", "buffering", "synced"]);
// Music Assistant generates Universal Player IDs as "up" + eight hex digits.
// Universal Players wrap one device, but may still lead an active sync group.
const universalPlayerId = /^up[0-9a-f]{8}$/u;

export function readMusicPlayers(source: unknown[], isBuiltin: boolean): MusicPlayer[] {
  const players = rows(source);
  const groupLeaders = new Set(players.flatMap((item) => [item.synced_to, item.active_group].filter(
    (id): id is string => typeof id === "string" && id !== item.player_id,
  )));
  const builtinMembership = new Map<string, Set<string>>();
  if (isBuiltin) {
    for (const group of players) {
      if (typeof group.player_id !== "string" || !Array.isArray(group.group_members)) continue;
      for (const member of players) {
        if (typeof member.player_id !== "string" || member.player_id === group.player_id) continue;
        if (!group.group_members.includes(member.player_id) && !group.group_members.includes(member.name)) continue;
        const groups = builtinMembership.get(member.player_id) ?? new Set<string>();
        groups.add(group.player_id);
        builtinMembership.set(member.player_id, groups);
      }
    }
  }
  return players.flatMap((item) => readMusicPlayer(item, isBuiltin, groupLeaders,
    typeof item.player_id === "string" ? builtinMembership.get(item.player_id) : undefined));
}

function getQueueOwnerId(item: JsonRecord): string | undefined {
  const ownerId = item.synced_to || item.active_group;
  return typeof ownerId === "string" && ownerId !== item.player_id ? ownerId : undefined;
}

function readMusicPlayer(item: JsonRecord, isBuiltin: boolean, groupLeaders: ReadonlySet<string>, groups?: Set<string>): MusicPlayer[] {
  const { player_id: id, name, state, available } = item;
  if (typeof id !== "string" || !id || typeof name !== "string" || !label(name) || available === false
      || item.enabled === false || item.needs_setup === true || ["unavailable", "disabled", "needs_setup"].includes(String(state))) {
    return [];
  }
  const nowPlaying = record(item.now_playing);
  const queueOwnerId = getQueueOwnerId(item) ?? (groups?.size === 1 ? [...groups][0] : undefined);
  const isGroup = item.is_group === true || item.type === "group" || groupLeaders.has(id)
    || (Array.isArray(item.group_members) && item.group_members.some((member) => typeof member === "string" && member !== id && member !== name));
  const ownVolume = isBuiltin ? item.volume : item.volume_level;
  const groupVolume = item.group_volume;
  const hasGroupVolume = typeof groupVolume === "number" && Number.isFinite(groupVolume);
  // FastMCP PlayerBrief reads the raw level; MA exposes the resolved level of
  // a standalone player (including its linked output) as group_volume too.
  const isUniversalOutput = !isBuiltin && !isGroup && !queueOwnerId
    && ownVolume == null && universalPlayerId.test(id);
  const isVolumeScopeUnknown = !isBuiltin && !isGroup && !queueOwnerId && !isUniversalOutput
    && hasGroupVolume && groupVolume !== ownVolume;
  const usesResolvedVolume = !isBuiltin && (isGroup || isUniversalOutput);
  const volume = usesResolvedVolume ? groupVolume : ownVolume;
  const ownMuted = isBuiltin ? item.muted : item.volume_muted;
  const muted = usesResolvedVolume && typeof item.group_volume_muted === "boolean" ? item.group_volume_muted : ownMuted;
  return [{
    id, name,
    state: typeof state === "string" && playbackStates.has(state) ? state : undefined,
    volume: typeof volume === "number" && Number.isFinite(volume) ? volume : undefined,
    muted: typeof muted === "boolean" ? muted : undefined,
    powered: typeof item.powered === "boolean" ? item.powered : undefined,
    isGroup, isGroupMember: queueOwnerId !== undefined || Boolean(groups?.size) || state === "synced", isVolumeScopeUnknown,
    track: label(isBuiltin ? nowPlaying?.name : item.current_item),
    artist: label(Array.isArray(nowPlaying?.artists) ? nowPlaying.artists.join(", ") : undefined),
    album: label(nowPlaying?.album),
    trackUri: typeof nowPlaying?.uri === "string" ? nowPlaying.uri : undefined,
    queueOwnerId,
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
