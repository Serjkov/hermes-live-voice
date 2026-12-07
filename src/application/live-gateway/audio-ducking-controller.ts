import type { AppConfig } from "../../config.js";
import type { Logger } from "../../logger.js";
import type { DuckingJournal, DuckingVolumeRecord } from "./ports/ducking-journal.port.js";
import type { PlayerVolumePort, PlayerVolumeSnapshot, SetPlayerLevel, VoiceVolumePolicy } from "./ports/player-volume.port.js";
import { AudioDuckingSession } from "./audio-ducking-session.js";

type Settings = NonNullable<AppConfig["audioDucking"]>;
type PlayerHold = {
  owners: Set<symbol>;
  revision: number;
  volume?: DuckingVolumeRecord;
  isObserved: boolean;
  isAcknowledged: boolean;
  isOverridden: boolean;
  retryUntil: number;
  pending?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
};

const FEEDBACK_POLL_MS = 200;
const RETRY_POLL_MS = 1_000;
const FEEDBACK_WINDOW_MS = 2_000;
const RETRY_WINDOW_MS = 12_000;
const ACTIVE_PLAYER_POLL_MS = 3_000;
// An old coincidence between a player level and a journal entry is not
// sufficient evidence to change the current volume after an outage or restart.
const MAX_RESTORE_AGE_MS = 10 * 60_000;

class SupersededVolumeChange extends Error {}

export class AudioDuckingController implements VoiceVolumePolicy {
  private readonly holds = new Map<string, PlayerHold>();
  private isClosed = false;
  private isJournalUnavailable = false;

  constructor(
    private readonly settings: Settings,
    private readonly music: PlayerVolumePort,
    private readonly logger: Logger,
    private readonly journal?: DuckingJournal,
  ) {}

  async load(): Promise<void> {
    try {
      const volumes = await this.journal?.load();
      const configured = new Set(Object.values(this.settings.players));
      for (const [playerId, volume] of volumes ?? []) {
        if (configured.has(playerId)) this.holds.set(playerId, { ...this.newHold(), volume });
      }
    } catch {
      this.isJournalUnavailable = true;
      this.logger.warn("Audio ducking disabled: could not read its volume journal");
    }
  }

  recover(): void {
    for (const [playerId, hold] of this.holds) void this.schedule(playerId, hold);
  }

  createSession(sessionId: string): AudioDuckingSession {
    return new AudioDuckingSession(this, this.settings, this.logger, sessionId);
  }

  acquire(playerId: string, owner: symbol, activatedAt: number): void {
    if (this.isClosed || this.isJournalUnavailable) return;
    const hold = this.holds.get(playerId) ?? this.newHold();
    this.holds.set(playerId, hold);
    const isFirst = hold.owners.size === 0;
    hold.owners.add(owner);
    if (isFirst) {
      hold.isOverridden = false;
      void this.schedule(playerId, hold, activatedAt);
    } else this.refresh(playerId);
  }

  release(playerId: string, owner: symbol): Promise<void> | undefined {
    const hold = this.holds.get(playerId);
    if (!hold?.owners.delete(owner) || hold.owners.size > 0) return;
    return this.schedule(playerId, hold);
  }

  refresh(playerId: string): void {
    const hold = this.holds.get(playerId);
    if (this.isClosed || !hold?.owners.size || hold.isOverridden || hold.pending) return;
    if (!hold.volume || hold.volume.phase !== "duck" || !hold.isObserved) {
      void this.schedule(playerId, hold);
    }
  }

  async close(): Promise<void> {
    this.isClosed = true;
    await Promise.all([...this.holds].map(([playerId, hold]) => {
      hold.owners.clear();
      return this.schedule(playerId, hold);
    }));
    this.holds.clear();
  }

  getUserLevel(player: PlayerVolumeSnapshot): number | undefined {
    const hold = this.holds.get(player.id);
    const volume = hold?.volume;
    if (!hold || !volume || !matchesTarget(volume, player)) return player.volume;
    if (this.canUseDuckedBase(hold, volume, player)) return volume.user;
    // A previous target may be delayed feedback or a deliberate new level.
    // A relative command cannot safely choose between the two baselines.
    return undefined;
  }

