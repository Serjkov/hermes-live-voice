export interface PlayerVolumeSnapshot {
  id: string;
  state?: string;
  volume?: number;
  muted?: boolean;
  powered?: boolean;
  isGroup?: boolean;
  isGroupMember?: boolean;
  isVolumeScopeUnknown?: boolean;
  canSetVolume?: boolean;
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
  getVolumeStatus?(player: PlayerVolumeSnapshot): {
    user_volume?: number;
    temporary_volume?: number;
    volume_restore_unconfirmed?: boolean;
  };
  setUserLevel(player: PlayerVolumeSnapshot, level: number, setLevel: SetPlayerLevel): Promise<void>;
  refresh(playerId: string): void;
}
