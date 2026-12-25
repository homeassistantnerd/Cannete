import { describe, expect, it } from 'vitest';
import { DuckingController, getPlayerPriority } from '../src/core/duckingController';
import { DEFAULT_SETTINGS, type MediaSessionInfo, type PlayerKind } from '../src/core/types';

function makeSession(overrides: Partial<MediaSessionInfo> = {}): MediaSessionInfo {
  const kind: PlayerKind = overrides.kind ?? 'spotify';
  const id = overrides.id ?? `${kind}-1`;
  return {
    id,
    aumid: overrides.aumid ?? `${kind}.app`,
    processName: overrides.processName ?? `${kind}.exe`,
    displayName: overrides.displayName ?? kind,
    kind,
    isBrowser: overrides.isBrowser ?? kind === 'browser',
    title: overrides.title ?? 'Track',
    artist: overrides.artist ?? 'Artist',
    album: overrides.album ?? 'Album',
    playbackStatus: overrides.playbackStatus ?? 'playing',
    volume: overrides.volume ?? 1,
    isDucked: overrides.isDucked ?? false,
  };
}

describe('getPlayerPriority', () => {
  it('orders spotify > apple_music > youtube_music_app > browser > other', () => {
    expect(getPlayerPriority('spotify')).toBeGreaterThan(getPlayerPriority('apple_music'));
    expect(getPlayerPriority('apple_music')).toBeGreaterThan(
      getPlayerPriority('youtube_music_app')
    );
    expect(getPlayerPriority('youtube_music_app')).toBeGreaterThan(getPlayerPriority('browser'));
    expect(getPlayerPriority('browser')).toBeGreaterThan(getPlayerPriority('other'));
  });
});