  getVolumeStatus(player: PlayerVolumeSnapshot) {
    const hold = this.holds.get(player.id);
    const volume = hold?.volume;
    const matchesTemporary = volume !== undefined && matchesTarget(volume, player);
    return {
      user_volume: this.getUserLevel(player),
      ...(matchesTemporary ? { temporary_volume: player.volume } : {}),
      ...(matchesTemporary && (volume.phase !== "duck" || !hold?.owners.size)
        ? { volume_restore_unconfirmed: true } : {}),
    };
  }

  async setUserLevel(player: PlayerVolumeSnapshot, level: number, setLevel: SetPlayerLevel): Promise<void> {
    const hold = this.holds.get(player.id);
    const previous = hold?.volume;
    if (!hold || !previous) {
      await setLevel(level, () => { if (hold) hold.isOverridden = true; });
      return;
    }
    if (!hold.owners.size || !this.canUseDuckedBase(hold, previous, player)) {
      // An explicit choice takes precedence over pending automation, even
      // when an earlier write could still complete on the remote side.
      const replacement = { ...previous, user: level, phase: "restore" as const, writtenAt: Date.now() };
      await this.writeLevel(player.id, hold, replacement, level, setLevel);
      hold.isOverridden = true;
      if (level === previous.applied || level === previous.previousApplied) await this.saveVolume(player.id, hold, undefined);
      return;
    }
    const applied = this.reduce(level);
    const next = { user: level, applied, phase: "duck" as const, writtenAt: Date.now() };
    if (applied === previous.applied) {
      const wasObserved = hold.isObserved;
      const wasAcknowledged = hold.isAcknowledged;
      await this.saveVolume(player.id, hold, next);
      hold.isObserved = wasObserved;
      hold.isAcknowledged = wasAcknowledged;
      return;
    }
    await this.writeLevel(player.id, hold, { ...next, previousApplied: previous.applied }, applied, setLevel);
  }

  private newHold(): PlayerHold {
    return { owners: new Set(), revision: 0, isObserved: false, isAcknowledged: false, isOverridden: false, retryUntil: 0 };
  }

  private canUseDuckedBase(hold: PlayerHold, volume: DuckingVolumeRecord, player: PlayerVolumeSnapshot): boolean {
    return volume.phase === "duck" && player.volume === volume.applied && (hold.isObserved || hold.isAcknowledged)
      && !isStale(volume) && !getUnsafePlayerReason(player);
  }

  private schedule(playerId: string, hold: PlayerHold, activatedAt?: number): Promise<void> {
    clearTimeout(hold.retry);
    hold.retry = undefined;
    hold.retryUntil = Date.now() + RETRY_WINDOW_MS;
    const previous = hold.pending;
    const revision = ++hold.revision;
    const isCurrent = () => revision === hold.revision;
    const pending = Promise.resolve(previous).then(() => this.reconcile(playerId, hold, isCurrent, activatedAt));
    hold.pending = pending;
    return pending;
  }

  private async reconcile(playerId: string, hold: PlayerHold, isCurrent: () => boolean, activatedAt?: number): Promise<void> {
    if (!isCurrent()) return;
    let retryMs: number | undefined;
    const isDucking = hold.owners.size > 0;
    try {
      if ((hold.volume || (isDucking && !hold.isOverridden)) && !this.isJournalUnavailable) {
        await this.music.withPlayerVolume(playerId, async (player, setLevel) => {
          if (isCurrent()) retryMs = await this.updateVolume(playerId, hold, player, setLevel, isCurrent, activatedAt);
        });
      }
    } catch (error) {
      if (isCurrent() && !(error instanceof SupersededVolumeChange)) {
        this.logger.warn("Audio ducking MCP operation failed", { playerId, operation: isDucking ? "duck" : "restore" });
        retryMs = RETRY_POLL_MS;
      }
    } finally {
      if (isCurrent()) {
        hold.pending = undefined;
        if (!hold.owners.size && !hold.volume) this.holds.delete(playerId);
        else if (!this.isClosed && retryMs !== undefined) this.retry(playerId, hold, isCurrent, retryMs);
      }
    }
  }

