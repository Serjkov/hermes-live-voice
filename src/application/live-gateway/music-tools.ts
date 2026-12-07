import { z } from "zod/v3";
import { isDirectMusicTool, type DirectMusicTool } from "./ports/direct-music.port.js";

const mediaTypes = ["track", "artist", "album", "playlist", "radio", "favorites", "wave", "genre"] as const;
const controlActions = ["pause", "resume", "stop", "next", "previous", "shuffle", "repeat", "seek", "transfer"] as const;
const volumeActions = ["set", "up", "down", "mute", "unmute"] as const;
const repeatModes = ["off", "one", "all"] as const;
const trackVersions = ["original", "karaoke", "live", "remix", "cover", "remaster"] as const;
const queueModes = ["replace", "add", "next"] as const;
const text = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u).optional();
const integer = z.number().int().safe().optional();
const reportResult = z.boolean().optional();
const confirmRetry = z.boolean().optional();

export const musicInputs = {
  music_play: z.object({
    query: text, artist: text, album: text, media_type: z.enum(mediaTypes).optional(),
    player: text, provider: text, personal: z.boolean().optional(), version: z.enum(trackVersions).optional(), mode: z.enum(queueModes).optional(),
    report_result: reportResult, confirm_retry: confirmRetry,
  }).strict(),
  music_control: z.object({
    action: z.enum(controlActions), player: text, target_player: text, position: integer,
    enabled: z.boolean().optional(), repeat: z.enum(repeatModes).optional(), report_result: reportResult, confirm_retry: confirmRetry,
  }).strict(),
  music_volume: z.object({ action: z.enum(volumeActions), player: text, level: integer, report_result: reportResult, confirm_retry: confirmRetry }).strict(),
  music_status: z.object({ player: text, list_players: z.boolean().optional(), queue: z.boolean().optional(), resolve_pending: z.boolean().optional() }).strict(),
};

const string = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const choice = (values: readonly string[]) => ({ ...string(), enum: values });
const boolean = { type: "boolean" };
const number = (description: string) => ({ type: "integer", description });
const player = string("Speaker name; omit if unspecified.");
const confirm = { ...boolean, description: "Only after the user explicitly confirms a retry despite possible prior execution." };

export const musicDeclarations = [
  declareMusic("music_play", "Find and play music.", {
    query: string("Title without artist or version qualifiers. Omit only for default playback, wave, favorites, or artist/album selection by artist."),
    artist: string("Artist name; for an unnamed album set media_type=album and omit query."),
    album: string("Album containing the requested track; track searches only."), media_type: choice(mediaTypes),
    version: { ...choice(trackVersions), description: "Track searches only." },
    mode: { ...choice(queueModes), description: "Replace (default), append, or insert next. Untitled default playback only supports replace." },
    player, provider: string("Explicit source or account ID."), personal: { ...boolean, description: "User's own playlist." }, confirm_retry: confirm,
  }),
  declareMusic("music_control", "Control playback. Seek acceptance does not verify the actual position.", {
    action: choice(controlActions), player, target_player: string("Destination speaker; required for transfer."),
    position: number("Nonnegative seconds; required for seek."),
    enabled: { ...boolean, description: "Required for shuffle." },
    repeat: { ...choice(repeatModes), description: "Required for repeat." }, confirm_retry: confirm,
  }, ["action"]),
  declareMusic("music_volume", "Adjust speaker volume or mute. Set needs level; up/down use level as step.", {
    action: choice(volumeActions), player, level: number("Volume or step in percentage points."), confirm_retry: confirm,
  }, ["action"]),
  declareMusic("music_status", "Read current music or speaker status. Set list_players only to list speakers.", {
    player, list_players: { ...boolean, description: "Incompatible with queue=true or resolve_pending=true." },
    queue: { ...boolean, description: "Read the queue and upcoming items." },
    resolve_pending: { ...boolean, description: "Only if the user explicitly accepts the uncertainty and asks to move on without replaying it." },
  }),
];

export const DIRECT_MUSIC_INSTRUCTION =
  "Use music_* for supported music steps. If selection needs memory, delegate only the lookup, then play the exact match once. "
  + "Call music actions without a spoken preamble. Keep any feedback short in the user's language. "
  + "The gateway may fall back to an interactive read or hand off a safe pre-write failure in the background. Never retry or reroute a failed call yourself. "
  + "Distinguish confirmed effects, accepted handoffs, errors, and unknown outcomes. If a command may have run, explain the uncertainty and check music_status before repeating it.";

export const SILENT_MUSIC_SUCCESS_INSTRUCTION =
  "For music_play, music_control and music_volume, say nothing about a confirmed success (confirmed=true) "
  + "unless the user explicitly asks to hear the result; then set report_result=true and briefly say the result after it arrives. "
  + "Still answer reads, errors, ambiguities, unknown outcomes, handoffs, and other parts of a combined request.";

export function isMusicAction(name: string): boolean {
  return isDirectMusicTool(name) && name !== "music_status";
}

export function describeMusicTool(tool: typeof musicDeclarations[number], silentSuccess: boolean) {
  if (!isMusicAction(tool.name) || !silentSuccess) return tool;
  return {
    ...tool,
    parametersJsonSchema: {
      ...tool.parametersJsonSchema,
      properties: {
        ...tool.parametersJsonSchema.properties,
        report_result: { ...boolean, description: "True only if the user explicitly asks to hear the result." },
      },
    },
  };
}

function declareMusic(name: DirectMusicTool, description: string, properties: Record<string, unknown>, required: string[] = []) {
  return { name, description, parametersJsonSchema: { type: "object", properties, required, additionalProperties: false } };
}
