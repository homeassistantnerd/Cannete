import { describe, expect, it } from 'vitest';
import { PlaybackDetector } from '../src/core/playbackDetector';

function makeInput(
  overrides: Partial<{
    timecode: string | null;
    isMouseDown: boolean;
    resolveAudioPeak: number;
    isRendering: boolean;
    detectSourceViewerAudio: boolean;
    nowMs: number;
  }> = {}
) {
  return {
    timecode: '01:00:00:00',
    isMouseDown: false,
    resolveAudioPeak: 0,
    isRendering: false,
    detectSourceViewerAudio: false,
    nowMs: 0,
    ...overrides,
  };
}

describe('PlaybackDetector', () => {
  it('ignores a single-frame step (1 timecode change then stop)', () => {
    const detector = new PlaybackDetector();

    expect(detector.update(makeInput({ timecode: '01:00:00:00', nowMs: 0 }))).toBe(false);
    expect(detector.update(makeInput({ timecode: '01:00:00:01', nowMs: 60 }))).toBe(false);
    expect(detector.update(makeInput({ timecode: '01:00:00:01', nowMs: 120 }))).toBe(false);
    expect(detector.update(makeInput({ timecode: '01:00:00:01', nowMs: 300 }))).toBe(false);
    expect(detector.isPlaying()).toBe(false);
  });

  it('detects normal timeline playback across 23.976, 24, 30, and 60 fps ticks after 2 consecutive changes', () => {
    const cases: Array<{ label: string; timecodes: string[]; stepMs: number }> = [
      {
        label: '23.976 fps (NDF/DF style ticks)',
        timecodes: ['01:00:00:00', '01:00:00:01', '01:00:00:03', '01:00:00:04'],
        stepMs: 60,
      },
      {
        label: '24 fps',
        timecodes: ['01:00:00:00', '01:00:00:01', '01:00:00:03', '01:00:00:05'],
        stepMs: 60,
      },
      {
        label: '30 fps',
        timecodes: ['01:00:00:00', '01:00:00:02', '01:00:00:04', '01:00:00:06'],
        stepMs: 60,
      },
      {
        label: '60 fps',
        timecodes: ['01:00:00:00', '01:00:00:04', '01:00:00:08', '01:00:00:12'],
        stepMs: 60,
      },
    ];

    for (const tc of cases) {
      const detector = new PlaybackDetector();
      expect(detector.update(makeInput({ timecode: tc.timecodes[0], nowMs: 0 })), tc.label).toBe(
        false
      );
      expect(
        detector.update(makeInput({ timecode: tc.timecodes[1], nowMs: tc.stepMs })),
        tc.label
      ).toBe(false);
      expect(
        detector.update(makeInput({ timecode: tc.timecodes[2], nowMs: tc.stepMs * 2 })),
        tc.label
      ).toBe(true);
      expect(
        detector.update(makeInput({ timecode: tc.timecodes[3], nowMs: tc.stepMs * 3 })),
        tc.label
      ).toBe(true);
      expect(detector.isPlaying(), tc.label).toBe(true);
    }
  });

  it('debounces stop cleanly (< 180ms stays playing, >= 180ms stops)', () => {
    const detector = new PlaybackDetector();

    detector.update(makeInput({ timecode: '01:00:00:00', nowMs: 0 }));
    detector.update(makeInput({ timecode: '01:00:00:02', nowMs: 60 }));
    expect(detector.update(makeInput({ timecode: '01:00:00:04', nowMs: 120 }))).toBe(true);

    // Unchanged during brief poll gap (< 180ms since last change at 120ms).
    expect(detector.update(makeInput({ timecode: '01:00:00:04', nowMs: 240 }))).toBe(true);
    expect(detector.update(makeInput({ timecode: '01:00:00:04', nowMs: 299 }))).toBe(true);

    // Stops once >= 180ms unchanged (300 - 120 = 180).
    expect(detector.update(makeInput({ timecode: '01:00:00:04', nowMs: 300 }))).toBe(false);
    expect(detector.isPlaying()).toBe(false);
  });

  it('rejects mouse-drag scrubbing while isMouseDown is true', () => {
    const detector = new PlaybackDetector();

    // Dragging playhead across multiple frames must never trigger playback.
    expect(
      detector.update(makeInput({ timecode: '01:00:00:00', isMouseDown: true, nowMs: 0 }))
    ).toBe(false);
    expect(
      detector.update(makeInput({ timecode: '01:00:00:05', isMouseDown: true, nowMs: 60 }))
    ).toBe(false);
    expect(
      detector.update(makeInput({ timecode: '01:00:00:12', isMouseDown: true, nowMs: 120 }))
    ).toBe(false);
    expect(detector.isPlaying()).toBe(false);

    // After releasing the mouse button, a single change is still insufficient.
    expect(
      detector.update(makeInput({ timecode: '01:00:00:15', isMouseDown: false, nowMs: 180 }))
    ).toBe(false);
    // And scrubbing cancels active playback when playhead moves during drag.
    expect(
      detector.update(makeInput({ timecode: '01:00:00:17', isMouseDown: false, nowMs: 240 }))
    ).toBe(true);
    expect(
      detector.update(makeInput({ timecode: '01:00:01:00', isMouseDown: true, nowMs: 300 }))
    ).toBe(false);
  });

  it('suppresses playback when isRendering is true even if timecode advances and audio peaks', () => {
    const detector = new PlaybackDetector();

    // Establish playback first.
    detector.update(makeInput({ timecode: '01:00:00:00', nowMs: 0 }));
    detector.update(makeInput({ timecode: '01:00:00:02', nowMs: 60 }));
    expect(detector.update(makeInput({ timecode: '01:00:00:04', nowMs: 120 }))).toBe(true);

    // Render mode forces false even while timecode advances and audio peak is high.
    expect(
      detector.update(
        makeInput({
          timecode: '01:00:00:06',
          isRendering: true,
          detectSourceViewerAudio: true,
          resolveAudioPeak: 0.4,
          nowMs: 180,
        })
      )
    ).toBe(false);
    expect(
      detector.update(
        makeInput({
          timecode: '01:00:00:08',
          isRendering: true,
          detectSourceViewerAudio: true,
          resolveAudioPeak: 0.4,
          nowMs: 240,
        })
      )
    ).toBe(false);
    expect(detector.isPlaying()).toBe(false);
  });

  it('handles Source Viewer audio fallback toggle, threshold, and ~220ms hold', () => {
    const detector = new PlaybackDetector();

    // Ignored when detectSourceViewerAudio is false.
    expect(
      detector.update(
        makeInput({
          timecode: '01:00:00:00',
          detectSourceViewerAudio: false,
          resolveAudioPeak: 0.2,
          nowMs: 0,
        })
      )
    ).toBe(false);

    // At or below threshold (0.005) does not trigger.
    expect(
      detector.update(
        makeInput({
          timecode: '01:00:00:00',
          detectSourceViewerAudio: true,
          resolveAudioPeak: 0.005,
          nowMs: 60,
        })
      )
    ).toBe(false);

    // Above threshold triggers immediately and holds for < 220ms.
    expect(
      detector.update(
        makeInput({
          timecode: '01:00:00:00',
          detectSourceViewerAudio: true,
          resolveAudioPeak: 0.006,
          nowMs: 100,
        })
      )
    ).toBe(true);
    expect(
      detector.update(
        makeInput({
          timecode: '01:00:00:00',
          detectSourceViewerAudio: true,
          resolveAudioPeak: 0,
          nowMs: 319,
        })
      )
    ).toBe(true);

    // Drops once elapsed >= 220ms (320 - 100 = 220).
    expect(
      detector.update(
        makeInput({
          timecode: '01:00:00:00',
          detectSourceViewerAudio: true,
          resolveAudioPeak: 0,
          nowMs: 320,
        })
      )
    ).toBe(false);
  });

  it('clears all state cleanly on reset()', () => {
    const detector = new PlaybackDetector();

    detector.update(makeInput({ timecode: '01:00:00:00', nowMs: 0 }));
    detector.update(makeInput({ timecode: '01:00:00:02', nowMs: 60 }));
    expect(
      detector.update(
        makeInput({
          timecode: '01:00:00:04',
          detectSourceViewerAudio: true,
          resolveAudioPeak: 0.5,
          nowMs: 120,
        })
      )
    ).toBe(true);

    detector.reset();
    expect(detector.isPlaying()).toBe(false);

    // After reset, must require a fresh baseline + 2 consecutive changes.
    expect(detector.update(makeInput({ timecode: '01:00:00:06', nowMs: 180 }))).toBe(false);
    expect(detector.update(makeInput({ timecode: '01:00:00:08', nowMs: 240 }))).toBe(false);
    expect(detector.update(makeInput({ timecode: '01:00:00:10', nowMs: 300 }))).toBe(true);
  });
});