  private retry(playerId: string, hold: PlayerHold, isCurrent: () => boolean, retryMs: number): void {
    const remaining = hold.retryUntil - Date.now();
    const isWaitingForPlayback = hold.owners.size > 0 && !hold.volume && !hold.isOverridden;
    if (remaining <= 0 && !isWaitingForPlayback) {
      if (hold.volume) this.logger.debug("Audio ducking reconciliation deferred", { playerId, phase: hold.volume.phase });
      return;
    }
    // A long active turn may start with a silent or disconnected player.
    // Keep checking at a lower rate, but stop as soon as the last owner leaves.
    const waitMs = remaining > 0 ? Math.min(retryMs, remaining) : ACTIVE_PLAYER_POLL_MS;
    hold.retry = setTimeout(() => {
      hold.retry = undefined;
      hold.pending = Promise.resolve().then(() => this.reconcile(playerId, hold, isCurrent));
    }, waitMs);
    hold.retry.unref?.();
  }

  private async updateVolume(
    playerId: string, hold: PlayerHold, player: PlayerVolumeSnapshot | undefined, setLevel: SetPlayerLevel,
    isCurrent: () => boolean, activatedAt?: number,
  ): Promise<number | undefined> {
    const volume = hold.volume;
    const isDucking = hold.owners.size > 0;
    const unsafeReason = player ? getUnsafePlayerReason(player) : "player_unavailable";
    if (!player || unsafeReason || !isValidLevel(player.volume)) {
      this.traceSkipped(playerId, player, volume, unsafeReason ?? "volume_unavailable");
      return RETRY_POLL_MS;
    }
    if (volume) {
      const matchesApplied = player.volume === volume.applied;
      const isInFeedbackWindow = Date.now() - volume.writtenAt < FEEDBACK_WINDOW_MS;
      const feedbackPollMs = isInFeedbackWindow ? FEEDBACK_POLL_MS : RETRY_POLL_MS;
      if (volume.phase === "conflict") {
        if (matchesTarget(volume, player) || Date.now() - volume.writtenAt < RETRY_WINDOW_MS) return feedbackPollMs;
        await this.saveVolume(playerId, hold, undefined);
        hold.isOverridden = true;
      } else if (volume.phase === "restore") {
        if (matchesTarget(volume, player) && player.volume !== volume.user) return feedbackPollMs;
        await this.saveVolume(playerId, hold, undefined);
        this.logger.debug("Audio ducking restore feedback settled", { playerId, matchesRestore: player.volume === volume.user });
        if (player.volume !== volume.user) hold.isOverridden = true;
      } else if (matchesApplied) {
        return this.handleAppliedVolume(playerId, hold, volume, setLevel, isCurrent, isDucking);
      } else if (!hold.isObserved && (player.volume === volume.user || player.volume === volume.previousApplied)) {
        // A later wake may retry from the original full level, never from a
        // possible temporary target. This does not multiply the attenuation.
        if (activatedAt !== undefined && player.volume === volume.user && !isInFeedbackWindow) {
          return this.applyDucking(player, player.volume, hold, setLevel, isCurrent, activatedAt);
        }
        return feedbackPollMs;
      } else {
        hold.isOverridden = true;
        this.traceSkipped(playerId, player, volume, "volume_changed");
        if (!hold.isObserved && Date.now() - volume.writtenAt < RETRY_WINDOW_MS) {
          // A manual change supersedes the older baseline. Keep tracking the
          // unconfirmed target, in case the already-sent write arrives later.
          await this.saveVolume(playerId, hold, { ...volume, user: player.volume, phase: "conflict" });
          return feedbackPollMs;
        }
        await this.saveVolume(playerId, hold, undefined);
      }
    }
    if (!isCurrent() || !isDucking || hold.isOverridden) return;
    return this.applyDucking(player, player.volume, hold, setLevel, isCurrent, activatedAt);
  }

