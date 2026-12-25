import {
  DuckingController,
  PlaybackDetector,
  PLUGIN_VERSION,
  type CanetteBridgeApi,
  type CanetteStateSnapshot,
  type DuckCommand,
  type DuckMode,
  type MediaAction,
  type MediaSessionInfo,
} from '../core';

interface TrackEntry {
  title: string;
  artist: string;
  album: string;
}

interface MockSessionRecord {
  info: MediaSessionInfo;
  baseVolume: number;
  currentVolume: number;
  rampFrom: number;
  rampTo: number;
  rampStartMs: number;
  rampDurationMs: number;
  tracks: TrackEntry[];
  trackIndex: number;
}

export interface SimulatorState {
  timelinePlaying: boolean;
  isMouseDown: boolean;
  isRendering: boolean;
  sourceAudioHeld: boolean;
  sourceAudioPulsing: boolean;
  resolveAudioPeak: number;
  currentTimecode: string;
  sessions: MediaSessionInfo[];
  automationStatus: CanetteStateSnapshot['automationStatus'];
}

export interface SimulatorControls {
  toggleTimeline(): void;
  setMouseDown(down: boolean): void;
  toggleRendering(): void;
  toggleSourceAudio(): void;
  pulseSourceAudio(durationMs?: number): void;
  toggleSessionPlayback(sessionId: string): void;
  getState(): SimulatorState;
  subscribe(listener: (state: SimulatorState) => void): () => void;
  dispose(): void;
}

const FPS = 24;
const TICK_MS = 60;
const INITIAL_FRAMES = (((1 * 60 + 2) * 60 + 14) * FPS) + 8; // 01:02:14:08
const MAX_FRAMES = 24 * 60 * 60 * FPS;

const controlsRegistry = new WeakMap<CanetteBridgeApi, SimulatorControls>();

function formatTimecode(totalFrames: number): string {
  const safe = ((Math.floor(totalFrames) % MAX_FRAMES) + MAX_FRAMES) % MAX_FRAMES;
  const ff = safe % FPS;
  const totalSec = Math.floor(safe / FPS);
  const ss = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const mm = totalMin % 60;
  const hh = Math.floor(totalMin / 60) % 24;
  return [hh, mm, ss, ff].map((n) => String(n).padStart(2, '0')).join(':');
}

