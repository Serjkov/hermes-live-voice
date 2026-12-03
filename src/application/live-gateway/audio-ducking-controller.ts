import type { AppConfig } from "../../config.js";
import type { Logger } from "../../logger.js";
import type { PlayerVolumePort, PlayerVolumeSnapshot, SetPlayerLevel, VoiceVolumePolicy } from "./ports/player-volume.port.js";
import { AudioDuckingSession } from "./audio-ducking-session.js";

type Settings = NonNullable<AppConfig["audioDucking"]>;
type Volume = { user: number; applied: number };
type VolumeHold = Volume & {
  previous?: Volume;
  feedbackLevels?: ReadonlySet<number>;
  isAcknowledged?: boolean;
  isFeedbackPending?: boolean;
  restore?: "feedback_missing" | "sent" | "acknowledged";
};
type PlayerHold = {
  owners: Set<symbol>;
  revision: number;
  volume?: VolumeHold;
  pending?: Promise<void>;
  cancelFeedbackWait?: () => void;
};

// Music Assistant 2.10 keeps commanded volume targets for two seconds while device feedback catches up.
const VOLUME_FEEDBACK_MS = 2_000;
const VOLUME_FEEDBACK_POLL_MS = 200;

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
    if (hold?.volume?.restore && player.volume === hold.volume.applied) {
      return hold.volume.restore === "acknowledged" && !getUnsafePlayerReason(player) ? hold.volume.user : undefined;
    }
    return (hold && this.matchVolume(hold, player)?.user) ?? player.volume;
  }

  async setUserLevel(playerId: string, level: number, setLevel: SetPlayerLevel): Promise<void> {
    const hold = this.holds.get(playerId);
    const previous = hold?.volume?.restore ? undefined : hold?.volume;
    if (!hold || !hold.owners.size || !previous) {
      await setLevel(level, () => { if (hold) hold.volume = undefined; });
      return;
    }
    const applied = this.reduce(level);
    if (previous.applied === applied) {
      previous.user = level;
      return;
    }
    const next: VolumeHold = {
      user: level, applied, previous,
      feedbackLevels: new Set([...(previous.feedbackLevels ?? []), previous.applied]),
    };
    await setLevel(applied, () => { hold.volume = next; });
    next.isAcknowledged = true;
  }

  private schedule(playerId: string, hold: PlayerHold, activatedAt?: number): Promise<void> {
    const revision = ++hold.revision;
    hold.cancelFeedbackWait?.();
    const isCurrent = () => revision === hold.revision;
    const pending = this.reconcile(playerId, hold, isCurrent, activatedAt).finally(() => {
      if (isCurrent() && hold.owners.size === 0 && !hold.volume?.restore && !hold.volume?.isFeedbackPending) {
        this.holds.delete(playerId);
      }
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
      const feedbackDeadline = Date.now() + VOLUME_FEEDBACK_MS;
      while (await this.updateVolume(playerId, hold, isCurrent, isDucking, activatedAt)) {
        const remaining = feedbackDeadline - Date.now();
        if (!isCurrent() || remaining <= 0) {
          if (isCurrent()) {
            if (!isDucking && hold.volume) hold.volume.restore = "feedback_missing";
            this.logger.debug("Audio ducking volume feedback still pending", { playerId, isDucking });
          }
          break;
        }
        await this.waitForVolumeFeedback(hold, Math.min(remaining, VOLUME_FEEDBACK_POLL_MS));
        if (!isCurrent()) break;
      }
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

  private async updateVolume(
    playerId: string, hold: PlayerHold, isCurrent: () => boolean, isDucking: boolean, activatedAt?: number,
  ): Promise<boolean> {
    let shouldRetry = false;
    await this.music.withPlayerVolume(playerId, async (player, setLevel) => {
      if (!isCurrent()) return;
      if (!player) {
        this.logger.debug(isDucking ? "Audio ducking skipped" : "Audio ducking restore skipped", {
          playerId, reason: "player_unavailable",
        });
        return;
      }
      const current = hold.volume;
      if (current?.restore && player.volume === current.applied) {
        this.traceVolumeFeedback(current, player, current.user);
        shouldRetry = isDucking && !getUnsafePlayerReason(player);
        return;
      }
      if (!isDucking && current?.isAcknowledged && !current.restore && isAwaitingDuckingFeedback(current, player)) {
        this.traceVolumeFeedback(current, player, current.applied);
        shouldRetry = true;
        return;
      }
      const volume = this.matchVolume(hold, player);
      if (isDucking) {
        if (!volume) await this.applyDucking(hold, player, setLevel, isCurrent, activatedAt);
      } else if (volume) {
        if (volume.user !== volume.applied) await this.restoreVolume(volume, playerId, setLevel, isCurrent);
        else hold.volume = undefined;
      }
    });
    return shouldRetry;
  }

  private traceVolumeFeedback(volume: VolumeHold, player: PlayerVolumeSnapshot, expectedVolume: number): void {
    if (volume.isFeedbackPending) return;
    volume.isFeedbackPending = true;
    this.logger.debug("Audio ducking awaiting volume feedback", {
      ...describePlayerVolume(player), expectedVolume, operation: volume.restore ? "restore" : "duck",
    });
  }

  private waitForVolumeFeedback(hold: PlayerHold, waitMs: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        hold.cancelFeedbackWait = undefined;
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      hold.cancelFeedbackWait = finish;
    });
  }

  private async applyDucking(
    hold: PlayerHold, player: PlayerVolumeSnapshot, setLevel: SetPlayerLevel, isCurrent: () => boolean, activatedAt?: number,
  ): Promise<void> {
    const user = player.volume;
    const unsafeReason = getUnsafePlayerReason(player);
    const reason = unsafeReason ?? (player.state === "playing" ? getLevelSkipReason(user) : "player_not_playing");
    if (reason || user === undefined) {
      this.logger.debug("Audio ducking skipped", { ...describePlayerVolume(player), reason });
      return;
    }
    const applied = this.reduce(user);
    const started = performance.now();
    const volume: VolumeHold = { user, applied, feedbackLevels: new Set([user]) };
    await setLevel(applied, () => {
      assertCurrent(isCurrent);
      // A timed-out POST may have changed the player; keep the two values for a fresh comparison.
      hold.volume = volume;
    });
    volume.isAcknowledged = true;
    this.logger.debug("Audio ducking volume command acknowledged", {
      playerId: player.id, userVolume: user, duckedVolume: applied, commandMs: Math.round(performance.now() - started),
      ...(activatedAt === undefined ? {} : { sinceActivationMs: Date.now() - activatedAt }),
    });
  }

  private async restoreVolume(volume: VolumeHold, playerId: string, setLevel: SetPlayerLevel, isCurrent: () => boolean): Promise<void> {
    const started = performance.now();
    await setLevel(volume.user, () => {
      assertCurrent(isCurrent);
      volume.restore = "sent";
    });
    volume.restore = "acknowledged";
    this.logger.debug("Audio ducking restore command acknowledged", {
      playerId, volume: volume.user, commandMs: Math.round(performance.now() - started),
    });
  }

  private matchVolume(hold: PlayerHold, player: PlayerVolumeSnapshot): VolumeHold | undefined {
    const volume = hold.volume;
    if (!volume) return undefined;
    if (volume.restore) {
      if (player.volume === undefined || getUnsafePlayerReason(player)) return undefined;
      hold.volume = undefined;
      this.logger.debug("Audio ducking restore feedback settled", {
        ...describePlayerVolume(player),
        expectedVolume: volume.user,
        matchesRestore: player.volume === volume.user,
      });
      return undefined;
    }
    if (!getUnsafePlayerReason(player)) {
      if (player.volume === volume.applied) {
        volume.isFeedbackPending = false;
        volume.feedbackLevels = undefined;
        volume.previous = undefined;
        return volume;
      }
      if (volume.isAcknowledged && isAwaitingDuckingFeedback(volume, player)) return volume;
      if (volume.previous && player.volume === volume.previous.applied) {
        hold.volume = { user: volume.previous.user, applied: volume.previous.applied };
        return hold.volume;
      }
    }
    hold.volume = undefined;
    this.logger.debug("Audio ducking restore skipped", {
      ...describePlayerVolume(player),
      expectedVolume: volume.applied,
      reason: getUnsafePlayerReason(player) ?? (player.volume === undefined ? "volume_unavailable" : "volume_changed"),
    });
    return undefined;
  }

  private reduce(level: number): number {
    return Math.floor(level * this.settings.volumePercent / 100);
  }
}