describe('DuckingController', () => {
  it('ducks on play, holds for 350ms on stop, cancels hold on resume, and restores once hold expires', () => {
    const controller = new DuckingController(DEFAULT_SETTINGS);
    const spotify = makeSession({ id: 'spotify-1', kind: 'spotify', playbackStatus: 'playing' });

    controller.updateSessions([spotify], 0);
    const duckCmds = controller.updateResolveState(
      { connected: true, isPlaying: true, isRendering: false },
      100
    );
    expect(duckCmds).toEqual([
      {
        type: 'duck',
        target: expect.objectContaining({ id: 'spotify-1', processName: 'spotify.exe' }),
        factor: 0.2,
        fadeMs: 120,
      },
    ]);
    expect(controller.getState().isDucked).toBe(true);
    expect(controller.getState().automationStatus).toBe('ducked');

    // Stop enters 350ms release hold without immediately restoring.
    expect(
      controller.updateResolveState({ connected: true, isPlaying: false, isRendering: false }, 200)
    ).toEqual([]);
    expect(controller.tick(549)).toEqual([]);
    expect(controller.getState().isDucked).toBe(true);

    // Resuming before 350ms elapses cancels the hold cleanly (no restore, no duplicate duck).
    expect(
      controller.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 500)
    ).toEqual([]);
    expect(controller.tick(900)).toEqual([]);
    expect(controller.getState().isDucked).toBe(true);

    // Stopping again starts a fresh 350ms hold and restores at expiry.
    expect(
      controller.updateResolveState({ connected: true, isPlaying: false, isRendering: false }, 1000)
    ).toEqual([]);
    expect(controller.tick(1349)).toEqual([]);
    const restoreCmds = controller.tick(1350);
    expect(restoreCmds).toEqual([
      {
        type: 'restore',
        target: expect.objectContaining({ id: 'spotify-1' }),
        fadeMs: 350,
      },
    ]);
    expect(controller.getState().isDucked).toBe(false);
  });

  it('auto-pause mode pauses playing music, resumes after release hold, and leaves already-paused music untouched', () => {
    const controller = new DuckingController({ ...DEFAULT_SETTINGS, mode: 'pause' });
    const playingSession = makeSession({
      id: 'spotify-playing',
      kind: 'spotify',
      playbackStatus: 'playing',
    });

    controller.updateSessions([playingSession], 0);
    const pauseCmds = controller.updateResolveState(
      { connected: true, isPlaying: true, isRendering: false },
      100
    );
    expect(pauseCmds).toEqual([
      {
        type: 'pause',
        target: expect.objectContaining({ id: 'spotify-playing' }),
      },
    ]);
    expect(controller.getState().pausedByCanette).toBe(true);
    expect(controller.getState().automationStatus).toBe('paused_for_timeline');

    // Reflect external session status change to paused after command runs.
    expect(controller.updateSessions([{ ...playingSession, playbackStatus: 'paused' }], 120)).toEqual(
      []
    );

    // Stop enters 350ms release hold, then resumes.
    expect(
      controller.updateResolveState({ connected: true, isPlaying: false, isRendering: false }, 200)
    ).toEqual([]);
    expect(controller.tick(549)).toEqual([]);
    expect(controller.tick(550)).toEqual([
      {
        type: 'resume',
        target: expect.objectContaining({ id: 'spotify-playing' }),
      },
    ]);
    expect(controller.getState().pausedByCanette).toBe(false);

    // Already-paused music must NOT be paused or resumed by Canette.
    const pausedController = new DuckingController({ ...DEFAULT_SETTINGS, mode: 'pause' });
    const alreadyPaused = makeSession({
      id: 'spotify-paused',
      kind: 'spotify',
      playbackStatus: 'paused',
    });
    pausedController.updateSessions([alreadyPaused], 0);
    expect(
      pausedController.updateResolveState(
        { connected: true, isPlaying: true, isRendering: false },
        100
      )
    ).toEqual([]);
    expect(pausedController.getState().pausedByCanette).toBe(false);
    expect(
      pausedController.updateResolveState(
        { connected: true, isPlaying: false, isRendering: false },
        200
      )
    ).toEqual([]);
    expect(pausedController.tick(1000)).toEqual([]);
  });

  it('bypass mode immediately restores ducked music or resumes Canette-paused music and sets statusText to bypassed', () => {
    const duckController = new DuckingController(DEFAULT_SETTINGS);
    const session = makeSession({ id: 'spotify-1', kind: 'spotify', playbackStatus: 'playing' });
    duckController.updateSessions([session], 0);
    duckController.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 10);

    expect(duckController.updateSettings({ mode: 'bypass' }, 20)).toEqual([
      {
        type: 'restore',
        target: expect.objectContaining({ id: 'spotify-1' }),
        fadeMs: 350,
      },
    ]);
    expect(duckController.getState().automationStatus).toBe('bypassed');
    expect(duckController.getState().statusText).toBe('bypassed');
    expect(duckController.getState().isDucked).toBe(false);

    const pauseController = new DuckingController({ ...DEFAULT_SETTINGS, mode: 'pause' });
    pauseController.updateSessions([session], 0);
    pauseController.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 10);

    expect(pauseController.updateSettings({ mode: 'bypass' }, 20)).toEqual([
      {
        type: 'resume',
        target: expect.objectContaining({ id: 'spotify-1' }),
      },
    ]);
    expect(pauseController.getState().automationStatus).toBe('bypassed');
    expect(pauseController.getState().statusText).toBe('bypassed');
    expect(pauseController.getState().pausedByCanette).toBe(false);
  });

  it('suppresses automation during Deliver render and immediately restores/resumes', () => {
    const duckController = new DuckingController(DEFAULT_SETTINGS);
    const session = makeSession({ id: 'spotify-1', kind: 'spotify', playbackStatus: 'playing' });
    duckController.updateSessions([session], 0);
    duckController.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 10);

    expect(
      duckController.updateResolveState({ connected: true, isPlaying: true, isRendering: true }, 20)
    ).toEqual([
      {
        type: 'restore',
        target: expect.objectContaining({ id: 'spotify-1' }),
        fadeMs: 350,
      },
    ]);
    expect(duckController.getState().automationStatus).toBe('rendering');
    expect(duckController.getState().statusText).toBe('rendering — ducking paused');

    const pauseController = new DuckingController({ ...DEFAULT_SETTINGS, mode: 'pause' });
    pauseController.updateSessions([session], 0);
    pauseController.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 10);

    expect(
      pauseController.updateResolveState({ connected: true, isPlaying: true, isRendering: true }, 20)
    ).toEqual([
      {
        type: 'resume',
        target: expect.objectContaining({ id: 'spotify-1' }),
      },
    ]);
    expect(pauseController.getState().automationStatus).toBe('rendering');
    expect(pauseController.getState().statusText).toBe('rendering — ducking paused');
  });

  it('emits immediate duck with fadeMs: 60 when duck slider moves while actively ducked', () => {
    const controller = new DuckingController(DEFAULT_SETTINGS);
    const session = makeSession({
      id: 'spotify-1',
      kind: 'spotify',
      volume: 1,
      playbackStatus: 'playing',
    });

    controller.updateSessions([session], 0);
    controller.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 50);

    const sliderCmds = controller.updateSettings({ duckLevelPercent: 35 }, 100);
    expect(sliderCmds).toEqual([
      {
        type: 'duck',
        target: expect.objectContaining({ id: 'spotify-1' }),
        factor: 0.35,
        fadeMs: 60,
      },
    ]);
    expect(controller.getState().effectiveVolumePercent).toBe(35);
  });

  it('Smart Auto-Follow prefers actively playing session over higher-priority paused session', () => {
    const controller = new DuckingController(DEFAULT_SETTINGS);
    const spotifyPaused = makeSession({
      id: 'spotify-paused',
      kind: 'spotify',
      playbackStatus: 'paused',
    });
    const browserPlaying = makeSession({
      id: 'browser-playing',
      kind: 'browser',
      playbackStatus: 'playing',
    });

    expect(controller.selectTarget([spotifyPaused, browserPlaying])?.id).toBe('browser-playing');

    const applePaused = makeSession({
      id: 'apple-paused',
      kind: 'apple_music',
      playbackStatus: 'paused',
    });
    expect(controller.selectTarget([applePaused, spotifyPaused])?.id).toBe('spotify-paused');
  });

  it('manual pinned target overrides Auto-Follow', () => {
    const controller = new DuckingController({
      ...DEFAULT_SETTINGS,
      targetMode: 'browser-pinned',
    });
    const spotifyPlaying = makeSession({
      id: 'spotify-playing',
      kind: 'spotify',
      playbackStatus: 'playing',
    });
    const browserPaused = makeSession({
      id: 'browser-pinned',
      kind: 'browser',
      playbackStatus: 'paused',
    });

    expect(controller.selectTarget([spotifyPlaying, browserPaused])?.id).toBe('browser-pinned');
  });

  it('restores previous target before ducking new target when switching targets while ducked', () => {
    const controller = new DuckingController(DEFAULT_SETTINGS);
    const spotify = makeSession({
      id: 'spotify-1',
      kind: 'spotify',
      processName: 'Spotify.exe',
      playbackStatus: 'playing',
    });
    const apple = makeSession({
      id: 'apple-1',
      kind: 'apple_music',
      processName: 'AppleMusic.exe',
      playbackStatus: 'playing',
    });

    controller.updateSessions([spotify, apple], 0);
    controller.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 50);

    const switchCmds = controller.updateSettings({ targetMode: 'apple-1' }, 100);
    expect(switchCmds).toEqual([
      {
        type: 'restore',
        target: expect.objectContaining({ id: 'spotify-1' }),
        fadeMs: 350,
      },
      {
        type: 'duck',
        target: expect.objectContaining({ id: 'apple-1' }),
        factor: 0.2,
        fadeMs: 120,
      },
    ]);
    expect(controller.getState().activeTarget?.id).toBe('apple-1');
  });

  it('shutdown() synchronously emits immediate restore (fadeMs: 0) or resume', () => {
    const duckController = new DuckingController(DEFAULT_SETTINGS);
    const session = makeSession({ id: 'spotify-1', kind: 'spotify', playbackStatus: 'playing' });
    duckController.updateSessions([session], 0);
    duckController.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 10);

    expect(duckController.shutdown()).toEqual([
      {
        type: 'restore',
        target: expect.objectContaining({ id: 'spotify-1' }),
        fadeMs: 0,
      },
    ]);
    expect(duckController.getState().isDucked).toBe(false);

    const pauseController = new DuckingController({ ...DEFAULT_SETTINGS, mode: 'pause' });
    pauseController.updateSessions([session], 0);
    pauseController.updateResolveState({ connected: true, isPlaying: true, isRendering: false }, 10);

    expect(pauseController.shutdown()).toEqual([
      {
        type: 'resume',
        target: expect.objectContaining({ id: 'spotify-1' }),
      },
    ]);
    expect(pauseController.getState().pausedByCanette).toBe(false);
  });
});
