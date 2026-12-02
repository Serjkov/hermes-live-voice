export const DIRECT_MUSIC_TOOLS = ["music_play", "music_control", "music_volume", "music_status"] as const;
export type DirectMusicTool = typeof DIRECT_MUSIC_TOOLS[number];

export function isDirectMusicTool(name: string): name is DirectMusicTool {
  return DIRECT_MUSIC_TOOLS.some((tool) => tool === name);
}

export interface DirectMusicSession {
  execute(tool: DirectMusicTool, args: Record<string, unknown>, signal: AbortSignal): Promise<DirectMusicResult>;
}

export interface DirectMusicResult {
  response: Record<string, unknown>;
  /** Present only when no mutation has been dispatched. Built from validated input. */
  fallbackRequest?: string;
  metrics: {
    playerMs: number;
    searchMs: number;
    commandMs: number;
    mcpCalls: number;
  };
}