function createInitialSessions(): MockSessionRecord[] {
  const seed: Array<{
    info: MediaSessionInfo;
    tracks: TrackEntry[];
  }> = [
    {
      info: {
        id: 'spotify-1',
        aumid: 'SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify',
        processName: 'Spotify.exe',
        displayName: 'Spotify',
        kind: 'spotify',
        isBrowser: false,
        title: 'Midnight City',
        artist: 'M83',
        album: "Hurry Up, We're Dreaming",
        playbackStatus: 'playing',
        volume: 0.85,
        isDucked: false,
      },
      tracks: [
        { title: 'Midnight City', artist: 'M83', album: "Hurry Up, We're Dreaming" },
        { title: 'Genesis', artist: 'Justice', album: 'Cross' },
        { title: 'Veridis Quo', artist: 'Daft Punk', album: 'Discovery' },
      ],
    },
    {
      info: {
        id: 'apple-music-1',
        aumid: 'AppleInc.AppleMusicWin_nzyj5cx40ttqa!App',
        processName: 'AppleMusic.exe',
        displayName: 'Apple Music',
        kind: 'apple_music',
        isBrowser: false,
        title: 'Resonance',
        artist: 'HOME',
        album: 'Odyssey',
        playbackStatus: 'paused',
        volume: 0.8,
        isDucked: false,
      },
      tracks: [
        { title: 'Resonance', artist: 'HOME', album: 'Odyssey' },
        { title: 'Sunset', artist: 'The Midnight', album: 'Endless Summer' },
        { title: 'Nightcall', artist: 'Kavinsky', album: 'OutRun' },
      ],
    },
    {
      info: {
        id: 'ytmusic-app-1',
        aumid: 'com.github.th-ch.youtube-music',
        processName: 'YouTube Music.exe',
        displayName: 'YouTube Music',
        kind: 'youtube_music_app',
        isBrowser: false,
        title: 'Windowlicker',
        artist: 'Aphex Twin',
        album: 'Windowlicker',
        playbackStatus: 'paused',
        volume: 0.75,
        isDucked: false,
      },
      tracks: [
        { title: 'Windowlicker', artist: 'Aphex Twin', album: 'Windowlicker' },
        { title: 'Xtal', artist: 'Aphex Twin', album: 'Selected Ambient Works 85-92' },
        { title: 'Dayvan Cowboy', artist: 'Boards of Canada', album: 'The Campfire Headphase' },
      ],
    },
    {
      info: {
        id: 'chrome-1',
        aumid: 'Chrome',
        processName: 'chrome.exe',
        displayName: 'Chrome',
        kind: 'browser',
        isBrowser: true,
        title: 'Lofi Beats Radio',
        artist: 'YouTube Music',
        album: '',
        playbackStatus: 'paused',
        volume: 0.9,
        isDucked: false,
      },
      tracks: [
        { title: 'Lofi Beats Radio', artist: 'YouTube Music', album: '' },
        { title: 'Deep Focus Instrumental', artist: 'YouTube Music', album: '' },
        { title: 'Late Night Jazzhop', artist: 'YouTube Music', album: '' },
      ],
    },
  ];

  return seed.map(({ info, tracks }) => ({
    info: { ...info },
    baseVolume: info.volume,
    currentVolume: info.volume,
    rampFrom: info.volume,
    rampTo: info.volume,
    rampStartMs: 0,
    rampDurationMs: 0,
    tracks,
    trackIndex: 0,
  }));
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function getSimulatorControls(bridge: CanetteBridgeApi): SimulatorControls | undefined {
  return controlsRegistry.get(bridge);
}

export function createMockBridge(): CanetteBridgeApi {
  const detector = new PlaybackDetector();
  const controller = new DuckingController();
  const records = createInitialSessions();

  const stateListeners = new Set<(snapshot: CanetteStateSnapshot) => void>();
  const simListeners = new Set<(state: SimulatorState) => void>();

  let frameCursor = INITIAL_FRAMES;
  let lastTickMs = Date.now();
  let simTimelinePlaying = false;
  let simMouseDown = false;
  let simRendering = false;
  let simSourceAudioHeld = false;
  let simSourceAudioPulseUntilMs = 0;
  let lastPeak = 0;

  let disposed = false;

  const cloneSessions = (): MediaSessionInfo[] =>
    records.map((rec) => ({
      ...rec.info,
      volume: clamp01(rec.currentVolume),
    }));

  const findRecord = (sessionId: string): MockSessionRecord | undefined =>
    records.find((rec) => rec.info.id === sessionId);

  const startVolumeRamp = (
    rec: MockSessionRecord,
    targetVolume: number,
    fadeMs: number,
    nowMs: number,
  ): void => {
    const clampedTarget = clamp01(targetVolume);
    if (fadeMs <= 0) {
      rec.currentVolume = clampedTarget;
      rec.rampFrom = clampedTarget;
      rec.rampTo = clampedTarget;
      rec.rampStartMs = nowMs;
      rec.rampDurationMs = 0;
      rec.info.volume = clampedTarget;
      return;
    }
    rec.rampFrom = rec.currentVolume;
    rec.rampTo = clampedTarget;
    rec.rampStartMs = nowMs;
    rec.rampDurationMs = fadeMs;
  };

  const advanceRamps = (nowMs: number): void => {
    for (const rec of records) {
      if (rec.rampDurationMs <= 0) {
        rec.info.volume = clamp01(rec.currentVolume);
        continue;
      }
      const elapsed = Math.max(0, nowMs - rec.rampStartMs);
      const t = Math.min(1, elapsed / rec.rampDurationMs);
      // Gentle cubic ease-out for tactile fade feel
      const eased = 1 - Math.pow(1 - t, 3);
      rec.currentVolume = clamp01(rec.rampFrom + (rec.rampTo - rec.rampFrom) * eased);
      rec.info.volume = rec.currentVolume;
      if (t >= 1) {
        rec.rampDurationMs = 0;
        rec.currentVolume = rec.rampTo;
        rec.info.volume = rec.rampTo;
      }
    }
  };

  const applyCommands = (commands: DuckCommand[], nowMs: number): void => {
    for (const cmd of commands) {
      const rec = findRecord(cmd.target.id);
      if (!rec) continue;
      if (cmd.type === 'duck') {
        rec.info.isDucked = true;
        startVolumeRamp(rec, rec.baseVolume * cmd.factor, cmd.fadeMs, nowMs);
      } else if (cmd.type === 'restore') {
        rec.info.isDucked = false;
        startVolumeRamp(rec, rec.baseVolume, cmd.fadeMs, nowMs);
      } else if (cmd.type === 'pause') {
        rec.info.playbackStatus = 'paused';
      } else if (cmd.type === 'resume') {
        rec.info.playbackStatus = 'playing';
      }
    }
  };

  const buildSnapshot = (): CanetteStateSnapshot => {
    const sessions = cloneSessions();
    const state = controller.getState();
    const activeTarget = state.activeTarget
      ? sessions.find((s) => s.id === state.activeTarget?.id) ?? state.activeTarget
      : null;
    const settings = controller.getSettings();

    return {
      version: PLUGIN_VERSION,
      resolve: {
        connected: true,
        isPlaying: detector.isPlaying(),
        isRendering: simRendering,
        currentTimecode: formatTimecode(frameCursor),
        projectName: 'Brand Anthem Cut',
        timelineName: 'Main Edit v3',
      },
      helperConnected: true,
      settings,
      sessions,
      activeTargetId: activeTarget?.id ?? null,
      activeTarget,
      automationStatus: state.automationStatus,
      statusText: state.statusText,
      effectiveVolumePercent: state.effectiveVolumePercent,
      error: null,
    };
  };

  const buildSimulatorState = (nowMs = Date.now()): SimulatorState => {
    const state = controller.getState();
    return {
      timelinePlaying: simTimelinePlaying,
      isMouseDown: simMouseDown,
      isRendering: simRendering,
      sourceAudioHeld: simSourceAudioHeld,
      sourceAudioPulsing: nowMs < simSourceAudioPulseUntilMs,
      resolveAudioPeak: lastPeak,
      currentTimecode: formatTimecode(frameCursor),
      sessions: cloneSessions(),
      automationStatus: state.automationStatus,
    };
  };

  const emitAll = (nowMs = Date.now()): CanetteStateSnapshot => {
    const snapshot = buildSnapshot();
    for (const listener of stateListeners) {
      listener(snapshot);
    }
    const simState = buildSimulatorState(nowMs);
    for (const listener of simListeners) {
      listener(simState);
    }
    return snapshot;
  };

  const runEvaluationTick = (nowMs: number): CanetteStateSnapshot => {
    const dtMs = Math.max(0, Math.min(250, nowMs - lastTickMs));
    lastTickMs = nowMs;

    if (!simRendering) {
      if (simMouseDown) {
        // Rapid scrub movement while mouse is held down to verify zero false duck
        frameCursor = (frameCursor + (dtMs * FPS * 2) / 1000) % MAX_FRAMES;
      } else if (simTimelinePlaying) {
        frameCursor = (frameCursor + (dtMs * FPS) / 1000) % MAX_FRAMES;
      }
    }

    const sourceActive = simSourceAudioHeld || nowMs < simSourceAudioPulseUntilMs;
    lastPeak = sourceActive && !simRendering ? 0.35 + 0.14 * Math.abs(Math.sin(nowMs / 65)) : 0;

    const timecode = formatTimecode(frameCursor);
    const settings = controller.getSettings();
    const detectedPlaying = detector.update({
      timecode,
      isMouseDown: simMouseDown,
      resolveAudioPeak: lastPeak,
      isRendering: simRendering,
      detectSourceViewerAudio: settings.detectSourceViewerAudio,
      nowMs,
    });

    advanceRamps(nowMs);

    const commands: DuckCommand[] = [];
    commands.push(...controller.updateSessions(cloneSessions(), nowMs));
    commands.push(
      ...controller.updateResolveState(
        {
          connected: true,
          isPlaying: detectedPlaying,
          isRendering: simRendering,
        },
        nowMs,
      ),
    );
    commands.push(...controller.tick(nowMs));

    if (commands.length > 0) {
      applyCommands(commands, nowMs);
      // Sync controller with updated playbackStatus/isDucked flags immediately
      controller.updateSessions(cloneSessions(), nowMs);
    }

    return emitAll(nowMs);
  };

  // Seed initial state before starting the loop
  controller.updateSessions(cloneSessions(), lastTickMs);
  controller.updateResolveState(
    { connected: true, isPlaying: false, isRendering: false },
    lastTickMs,
  );

  const timerId = window.setInterval(() => {
    if (!disposed) {
      runEvaluationTick(Date.now());
    }
  }, TICK_MS);

  const handleBeforeUnload = (): void => {
    controls.dispose();
  };
  window.addEventListener('beforeunload', handleBeforeUnload);

  const setMode = async (mode: DuckMode): Promise<CanetteStateSnapshot> => {
    const nowMs = Date.now();
    const cmds = controller.updateSettings({ mode }, nowMs);
    applyCommands(cmds, nowMs);
    controller.updateSessions(cloneSessions(), nowMs);
    return emitAll(nowMs);
  };

  const setDuckLevel = async (percent: number): Promise<CanetteStateSnapshot> => {
    const nowMs = Date.now();
    const clamped = Math.max(0, Math.min(80, Math.round(percent)));
    const cmds = controller.updateSettings({ duckLevelPercent: clamped }, nowMs);
    applyCommands(cmds, nowMs);
    controller.updateSessions(cloneSessions(), nowMs);
    return emitAll(nowMs);
  };

  const setTarget = async (targetMode: 'auto' | string): Promise<CanetteStateSnapshot> => {
    const nowMs = Date.now();
    const cmds = controller.updateSettings({ targetMode }, nowMs);
    applyCommands(cmds, nowMs);
    controller.updateSessions(cloneSessions(), nowMs);
    return emitAll(nowMs);
  };

  const setSourceAudioDetection = async (enabled: boolean): Promise<CanetteStateSnapshot> => {
    const nowMs = Date.now();
    const cmds = controller.updateSettings({ detectSourceViewerAudio: enabled }, nowMs);
    applyCommands(cmds, nowMs);
    return runEvaluationTick(nowMs);
  };

  const setAlwaysOnTop = async (enabled: boolean): Promise<CanetteStateSnapshot> => {
    const nowMs = Date.now();
    const cmds = controller.updateSettings({ alwaysOnTop: enabled }, nowMs);
    applyCommands(cmds, nowMs);
    return emitAll(nowMs);
  };

  const mediaCommand = async (action: MediaAction, sessionId?: string): Promise<boolean> => {
    const nowMs = Date.now();
    const targetId = sessionId ?? controller.getState().activeTarget?.id;
    const rec = targetId ? findRecord(targetId) : undefined;
    if (!rec) return false;

    if (action === 'play') {
      rec.info.playbackStatus = 'playing';
    } else if (action === 'pause') {
      rec.info.playbackStatus = 'paused';
    } else if (action === 'toggle') {
      rec.info.playbackStatus = rec.info.playbackStatus === 'playing' ? 'paused' : 'playing';
    } else if (action === 'next') {
      rec.trackIndex = (rec.trackIndex + 1) % rec.tracks.length;
      const track = rec.tracks[rec.trackIndex];
      rec.info.title = track.title;
      rec.info.artist = track.artist;
      rec.info.album = track.album;
    } else if (action === 'previous') {
      rec.trackIndex = (rec.trackIndex - 1 + rec.tracks.length) % rec.tracks.length;
      const track = rec.tracks[rec.trackIndex];
      rec.info.title = track.title;
      rec.info.artist = track.artist;
      rec.info.album = track.album;
    }

    const cmds = controller.updateSessions(cloneSessions(), nowMs);
    applyCommands(cmds, nowMs);
    controller.updateSessions(cloneSessions(), nowMs);
    emitAll(nowMs);
    return true;
  };

  const bridge: CanetteBridgeApi = {
    isMock: true,
    async getState() {
      return buildSnapshot();
    },
    setMode,
    setDuckLevel,
    setTarget,
    setSourceAudioDetection,
    setAlwaysOnTop,
    mediaCommand,
    async refreshSessions() {
      const nowMs = Date.now();
      return runEvaluationTick(nowMs);
    },
    onStateChange(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  };

  const controls: SimulatorControls = {
    toggleTimeline() {
      simTimelinePlaying = !simTimelinePlaying;
      runEvaluationTick(Date.now());
    },
    setMouseDown(down: boolean) {
      simMouseDown = down;
      runEvaluationTick(Date.now());
    },
    toggleRendering() {
      simRendering = !simRendering;
      runEvaluationTick(Date.now());
    },
    toggleSourceAudio() {
      simSourceAudioHeld = !simSourceAudioHeld;
      runEvaluationTick(Date.now());
    },
    pulseSourceAudio(durationMs = 1400) {
      simSourceAudioPulseUntilMs = Date.now() + durationMs;
      runEvaluationTick(Date.now());
    },
    toggleSessionPlayback(sessionId: string) {
      void mediaCommand('toggle', sessionId);
    },
    getState() {
      return buildSimulatorState();
    },
    subscribe(listener) {
      simListeners.add(listener);
      listener(buildSimulatorState());
      return () => {
        simListeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      window.clearInterval(timerId);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      const shutdownCmds = controller.shutdown();
      applyCommands(shutdownCmds, Date.now());
      stateListeners.clear();
      simListeners.clear();
    },
  };

  controlsRegistry.set(bridge, controls);
  return bridge;
}

export function mountSimulatorDrawer(
  container: HTMLElement,
  controls: SimulatorControls,
): () => void {
  container.hidden = false;
  container.innerHTML = '';

  const drawer = document.createElement('section');
  drawer.className = 'sim-drawer';
  drawer.setAttribute('aria-label', 'Resolve Simulator');

  const headerBtn = document.createElement('button');
  headerBtn.type = 'button';
  headerBtn.className = 'sim-header';
  headerBtn.setAttribute('aria-expanded', 'true');
  headerBtn.setAttribute('aria-controls', 'sim-drawer-body');
  headerBtn.innerHTML = `
    <span class="sim-header-left">
      <span>Resolve Simulator</span>
      <span class="sim-badge">Preview</span>
    </span>
    <svg class="sim-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="6 9 12 15 18 9" />
    </svg>
  `;

  const body = document.createElement('div');
  body.id = 'sim-drawer-body';
  body.className = 'sim-body';

  // Group 1: Timeline transport & scrub guard
  const timelineGroup = document.createElement('div');
  timelineGroup.className = 'sim-group';
  const timelineLabel = document.createElement('div');
  timelineLabel.className = 'sim-group-label';
  timelineLabel.textContent = 'Timeline & Scrub Guard';

  const timelineGrid = document.createElement('div');
  timelineGrid.className = 'sim-grid';

  const playTimelineBtn = document.createElement('button');
  playTimelineBtn.type = 'button';
  playTimelineBtn.className = 'sim-btn';
  playTimelineBtn.setAttribute('aria-pressed', 'false');
  playTimelineBtn.textContent = 'Play Timeline';

  const scrubBtn = document.createElement('button');
  scrubBtn.type = 'button';
  scrubBtn.className = 'sim-btn';
  scrubBtn.setAttribute('aria-pressed', 'false');
  scrubBtn.textContent = 'Hold Mouse Scrub';

  const scrubHint = document.createElement('div');
  scrubHint.className = 'sim-hint';
  scrubHint.textContent = 'Hold to scrub timecode with mouse down — verifies no false duck.';

  timelineGrid.append(playTimelineBtn, scrubBtn);
  timelineGroup.append(timelineLabel, timelineGrid, scrubHint);

  // Group 2: Render & Source Viewer Audio
  const stateGroup = document.createElement('div');
  stateGroup.className = 'sim-group';
  const stateLabel = document.createElement('div');
  stateLabel.className = 'sim-group-label';
  stateLabel.textContent = 'Deliver & Source Viewer';

  const renderBtn = document.createElement('button');
  renderBtn.type = 'button';
  renderBtn.className = 'sim-btn';
  renderBtn.setAttribute('aria-pressed', 'false');
  renderBtn.textContent = 'Deliver Render: Off';

  const audioRow = document.createElement('div');
  audioRow.className = 'sim-audio-row';

  const sourceAudioBtn = document.createElement('button');
  sourceAudioBtn.type = 'button';
  sourceAudioBtn.className = 'sim-btn';
  sourceAudioBtn.setAttribute('aria-pressed', 'false');
  sourceAudioBtn.textContent = 'Source Viewer Audio: Off';

  const pulseBtn = document.createElement('button');
  pulseBtn.type = 'button';
  pulseBtn.className = 'sim-btn';
  pulseBtn.textContent = 'Pulse';
  pulseBtn.title = 'Emit a 1.4s Source Viewer audio peak';

  audioRow.append(sourceAudioBtn, pulseBtn);
  stateGroup.append(stateLabel, renderBtn, audioRow);

  // Group 3: Quick session playback toggles
  const sessionsGroup = document.createElement('div');
  sessionsGroup.className = 'sim-group';
  const sessionsLabel = document.createElement('div');
  sessionsLabel.className = 'sim-group-label';
  sessionsLabel.textContent = 'Music Sessions';

  const sessionsList = document.createElement('div');
  sessionsList.className = 'sim-sessions';

  sessionsGroup.append(sessionsLabel, sessionsList);

  body.append(timelineGroup, stateGroup, sessionsGroup);
  drawer.append(headerBtn, body);
  container.append(drawer);

  // Collapse toggle
  let expanded = true;
  headerBtn.addEventListener('click', () => {
    expanded = !expanded;
    headerBtn.setAttribute('aria-expanded', String(expanded));
    body.hidden = !expanded;
  });

  // Timeline play/stop
  playTimelineBtn.addEventListener('click', () => {
    controls.toggleTimeline();
  });

  // Mouse scrub hold (pointer + keyboard accessible)
  const releaseScrub = (): void => {
    controls.setMouseDown(false);
  };
  scrubBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    scrubBtn.setPointerCapture?.(e.pointerId);
    controls.setMouseDown(true);
  });
  scrubBtn.addEventListener('pointerup', releaseScrub);
  scrubBtn.addEventListener('pointercancel', releaseScrub);
  scrubBtn.addEventListener('lostpointercapture', releaseScrub);
  scrubBtn.addEventListener('keydown', (e) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault();
      controls.setMouseDown(true);
    }
  });
  scrubBtn.addEventListener('keyup', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      controls.setMouseDown(false);
    }
  });

  // Render toggle
  renderBtn.addEventListener('click', () => {
    controls.toggleRendering();
  });

  // Source viewer audio toggle & pulse
  sourceAudioBtn.addEventListener('click', () => {
    controls.toggleSourceAudio();
  });
  pulseBtn.addEventListener('click', () => {
    controls.pulseSourceAudio(1400);
  });

  // Maintain session row elements cleanly without thrashing focus
  const sessionRowMap = new Map<
    string,
    {
      row: HTMLDivElement;
      subEl: HTMLDivElement;
      btn: HTMLButtonElement;
    }
  >();

  const renderSimState = (sim: SimulatorState): void => {
    playTimelineBtn.textContent = sim.timelinePlaying ? 'Stop Timeline' : 'Play Timeline';
    playTimelineBtn.setAttribute('aria-pressed', String(sim.timelinePlaying));
    playTimelineBtn.classList.toggle('is-active-green', sim.timelinePlaying);

    scrubBtn.textContent = sim.isMouseDown ? 'Scrubbing…' : 'Hold Mouse Scrub';
    scrubBtn.setAttribute('aria-pressed', String(sim.isMouseDown));
    scrubBtn.classList.toggle('is-active-amber', sim.isMouseDown);

    renderBtn.textContent = sim.isRendering ? 'Deliver Render: Active' : 'Deliver Render: Off';
    renderBtn.setAttribute('aria-pressed', String(sim.isRendering));
    renderBtn.classList.toggle('is-active-coral', sim.isRendering);

    const audioOn = sim.sourceAudioHeld || sim.sourceAudioPulsing;
    sourceAudioBtn.textContent = sim.sourceAudioHeld
      ? 'Source Viewer Audio: On'
      : sim.sourceAudioPulsing
        ? 'Source Viewer Audio: Peak'
        : 'Source Viewer Audio: Off';
    sourceAudioBtn.setAttribute('aria-pressed', String(audioOn));
    sourceAudioBtn.classList.toggle('is-active-amber', audioOn);

    const activeIds = new Set(sim.sessions.map((s) => s.id));
    for (const [id, entry] of sessionRowMap) {
      if (!activeIds.has(id)) {
        entry.row.remove();
        sessionRowMap.delete(id);
      }
    }

    for (const session of sim.sessions) {
      let entry = sessionRowMap.get(session.id);
      if (!entry) {
        const row = document.createElement('div');
        row.className = 'sim-session-row';

        const meta = document.createElement('div');
        meta.className = 'sim-session-meta';

        const name = document.createElement('div');
        name.className = 'sim-session-name';
        const nameText = document.createElement('span');
        nameText.textContent = session.kind === 'browser' ? 'Chrome (YT Music)' : session.displayName;
        name.append(nameText);
        if (session.isBrowser) {
          const tag = document.createElement('span');
          tag.className = 'sim-session-tag';
          tag.textContent = 'browser';
          name.append(tag);
        }

        const subEl = document.createElement('div');
        subEl.className = 'sim-session-sub';

        meta.append(name, subEl);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sim-session-toggle';
        btn.addEventListener('click', () => {
          controls.toggleSessionPlayback(session.id);
        });

        row.append(meta, btn);
        sessionsList.append(row);
        entry = { row, subEl, btn };
        sessionRowMap.set(session.id, entry);
      }

      const isPlaying = session.playbackStatus === 'playing';
      const volPct = Math.round(session.volume * 100);
      const duckLabel = session.isDucked ? ' · ducked' : '';
      entry.subEl.textContent = `${session.playbackStatus} · ${volPct}%${duckLabel}`;
      entry.btn.textContent = isPlaying ? 'Pause' : 'Play';
      entry.btn.setAttribute('aria-pressed', String(isPlaying));
      entry.btn.setAttribute(
        'aria-label',
        `${isPlaying ? 'Pause' : 'Play'} ${session.displayName}`,
      );
      entry.btn.classList.toggle('is-playing', isPlaying);
    }
  };

  const unsubscribe = controls.subscribe(renderSimState);
  return () => {
    unsubscribe();
    container.innerHTML = '';
    container.hidden = true;
  };
}
