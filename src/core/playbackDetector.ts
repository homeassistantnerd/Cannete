export interface PlaybackProbeInput {
  timecode: string | null;
  isMouseDown: boolean;
  resolveAudioPeak: number;
  isRendering: boolean;
  detectSourceViewerAudio: boolean;
  nowMs: number;
}

export interface PlaybackDetectorConfig {
  confirmChanges?: number; // default 2
  stopDebounceMs?: number; // default 180
  audioPeakThreshold?: number; // default 0.005
  audioHoldMs?: number; // default 220
}

const DEFAULT_CONFIRM_CHANGES = 2;
const DEFAULT_STOP_DEBOUNCE_MS = 180;
const DEFAULT_AUDIO_PEAK_THRESHOLD = 0.005;
const DEFAULT_AUDIO_HOLD_MS = 220;

export class PlaybackDetector {
  private readonly confirmChanges: number;
  private readonly stopDebounceMs: number;
  private readonly audioPeakThreshold: number;
  private readonly audioHoldMs: number;

  private lastTimecode: string | null = null;
  private consecutiveChanges = 0;
  private lastChangeAtMs: number | null = null;
  private timelinePlaying = false;
  private lastAudioActiveAtMs: number | null = null;
  private playing = false;

  constructor(config?: PlaybackDetectorConfig) {
    this.confirmChanges = Math.max(1, config?.confirmChanges ?? DEFAULT_CONFIRM_CHANGES);
    this.stopDebounceMs = Math.max(0, config?.stopDebounceMs ?? DEFAULT_STOP_DEBOUNCE_MS);
    this.audioPeakThreshold = config?.audioPeakThreshold ?? DEFAULT_AUDIO_PEAK_THRESHOLD;
    this.audioHoldMs = Math.max(0, config?.audioHoldMs ?? DEFAULT_AUDIO_HOLD_MS);
  }

  update(input: PlaybackProbeInput): boolean {
    if (input.isRendering) {
      this.playing = false;
      this.timelinePlaying = false;
      this.consecutiveChanges = 0;
      this.lastChangeAtMs = null;
      this.lastAudioActiveAtMs = null;
      this.lastTimecode = input.timecode;
      return false;
    }

    if (input.isMouseDown) {
      // Scrubbing filter: never start timeline playback while the mouse button is held,
      // and cancel active timeline playback when the playhead changes under drag.
      if (this.lastTimecode !== input.timecode) {
        this.timelinePlaying = false;
        this.lastChangeAtMs = null;
      } else if (
        this.lastChangeAtMs !== null &&
        input.nowMs - this.lastChangeAtMs >= this.stopDebounceMs
      ) {
        this.timelinePlaying = false;
        this.lastChangeAtMs = null;
      }
      this.consecutiveChanges = 0;
      this.lastTimecode = input.timecode;
    } else if (input.timecode !== null) {
      if (this.lastTimecode !== null && input.timecode !== this.lastTimecode) {
        this.consecutiveChanges += 1;
        this.lastChangeAtMs = input.nowMs;
        if (this.consecutiveChanges >= this.confirmChanges) {
          this.timelinePlaying = true;
        }
      } else if (
        input.timecode === this.lastTimecode &&
        this.lastChangeAtMs !== null &&
        input.nowMs - this.lastChangeAtMs >= this.stopDebounceMs
      ) {
        this.timelinePlaying = false;
        this.consecutiveChanges = 0;
        this.lastChangeAtMs = null;
      }
      this.lastTimecode = input.timecode;
    } else {
      if (
        this.lastChangeAtMs === null ||
        input.nowMs - this.lastChangeAtMs >= this.stopDebounceMs
      ) {
        this.timelinePlaying = false;
        this.consecutiveChanges = 0;
        this.lastChangeAtMs = null;
      }
      this.lastTimecode = null;
    }

    if (!input.detectSourceViewerAudio) {
      this.lastAudioActiveAtMs = null;
    } else if (input.resolveAudioPeak > this.audioPeakThreshold) {
      this.lastAudioActiveAtMs = input.nowMs;
    }

    const audioActive =
      input.detectSourceViewerAudio &&
      this.lastAudioActiveAtMs !== null &&
      input.nowMs - this.lastAudioActiveAtMs < this.audioHoldMs;

    this.playing = this.timelinePlaying || audioActive;
    return this.playing;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  reset(): void {
    this.lastTimecode = null;
    this.consecutiveChanges = 0;
    this.lastChangeAtMs = null;
    this.timelinePlaying = false;
    this.lastAudioActiveAtMs = null;
    this.playing = false;
  }
}