  private async handleAppliedVolume(
    playerId: string, hold: PlayerHold, volume: DuckingVolumeRecord, setLevel: SetPlayerLevel,
    isCurrent: () => boolean, isDucking: boolean,
  ): Promise<number | undefined> {
    if (isStale(volume)) {
      this.logger.debug("Audio ducking restore skipped", { playerId, reason: "stale_journal_entry" });
      return;
    }
    hold.isObserved = true;
    if (isDucking) return;
    if (volume.user === volume.applied) {
      await this.saveVolume(playerId, hold, undefined);
      return;
    }
    await this.writeLevel(playerId, hold, { ...volume, phase: "restore", writtenAt: Date.now() },
      volume.user, setLevel, isCurrent);
    this.logger.debug("Audio ducking restore command acknowledged", { playerId, volume: volume.user });
    return FEEDBACK_POLL_MS;
  }

  private async applyDucking(
    player: PlayerVolumeSnapshot, user: number, hold: PlayerHold, setLevel: SetPlayerLevel,
    isCurrent: () => boolean, activatedAt?: number,
  ): Promise<number | undefined> {
    if (player.state !== "playing" || user === 0) {
      this.traceSkipped(player.id, player, undefined, user === 0 ? "volume_zero" : "player_not_playing");
      return RETRY_POLL_MS;
    }
    const applied = this.reduce(user);
    if (applied === user) return;
    const started = performance.now();
    await this.writeLevel(player.id, hold, { user, applied, phase: "duck", writtenAt: Date.now() }, applied, setLevel, isCurrent);
    this.logger.debug("Audio ducking volume command acknowledged", {
      playerId: player.id, userVolume: user, duckedVolume: applied, commandMs: Math.round(performance.now() - started),
      ...(activatedAt === undefined ? {} : { sinceActivationMs: Date.now() - activatedAt }),
    });
    return FEEDBACK_POLL_MS;
  }

  private async writeLevel(
    playerId: string, hold: PlayerHold, next: DuckingVolumeRecord, level: number, setLevel: SetPlayerLevel,
    isCurrent = () => true,
  ): Promise<void> {
    const previous = hold.volume;
    const wasObserved = hold.isObserved;
    const wasAcknowledged = hold.isAcknowledged;
    await this.saveVolume(playerId, hold, next);
    let wasSent = false;
    try {
      await setLevel(level, () => {
        if (!isCurrent()) throw new SupersededVolumeChange();
        wasSent = true;
      });
    } catch (error) {
      if (!wasSent) {
        await this.saveVolume(playerId, hold, previous);
        hold.isObserved = wasObserved;
        hold.isAcknowledged = wasAcknowledged;
      }
      throw error;
    }
    hold.isAcknowledged = true;
  }

  private async saveVolume(playerId: string, hold: PlayerHold, volume: DuckingVolumeRecord | undefined): Promise<void> {
    try {
      await this.journal?.save(playerId, volume);
    } catch (error) {
      this.logger.warn("Audio ducking volume journal write failed", { playerId });
      throw error;
    }
    hold.volume = volume;
    hold.isObserved = false;
    hold.isAcknowledged = false;
  }

  private traceSkipped(playerId: string, player: PlayerVolumeSnapshot | undefined, volume: DuckingVolumeRecord | undefined, reason: string): void {
    this.logger.debug(volume ? "Audio ducking restore skipped" : "Audio ducking skipped", {
      playerId, volume: player?.volume ?? null, state: player?.state ?? null,
      isGroup: player?.isGroup ?? null, isGroupMember: player?.isGroupMember ?? null,
      ...(volume ? { expectedVolume: volume.applied } : {}), reason,
    });
  }

  private reduce(level: number): number {
    // Some devices report zero as muted, which makes automatic restoration unsafe.
    return level === 0 ? 0 : Math.max(1, Math.floor(level * this.settings.volumePercent / 100));
  }
}

function isValidLevel(volume: number | undefined): volume is number {
  return volume !== undefined && Number.isInteger(volume) && volume >= 0 && volume <= 100;
}

function matchesTarget(volume: DuckingVolumeRecord, player: PlayerVolumeSnapshot): boolean {
  return player.volume !== undefined && (player.volume === volume.applied || player.volume === volume.previousApplied);
}

function isStale(volume: DuckingVolumeRecord): boolean {
  const age = Date.now() - volume.writtenAt;
  return age < 0 || age > MAX_RESTORE_AGE_MS;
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
