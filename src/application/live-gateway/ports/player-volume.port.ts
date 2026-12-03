export interface PlayerVolumeSnapshot {
  id: string;
  state?: string;
  volume?: number;
  muted?: boolean;
  powered?: boolean;
  isGroup?: boolean;
}

export interface PlayerVolumePort {
  withPlayerVolume(
    playerId: string,
    operation: (player: PlayerVolumeSnapshot | undefined, setLevel: SetPlayerLevel) => Promise<void>,
  ): Promise<void>;
}

export type SetPlayerLevel = (level: number, beforeSend: () => void) => Promise<void>;

export interface VoiceVolumePolicy {
  getUserLevel(player: PlayerVolumeSnapshot): number | undefined;
  setUserLevel(playerId: string, level: number, setLevel: SetPlayerLevel): Promise<void>;
}
