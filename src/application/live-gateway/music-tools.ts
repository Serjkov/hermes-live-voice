import { z } from "zod/v3";
import type { DirectMusicTool } from "./ports/direct-music.port.js";

const mediaTypes = ["track", "artist", "album", "playlist", "radio", "favorites", "wave", "genre"] as const;
const controlActions = ["pause", "resume", "stop", "next", "previous", "shuffle", "repeat", "seek", "transfer"] as const;
const volumeActions = ["set", "up", "down", "mute", "unmute"] as const;
const repeatModes = ["off", "one", "all"] as const;
const trackVersions = ["original", "karaoke", "live", "remix", "cover"] as const;
const text = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u).optional();
const integer = z.number().int().safe().optional();

export const musicInputs = {
  music_play: z.object({
    query: text, artist: text, media_type: z.enum(mediaTypes).optional(),
    player: text, provider: text, version: z.enum(trackVersions).optional(),
  }).strict(),
  music_control: z.object({
    action: z.enum(controlActions), player: text, target_player: text, position: integer,
    enabled: z.boolean().optional(), repeat: z.enum(repeatModes).optional(),
  }).strict(),
  music_volume: z.object({ action: z.enum(volumeActions), player: text, level: integer }).strict(),
  music_status: z.object({ player: text, list_players: z.boolean().optional() }).strict(),
};

const string = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const choice = (values: readonly string[]) => ({ ...string(), enum: values });
const boolean = { type: "boolean" };
const number = (description: string) => ({ type: "integer", description });
const player = string("Speaker name; omit if unspecified.");

export const musicDeclarations = [
  declareMusic("music_play", "Find and play music. Omit query for music without a title; use wave for Yandex My Wave.", {
    query: string("Title without artist or version qualifiers."), artist: string("Artist name; for an unnamed album, supply only the artist."), media_type: choice(mediaTypes),
    version: choice(trackVersions), player, provider: string("Only if an explicit music source was requested."),
  }),
  declareMusic("music_control", "Control playback. For transfer, name the destination.", {
    action: choice(controlActions), player, target_player: player, position: number("Seek position in seconds."),
    enabled: boolean, repeat: choice(repeatModes),
  }, ["action"]),
  declareMusic("music_volume", "Adjust speaker volume or mute. Set needs level; up/down use level as step.", {
    action: choice(volumeActions), player, level: number("Volume or step in percentage points."),
  }, ["action"]),
  declareMusic("music_status", "Read current music or speaker status. Set list_players only to list speakers.", {
    player, list_players: boolean,
  }),
];

export const DIRECT_MUSIC_INSTRUCTION =
  "Use music_* for simple music requests. Delegate complex sequences or memory-based selection normally. "
  + "Keep confirmations short in the user's language. Never retry or delegate a failed music call yourself; "
  + "the gateway handles safe fallback. If outcome is unknown, explain briefly and check status if needed.";

function declareMusic(name: DirectMusicTool, description: string, properties: Record<string, unknown>, required: string[] = []) {
  return { name, description, parametersJsonSchema: { type: "object", properties, required, additionalProperties: false } };
}