function getUnsafePlayerReason(player: PlayerVolumeSnapshot): string | undefined {
  if (player.isGroup) return "group_restore_unsafe";
  if (player.isGroupMember || player.state === "synced") return "player_grouped";
  if (player.isVolumeScopeUnknown) return "volume_scope_unknown";
  if (player.state === undefined) return "playback_state_unknown";
  if (player.powered === false) return "player_powered_off";
  if (player.muted === true) return "player_muted";
  if (player.canSetVolume === false) return "volume_tool_unavailable";
}

function describePlayerVolume(player: PlayerVolumeSnapshot) {
  return {
    playerId: player.id,
    state: player.state ?? null,
    volume: player.volume ?? null,
    powered: player.powered ?? null,
    muted: player.muted ?? null,
    isGroup: player.isGroup ?? null,
    isGroupMember: player.isGroupMember ?? null,
  };
}

function getLevelSkipReason(volume: number | undefined): string | undefined {
  if (volume === undefined) return "volume_unavailable";
  if (!Number.isInteger(volume) || volume < 0 || volume > 100) return "volume_invalid";
  if (volume === 0) return "volume_zero";
}

function isAwaitingDuckingFeedback(volume: VolumeHold, player: PlayerVolumeSnapshot): boolean {
  if (getUnsafePlayerReason(player) || player.volume === undefined || player.volume === volume.applied) return false;
  return volume.feedbackLevels?.has(player.volume) === true;
}

function assertCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new SupersededVolumeChange();
}
