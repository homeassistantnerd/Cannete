import {
  DEFAULT_SETTINGS,
  type AutomationStatus,
  type CanetteSettings,
  type MediaSessionInfo,
  type PlayerKind,
  type ResolveState,
} from './types';

export type DuckCommand =
  | { type: 'duck'; target: MediaSessionInfo; factor: number; fadeMs: number }
  | { type: 'restore'; target: MediaSessionInfo; fadeMs: number }
  | { type: 'pause'; target: MediaSessionInfo }
  | { type: 'resume'; target: MediaSessionInfo };

export interface DuckingState {
  automationStatus: AutomationStatus;
  statusText: string;
  activeTarget: MediaSessionInfo | null;
  isDucked: boolean;
  pausedByCanette: boolean;
  effectiveVolumePercent: number | null;
}

const PLAYER_PRIORITY: Record<PlayerKind, number> = {
  spotify: 4,
  apple_music: 3,
  youtube_music_app: 2,
  browser: 1,
  other: 0,
};

const SLIDER_FADE_MS = 60;

export function getPlayerPriority(kind: PlayerKind): number {
  return PLAYER_PRIORITY[kind] ?? 0;
}

function clampDuckLevel(percent: number): number {
  if (!Number.isFinite(percent)) {
    return DEFAULT_SETTINGS.duckLevelPercent;
  }
  return Math.min(80, Math.max(0, percent));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function clampDuration(ms: number, fallback: number): number {
  if (!Number.isFinite(ms)) {
    return fallback;
  }
  return Math.max(0, ms);
}

export class DuckingController {
  private settings: CanetteSettings;
  private sessions: MediaSessionInfo[] = [];
  private resolve: Pick<ResolveState, 'connected' | 'isPlaying' | 'isRendering'> = {
    connected: false,
    isPlaying: false,
    isRendering: false,
  };

  private lastActiveTargetId: string | null = null;
  private duckedTargetId: string | null = null;
  private duckedTargetSnapshot: MediaSessionInfo | null = null;
  // Snapshot pre-duck volume so subsequent attenuated session polls don't compound effectiveVolumePercent.
  private duckBaselineVolume: number | null = null;
  private duckedFactor: number | null = null;
  private pausedTargetId: string | null = null;
  private pausedTargetSnapshot: MediaSessionInfo | null = null;
  private releaseHoldDeadlineMs: number | null = null;

  constructor(initialSettings?: Partial<CanetteSettings>) {
    this.settings = this.mergeSettings(DEFAULT_SETTINGS, initialSettings);
  }

  getSettings(): CanetteSettings {
    return {
      ...this.settings,
      ...(this.settings.windowBounds ? { windowBounds: { ...this.settings.windowBounds } } : {}),
    };
  }

  updateSettings(next: Partial<CanetteSettings>, nowMs: number): DuckCommand[] {
    const prevDuckLevel = this.settings.duckLevelPercent;
    this.settings = this.mergeSettings(this.settings, next);
    const duckLevelChanged = this.settings.duckLevelPercent !== prevDuckLevel;
    return this.reconcile(nowMs, { duckLevelChanged });
  }

  updateSessions(sessions: MediaSessionInfo[], nowMs: number): DuckCommand[] {
    this.sessions = sessions.map((session) => ({ ...session }));

    if (this.duckedTargetId !== null) {
      const found = this.sessions.find((session) => session.id === this.duckedTargetId);
      if (!found) {
        this.clearDuckTracking();
      } else {
        this.duckedTargetSnapshot = { ...found };
      }
    }

    if (this.pausedTargetId !== null) {
      const found = this.sessions.find((session) => session.id === this.pausedTargetId);
      if (!found) {
        this.clearPauseTracking();
      } else {
        this.pausedTargetSnapshot = { ...found };
      }
    }

    if (this.duckedTargetId === null && this.pausedTargetId === null) {
      this.releaseHoldDeadlineMs = null;
    }

    return this.reconcile(nowMs);
  }

  updateResolveState(
    resolve: Pick<ResolveState, 'connected' | 'isPlaying' | 'isRendering'>,
    nowMs: number
  ): DuckCommand[] {
    this.resolve = {
      connected: resolve.connected,
      isPlaying: resolve.isPlaying,
      isRendering: resolve.isRendering,
    };
    return this.reconcile(nowMs);
  }

  tick(nowMs: number): DuckCommand[] {
    return this.reconcile(nowMs);
  }

  shutdown(): DuckCommand[] {
    const commands: DuckCommand[] = [];
    this.releaseActive(commands, 0);
    this.resolve = { ...this.resolve, isPlaying: false };
    return commands;
  }

  selectTarget(sessions: MediaSessionInfo[]): MediaSessionInfo | null {
    if (this.settings.targetMode !== 'auto') {
      return sessions.find((session) => session.id === this.settings.targetMode) ?? null;
    }

    if (sessions.length === 0) {
      return null;
    }

    const compareByPriority = (a: MediaSessionInfo, b: MediaSessionInfo): number => {
      const priorityDiff = getPlayerPriority(b.kind) - getPlayerPriority(a.kind);
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      if (a.id === this.lastActiveTargetId && b.id !== this.lastActiveTargetId) {
        return -1;
      }
      if (b.id === this.lastActiveTargetId && a.id !== this.lastActiveTargetId) {
        return 1;
      }
      return 0;
    };

    const playing = sessions.filter((session) => session.playbackStatus === 'playing');
    if (playing.length > 0) {
      return [...playing].sort(compareByPriority)[0];
    }

    if (this.lastActiveTargetId !== null) {
      const remembered = sessions.find((session) => session.id === this.lastActiveTargetId);
      if (remembered) {
        return remembered;
      }
    }

    return [...sessions].sort(compareByPriority)[0];
  }

  getState(): DuckingState {
    const rawTarget = this.selectTarget(this.sessions);
    const isDucked = this.duckedTargetId !== null;
    const pausedByCanette = this.pausedTargetId !== null;
    const activeTarget = rawTarget
      ? { ...rawTarget, isDucked: this.duckedTargetId === rawTarget.id }
      : null;

    let automationStatus: AutomationStatus;
    let statusText: string;

    if (!this.resolve.connected) {
      automationStatus = 'disconnected';
      statusText = 'waiting for DaVinci Resolve';
    } else if (this.resolve.isRendering) {
      automationStatus = 'rendering';
      statusText = 'rendering — ducking paused';
    } else if (this.settings.mode === 'bypass') {
      automationStatus = 'bypassed';
      statusText = 'bypassed';
    } else if (!activeTarget) {
      automationStatus = 'no_session';
      statusText = 'waiting for music app';
    } else if (isDucked) {
      automationStatus = 'ducked';
      statusText = `turned down to ${Math.round(this.settings.duckLevelPercent)}% for timeline`;
    } else if (pausedByCanette) {
      automationStatus = 'paused_for_timeline';
      statusText = 'paused for timeline';
    } else if (activeTarget.playbackStatus === 'playing') {
      automationStatus = 'playing_music';
      statusText = 'playing';
    } else if (activeTarget.playbackStatus === 'paused') {
      automationStatus = 'paused_music';
      statusText = 'paused';
    } else {
      automationStatus = 'idle';
      statusText = 'ready';
    }

    let effectiveVolumePercent: number | null = null;
    if (isDucked && this.duckBaselineVolume !== null) {
      effectiveVolumePercent = Math.round(
        this.duckBaselineVolume * (this.settings.duckLevelPercent / 100) * 100
      );
    } else if (activeTarget) {
      effectiveVolumePercent = Math.round(clamp01(activeTarget.volume) * 100);
    }

    return {
      automationStatus,
      statusText,
      activeTarget,
      isDucked,
      pausedByCanette,
      effectiveVolumePercent,
    };
  }

  private mergeSettings(
    base: CanetteSettings,
    patch?: Partial<CanetteSettings>
  ): CanetteSettings {
    if (!patch) {
      return {
        ...base,
        duckLevelPercent: clampDuckLevel(base.duckLevelPercent),
        fadeDownMs: clampDuration(base.fadeDownMs, DEFAULT_SETTINGS.fadeDownMs),
        releaseHoldMs: clampDuration(base.releaseHoldMs, DEFAULT_SETTINGS.releaseHoldMs),
        fadeUpMs: clampDuration(base.fadeUpMs, DEFAULT_SETTINGS.fadeUpMs),
        ...(base.windowBounds ? { windowBounds: { ...base.windowBounds } } : {}),
      };
    }

    const windowBounds =
      patch.windowBounds !== undefined
        ? patch.windowBounds
          ? { ...patch.windowBounds }
          : undefined
        : base.windowBounds
          ? { ...base.windowBounds }
          : undefined;

    return {
      ...base,
      ...patch,
      duckLevelPercent: clampDuckLevel(patch.duckLevelPercent ?? base.duckLevelPercent),
      fadeDownMs: clampDuration(patch.fadeDownMs ?? base.fadeDownMs, DEFAULT_SETTINGS.fadeDownMs),
      releaseHoldMs: clampDuration(
        patch.releaseHoldMs ?? base.releaseHoldMs,
        DEFAULT_SETTINGS.releaseHoldMs
      ),
      fadeUpMs: clampDuration(patch.fadeUpMs ?? base.fadeUpMs, DEFAULT_SETTINGS.fadeUpMs),
      ...(windowBounds ? { windowBounds } : {}),
    };
  }

  private reconcile(nowMs: number, options?: { duckLevelChanged?: boolean }): DuckCommand[] {
    const commands: DuckCommand[] = [];
    const target = this.selectTarget(this.sessions);
    if (target) {
      this.lastActiveTargetId = target.id;
    }

    if (!this.resolve.connected || this.resolve.isRendering || this.settings.mode === 'bypass') {
      this.releaseActive(commands, this.settings.fadeUpMs);
      return commands;
    }

    if (this.duckedTargetId !== null && this.settings.mode !== 'duck') {
      this.releaseDuck(commands, this.settings.fadeUpMs);
      this.releaseHoldDeadlineMs = null;
    }
    if (this.pausedTargetId !== null && this.settings.mode !== 'pause') {
      this.releasePause(commands);
      this.releaseHoldDeadlineMs = null;
    }

    if (this.resolve.isPlaying) {
      this.releaseHoldDeadlineMs = null;

      if (!target) {
        this.releaseActive(commands, this.settings.fadeUpMs);
        return commands;
      }

      if (this.duckedTargetId !== null && this.duckedTargetId !== target.id) {
        this.releaseDuck(commands, this.settings.fadeUpMs);
      }
      if (this.pausedTargetId !== null && this.pausedTargetId !== target.id) {
        this.releasePause(commands);
      }

      if (this.settings.mode === 'duck') {
        const factor = this.settings.duckLevelPercent / 100;
        if (this.duckedTargetId === null) {
          this.duckedTargetId = target.id;
          this.duckedTargetSnapshot = { ...target };
          this.duckBaselineVolume = clamp01(target.volume);
          this.duckedFactor = factor;
          commands.push({
            type: 'duck',
            target: { ...target },
            factor,
            fadeMs: this.settings.fadeDownMs,
          });
        } else if (options?.duckLevelChanged || this.duckedFactor !== factor) {
          this.duckedTargetSnapshot = { ...target };
          this.duckedFactor = factor;
          commands.push({
            type: 'duck',
            target: { ...target },
            factor,
            fadeMs: SLIDER_FADE_MS,
          });
        }
      } else if (this.settings.mode === 'pause') {
        // Only track pausedByCanette when Canette itself paused an actively playing session.
        if (this.pausedTargetId === null && target.playbackStatus === 'playing') {
          this.pausedTargetId = target.id;
          this.pausedTargetSnapshot = { ...target };
          commands.push({
            type: 'pause',
            target: { ...target },
          });
        }
      }

      return commands;
    }

    if (this.duckedTargetId !== null && target?.id !== this.duckedTargetId) {
      this.releaseDuck(commands, this.settings.fadeUpMs);
      this.releaseHoldDeadlineMs = null;
    }
    if (this.pausedTargetId !== null && target?.id !== this.pausedTargetId) {
      this.releasePause(commands);
      this.releaseHoldDeadlineMs = null;
    }

    const hasActive = this.duckedTargetId !== null || this.pausedTargetId !== null;
    if (!hasActive) {
      this.releaseHoldDeadlineMs = null;
      return commands;
    }

    if (this.releaseHoldDeadlineMs === null) {
      this.releaseHoldDeadlineMs = nowMs + this.settings.releaseHoldMs;
    }

    if (nowMs >= this.releaseHoldDeadlineMs) {
      this.releaseActive(commands, this.settings.fadeUpMs);
      return commands;
    }

    if (
      this.duckedTargetId !== null &&
      this.duckedTargetSnapshot !== null &&
      this.settings.mode === 'duck' &&
      options?.duckLevelChanged
    ) {
      const factor = this.settings.duckLevelPercent / 100;
      this.duckedFactor = factor;
      commands.push({
        type: 'duck',
        target: { ...this.duckedTargetSnapshot },
        factor,
        fadeMs: SLIDER_FADE_MS,
      });
    }

    return commands;
  }

  private releaseActive(commands: DuckCommand[], restoreFadeMs: number): void {
    this.releaseDuck(commands, restoreFadeMs);
    this.releasePause(commands);
    this.releaseHoldDeadlineMs = null;
  }

  private releaseDuck(commands: DuckCommand[], restoreFadeMs: number): void {
    if (this.duckedTargetId !== null && this.duckedTargetSnapshot !== null) {
      commands.push({
        type: 'restore',
        target: { ...this.duckedTargetSnapshot },
        fadeMs: restoreFadeMs,
      });
    }
    this.clearDuckTracking();
  }

  private releasePause(commands: DuckCommand[]): void {
    if (this.pausedTargetId !== null && this.pausedTargetSnapshot !== null) {
      commands.push({
        type: 'resume',
        target: { ...this.pausedTargetSnapshot },
      });
    }
    this.clearPauseTracking();
  }

  private clearDuckTracking(): void {
    this.duckedTargetId = null;
    this.duckedTargetSnapshot = null;
    this.duckBaselineVolume = null;
    this.duckedFactor = null;
  }

  private clearPauseTracking(): void {
    this.pausedTargetId = null;
    this.pausedTargetSnapshot = null;
  }
}
