export const PLUGIN_ID = 'com.canette.resolve';
export const PLUGIN_NAME = 'Canette';
export const PLUGIN_VERSION = '0.1.0';

export type DuckMode = 'duck' | 'pause' | 'bypass';
export type PlayerKind = 'spotify' | 'apple_music' | 'youtube_music_app' | 'browser' | 'other';
export type PlaybackStatus = 'playing' | 'paused' | 'stopped' | 'unknown';
export type MediaAction = 'play' | 'pause' | 'toggle' | 'next' | 'previous';

export type AutomationStatus =
  | 'idle'
  | 'playing_music'
  | 'paused_music'
  | 'ducked'
  | 'paused_for_timeline'
  | 'bypassed'
  | 'rendering'
  | 'no_session'
  | 'disconnected';

export interface MediaSessionInfo {
  id: string;
  aumid: string;
  processName: string;
  displayName: string;
  kind: PlayerKind;
  isBrowser: boolean;
  title: string;
  artist: string;
  album: string;
  playbackStatus: PlaybackStatus;
  volume: number; // 0..1
  isDucked: boolean;
}

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export interface CanetteSettings {
  mode: DuckMode;
  duckLevelPercent: number; // 0..80, default 20
  targetMode: 'auto' | string; // 'auto' or MediaSessionInfo.id
  detectSourceViewerAudio: boolean; // default false
  alwaysOnTop: boolean; // default true
  fadeDownMs: number; // default 120
  releaseHoldMs: number; // default 350
  fadeUpMs: number; // default 350
  windowBounds?: WindowBounds;
}

export const DEFAULT_SETTINGS: CanetteSettings = {
  mode: 'duck',
  duckLevelPercent: 20,
  targetMode: 'auto',
  detectSourceViewerAudio: false,
  alwaysOnTop: true,
  fadeDownMs: 120,
  releaseHoldMs: 350,
  fadeUpMs: 350,
};

export interface ResolveState {
  connected: boolean;
  isPlaying: boolean;
  isRendering: boolean;
  currentTimecode: string | null;
  projectName: string | null;
  timelineName: string | null;
}

export interface CanetteStateSnapshot {
  version: string;
  resolve: ResolveState;
  helperConnected: boolean;
  settings: CanetteSettings;
  sessions: MediaSessionInfo[];
  activeTargetId: string | null;
  activeTarget: MediaSessionInfo | null;
  automationStatus: AutomationStatus;
  statusText: string;
  effectiveVolumePercent: number | null;
  error: string | null;
}

export interface CanetteBridgeApi {
  getState(): Promise<CanetteStateSnapshot>;
  setMode(mode: DuckMode): Promise<CanetteStateSnapshot>;
  setDuckLevel(percent: number): Promise<CanetteStateSnapshot>;
  setTarget(targetMode: 'auto' | string): Promise<CanetteStateSnapshot>;
  setSourceAudioDetection(enabled: boolean): Promise<CanetteStateSnapshot>;
  setAlwaysOnTop(enabled: boolean): Promise<CanetteStateSnapshot>;
  mediaCommand(action: MediaAction, sessionId?: string): Promise<boolean>;
  refreshSessions(): Promise<CanetteStateSnapshot>;
  onStateChange(listener: (snapshot: CanetteStateSnapshot) => void): () => void;
  isMock?: boolean;
}

export interface ProbeResult {
  isMouseDown: boolean;
  resolveAudioPeak: number;
}
