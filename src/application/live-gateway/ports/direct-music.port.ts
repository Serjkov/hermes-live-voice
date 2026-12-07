export const DIRECT_MUSIC_TOOLS = ["music_play", "music_control", "music_volume", "music_status"] as const;
export type DirectMusicTool = typeof DIRECT_MUSIC_TOOLS[number];

export function isDirectMusicTool(name: string): name is DirectMusicTool {
  return DIRECT_MUSIC_TOOLS.some((tool) => tool === name);
}

export interface DirectMusicSession {
  execute(tool: DirectMusicTool, args: Record<string, unknown>, signal: AbortSignal, requireDelivery?: boolean): Promise<DirectMusicResult>;
  setDevicePlayer(playerId: string): void;
  hasUnconfirmedMutation(): boolean;
}

export interface DirectMusicResult {
  response: Record<string, unknown>;
  /** Present only when no mutation has been dispatched. Built from validated input. */
  fallbackRequest?: string;
  /** Durable target identities for a pending Hermes mutation, empty for reads. */
  fallbackTargets?: readonly string[];
  /** Clear a confirmed operation only once its receipt reached the current provider. */
  acknowledge?: () => void;
  /** Prevent a delayed Hermes mutation from overtaking Direct Music. */
  releaseFallback?: (outcome?: "unconfirmed") => void;
  metrics: {
    playerMs: number;
    searchMs: number;
    commandMs: number;
    mcpCalls: number;
  };
}
