import type { AppConfig } from "../../config.js";
import type { Logger } from "../../logger.js";
import type { PlayerVolumePort, PlayerVolumeSnapshot, SetPlayerLevel, VoiceVolumePolicy } from "./ports/player-volume.port.js";
import { AudioDuckingSession } from "./audio-ducking-session.js";

type Settings = NonNullable<AppConfig["audioDucking"]>;
type Volume = { user: number; applied: number };
type VolumeHold = Volume & { previous?: Volume; isRestoreUnconfirmed?: boolean };
type PlayerHold = {
  owners: Set<symbol>;
  revision: number;
  volume?: VolumeHold;
  pending?: Promise<void>;
};

class SupersededVolumeChange extends Error {}

export class AudioDuckingController implements VoiceVolumePolicy {
  private readonly holds = new Map<string, PlayerHold>();

  constructor(private readonly settings: Settings, private readonly music: PlayerVolumePort, private readonly logger: Logger) {}

  createSession(sessionId: string): AudioDuckingSession {
    return new AudioDuckingSession(this, this.settings, this.logger, sessionId);
  }

  acquire(playerId: string, owner: symbol, activatedAt: number): void {
    let hold = this.holds.get(playerId);
    if (!hold) {
      hold = { owners: new Set(), revision: 0 };
      this.holds.set(playerId, hold);
    }
    const isFirst = hold.owners.size === 0;
    hold.owners.add(owner);
    if (isFirst) this.schedule(playerId, hold, activatedAt);
  }

  release(playerId: string, owner: symbol): Promise<void> | undefined {
    const hold = this.holds.get(playerId);
    if (!hold?.owners.delete(owner) || hold.owners.size > 0) return;
    return this.schedule(playerId, hold);
  }

  async close(): Promise<void> {
    await Promise.all([...this.holds].map(([playerId, hold]) => {
      if (!hold.owners.size) return hold.pending;
      hold.owners.clear();
      return this.schedule(playerId, hold);
    }));
  }

  getUserLevel(player: PlayerVolumeSnapshot): number | undefined {
    const hold = this.holds.get(player.id);
    return (hold && this.matchVolume(hold, player)?.user) ?? player.volume;
  }

  async setUserLevel(playerId: string, level: number, setLevel: SetPlayerLevel): Promise<void> {
    const hold = this.holds.get(playerId);
    const previous = hold?.volume;
    if (!hold || !hold.owners.size || !previous) {
      await setLevel(level, () => { if (hold) hold.volume = undefined; });
      return;
    }
    const applied = this.reduce(level);
    if (previous.applied === applied) {
      hold.volume = { user: level, applied };
      return;
    }
    const next: VolumeHold = { user: level, applied, previous };
    await setLevel(applied, () => { hold.volume = next; });
    next.previous = undefined;
  }

  private schedule(playerId: string, hold: PlayerHold, activatedAt?: number): Promise<void> {
    const revision = ++hold.revision;
    const isCurrent = () => revision === hold.revision;
    const pending = this.reconcile(playerId, hold, isCurrent, activatedAt).finally(() => {
      if (isCurrent() && hold.owners.size === 0) this.holds.delete(playerId);
    });
    hold.pending = pending;
    return pending;
  }

  private async reconcile(playerId: string, hold: PlayerHold, isCurrent: () => boolean, activatedAt?: number): Promise<void> {
    // Let an in-flight transaction settle before deciding whether there is anything to restore.
    await hold.pending;
    if (!isCurrent() || (!hold.owners.size && !hold.volume)) return;
    const isDucking = hold.owners.size > 0;
    try {
      await this.updateVolume(playerId, hold, isCurrent, isDucking, activatedAt);
    } catch (error) {
      if (!isCurrent() || error instanceof SupersededVolumeChange) return;
      this.logger.warn("Audio ducking MCP operation failed", { playerId, operation: isDucking ? "duck" : "restore" });
      if (isDucking || !hold.volume) return;
      // One bounded reconciliation on failure. If a restore went on the wire,
      // re-read for diagnosis, but never repeat that unconfirmed write.
      try {
        await this.updateVolume(playerId, hold, isCurrent, false);
      } catch (retryError) {
        if (!(retryError instanceof SupersededVolumeChange)) {
          this.logger.warn("Audio ducking could not reconcile volume", { playerId });
        }
      }
    }
  }

  private updateVolume(
    playerId: string, hold: PlayerHold, isCurrent: () => boolean, isDucking: boolean, activatedAt?: number,
  ): Promise<void> {
    return this.music.withPlayerVolume(playerId, async (player, setLevel) => {
      if (!isCurrent()) return;
      if (!player) {
        this.logger.debug("Audio ducking skipped", { playerId, reason: "player_unavailable" });
        return;
      }
      const previous = hold.volume;
      const volume = this.matchVolume(hold, player);
      if (isDucking) {
        // After an overlapping restore, a stale report can still show the ducked
        // level. Only start afresh when the original level is visible again.
        if (!previous || (previous.isRestoreUnconfirmed && player.volume === previous.user)) {
          await this.applyDucking(hold, player, setLevel, isCurrent, activatedAt);
        }
      } else if (volume) {
        if (volume.user !== volume.applied) await this.restoreVolume(volume, playerId, setLevel, isCurrent);
        if (isCurrent()) hold.volume = undefined;
      }
    });
  }

  private async applyDucking(
    hold: PlayerHold, player: PlayerVolumeSnapshot, setLevel: SetPlayerLevel, isCurrent: () => boolean, activatedAt?: number,
  ): Promise<void> {
    const user = player.volume;
    if (player.state !== "playing" || !isSafeToChange(player) || user === undefined || !Number.isInteger(user) || user <= 0 || user > 100) {
      this.logger.debug("Audio ducking skipped", { playerId: player.id, reason: "player_not_playing_or_volume_unsafe" });
      return;
    }
    const applied = this.reduce(user);
    if (applied >= user) return;
    const started = performance.now();
    await setLevel(applied, () => {
      assertCurrent(isCurrent);
      // A timed-out POST may have changed the player; keep the two values for a fresh comparison.
      hold.volume = { user, applied };
    });
    this.logger.debug("Audio ducking volume command acknowledged", {
      playerId: player.id, userVolume: user, duckedVolume: applied, commandMs: Math.round(performance.now() - started),
      ...(activatedAt === undefined ? {} : { sinceActivationMs: Date.now() - activatedAt }),
    });
  }

  private async restoreVolume(volume: VolumeHold, playerId: string, setLevel: SetPlayerLevel, isCurrent: () => boolean): Promise<void> {
    const started = performance.now();
    await setLevel(volume.user, () => {
      assertCurrent(isCurrent);
      volume.isRestoreUnconfirmed = true;
    });
    this.logger.debug("Audio ducking restored volume", { playerId, volume: volume.user, commandMs: Math.round(performance.now() - started) });
  }

  private matchVolume(hold: PlayerHold, player: PlayerVolumeSnapshot): VolumeHold | undefined {
    const volume = hold.volume;
    if (!volume) return undefined;
    if (!volume.isRestoreUnconfirmed && isSafeToChange(player)) {
      if (player.volume === volume.applied) {
        volume.previous = undefined;
        return volume;
      }
      if (volume.previous && player.volume === volume.previous.applied) {
        hold.volume = { user: volume.previous.user, applied: volume.previous.applied };
        return hold.volume;
      }
    }
    hold.volume = undefined;
    this.logger.debug("Audio ducking restore skipped", {
      playerId: player.id,
      reason: getRestoreSkipReason(player, volume),
    });
    return undefined;
  }

  private reduce(level: number): number {
    return Math.floor(level * this.settings.volumePercent / 100);
  }
}

function isSafeToChange(player: PlayerVolumeSnapshot): boolean {
  return player.state !== undefined && player.state !== "synced"
    && player.powered !== false && player.muted !== true && player.isGroup !== true;
}

function getRestoreSkipReason(player: PlayerVolumeSnapshot, volume: VolumeHold): string {
  if (volume.isRestoreUnconfirmed) {
    return player.volume === volume.user ? "restore_already_applied" : "restore_unconfirmed";
  }
  return isSafeToChange(player) ? "volume_changed" : "player_state_unsafe";
}

function assertCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new SupersededVolumeChange();
}
