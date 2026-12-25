import type {
  CanetteBridgeApi,
  CanetteStateSnapshot,
  DuckMode,
  MediaAction,
  PlayerKind,
} from '../core/types';
import {
  createMockBridge,
  getSimulatorControls,
  mountSimulatorDrawer,
} from './mockBridge';

declare global {
  interface Window {
    canette?: CanetteBridgeApi;
  }
}

const PLAYER_ICONS: Record<PlayerKind, string> = {
  spotify: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M5.5 8.5c4.2-1.2 9.1-.8 13 1.2" />
    <path d="M6.8 12.2c3.4-.9 7.3-.6 10.4 1" />
    <path d="M8.1 15.8c2.6-.7 5.5-.4 7.8.8" />
  </svg>`,
  apple_music: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9 17.5V6.5l10-2v11" />
    <circle cx="6.8" cy="17.5" r="2.2" />
    <circle cx="16.8" cy="15.5" r="2.2" />
  </svg>`,
  youtube_music_app: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" />
    <circle cx="12" cy="12" r="5" opacity="0.55" />
    <polygon points="10.8 9.6 15 12 10.8 14.4" fill="currentColor" stroke="none" />
  </svg>`,
  browser: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" />
    <line x1="3.8" y1="12" x2="20.2" y2="12" />
    <path d="M12 3.5c2.2 2.4 3.4 5.4 3.4 8.5s-1.2 6.1-3.4 8.5c-2.2-2.4-3.4-5.4-3.4-8.5s1.2-6.1 3.4-8.5z" />
  </svg>`,
  other: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9 18V7l9-2v11" />
    <circle cx="6.5" cy="18" r="2.2" />
  </svg>`,
};

const PLAY_ICON_PATH =
  '<path d="M7.5 5.4a1 1 0 0 1 1.5-.86l10.2 6.6a1 1 0 0 1 0 1.72L9 19.46a1 1 0 0 1-1.5-.86V5.4z" />';
const PAUSE_ICON_PATH =
  '<rect x="6.5" y="5" width="4" height="14" rx="1.2" /><rect x="13.5" y="5" width="4" height="14" rx="1.2" />';

function getEl<T extends Element>(id: string): T {
  const el: Element | null = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required element #${id}`);
  }
  return el as T;
}

function init(): void {
  const panelEl = document.querySelector<HTMLElement>('.canette-panel');
  const appVersionEl = getEl<HTMLSpanElement>('app-version');
  const resolvePillEl = getEl<HTMLDivElement>('resolve-pill');
  const resolvePillLabelEl = getEl<HTMLSpanElement>('resolve-pill-label');
  const pinBtn = getEl<HTMLButtonElement>('pin-btn');

  const playerBadgeEl = getEl<HTMLDivElement>('player-badge');
  const targetSelect = getEl<HTMLSelectElement>('target-select');
  const refreshBtn = getEl<HTMLButtonElement>('refresh-btn');
  const trackTitleEl = getEl<HTMLDivElement>('track-title');
  const trackArtistEl = getEl<HTMLDivElement>('track-artist');
  const browserPillEl = getEl<HTMLDivElement>('browser-pill');

  const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.seg-btn'));

  const duckControlsEl = getEl<HTMLDivElement>('duck-controls');
  const duckValueBadgeEl = getEl<HTMLSpanElement>('duck-value-badge');
  const duckSlider = getEl<HTMLInputElement>('duck-slider');
  const levelMeterBaseEl = getEl<HTMLDivElement>('level-meter-base');
  const levelMeterFillEl = getEl<HTMLDivElement>('level-meter-fill');
  const levelMeterTickEl = getEl<HTMLDivElement>('level-meter-tick');
  const levelMeterLabelEl = getEl<HTMLSpanElement>('level-meter-label');
  const levelMeterValueEl = getEl<HTMLSpanElement>('level-meter-value');
  const sourceAudioToggle = getEl<HTMLInputElement>('source-audio-toggle');

  const btnPrev = getEl<HTMLButtonElement>('btn-prev');
  const btnPlayPause = getEl<HTMLButtonElement>('btn-play-pause');
  const playPauseIcon = getEl<SVGElement>('play-pause-icon');
  const btnNext = getEl<HTMLButtonElement>('btn-next');

  const statusDotEl = getEl<HTMLSpanElement>('status-dot');
  const statusTextEl = getEl<HTMLSpanElement>('status-text');
  const timecodeEl = getEl<HTMLSpanElement>('timecode');
  const simulatorMount = getEl<HTMLDivElement>('simulator-mount');

  // Detect real Electron Resolve bridge vs browser preview fallback
  let bridge: CanetteBridgeApi;
  if (window.canette) {
    bridge = window.canette;
  } else {
    document.body.classList.add('preview-mode');
    bridge = createMockBridge();
    const simControls = getSimulatorControls(bridge);
    if (simControls) {
      mountSimulatorDrawer(simulatorMount, simControls);
    }
  }

  let currentSnapshot: CanetteStateSnapshot | null = null;
  let lastBadgeKind: PlayerKind | null = null;
  let lastPlayIconState: boolean | null = null;
  let isDraggingSlider = false;
  let sliderValueDuringDrag: number | null = null;
  const baselineVolumeBySession = new Map<string, number>();

  const updateSliderFill = (value: number): void => {
    const pct = Math.max(0, Math.min(100, (value / 80) * 100));
    duckSlider.style.setProperty('--fill-percent', `${pct}%`);
  };

  const syncTargetOptions = (snapshot: CanetteStateSnapshot): void => {
    const desiredValues = new Set<string>(['auto', ...snapshot.sessions.map((s) => s.id)]);

    // Remove stale options (never wipe existing matching options so focus/open menu stays intact)
    for (const option of Array.from(targetSelect.options)) {
      if (!desiredValues.has(option.value)) {
        option.remove();
      }
    }

    // Ensure Auto-Follow exists as option 0
    let autoOpt = targetSelect.querySelector<HTMLOptionElement>('option[value="auto"]');
    if (!autoOpt) {
      autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      targetSelect.prepend(autoOpt);
    }
    const autoLabel =
      snapshot.activeTarget && snapshot.settings.targetMode === 'auto'
        ? `Auto-Follow · ${snapshot.activeTarget.displayName}`
        : 'Auto-Follow';
    if (autoOpt.textContent !== autoLabel) {
      autoOpt.textContent = autoLabel;
    }

    // Ensure each session has a stable option element
    for (const session of snapshot.sessions) {
      let opt = targetSelect.querySelector<HTMLOptionElement>(
        `option[value="${CSS.escape(session.id)}"]`,
      );
      if (!opt) {
        opt = document.createElement('option');
        opt.value = session.id;
        targetSelect.append(opt);
      }
      const suffix = session.playbackStatus === 'playing' ? ' ●' : '';
      const label = session.isBrowser
        ? `${session.displayName} (Browser)${suffix}`
        : `${session.displayName}${suffix}`;
      if (opt.textContent !== label) {
        opt.textContent = label;
      }
    }

    // Preserve selection only if not actively interacting differently, or sync to authoritative mode
    const desiredSelected =
      snapshot.settings.targetMode === 'auto' || desiredValues.has(snapshot.settings.targetMode)
        ? snapshot.settings.targetMode
        : 'auto';
    if (targetSelect.value !== desiredSelected) {
      targetSelect.value = desiredSelected;
    }
  };

  const render = (snapshot: CanetteStateSnapshot): void => {
    currentSnapshot = snapshot;

    // 1. Header Bar
    appVersionEl.textContent = `v${snapshot.version}`;

    const isConnected = snapshot.resolve.connected;
    const isRendering = isConnected && snapshot.resolve.isRendering;
    resolvePillEl.classList.toggle('is-connected', isConnected && !isRendering);
    resolvePillEl.classList.toggle('is-rendering', isRendering);
    resolvePillEl.classList.toggle('is-disconnected', !isConnected);
    resolvePillLabelEl.textContent = !isConnected
      ? 'Disconnected'
      : isRendering
        ? 'Rendering'
        : 'Resolve Studio';

    const pinned = snapshot.settings.alwaysOnTop;
    pinBtn.classList.toggle('is-pinned', pinned);
    pinBtn.setAttribute('aria-pressed', String(pinned));
    pinBtn.title = pinned ? 'Always on top (enabled)' : 'Always on top (disabled)';

    const isDucked = snapshot.automationStatus === 'ducked';
    const isPausedForTimeline = snapshot.automationStatus === 'paused_for_timeline';
    panelEl?.classList.toggle('is-ducked', isDucked);

    // 2. Now Playing & Target Card
    syncTargetOptions(snapshot);

    const target = snapshot.activeTarget;
    const badgeKind: PlayerKind = target?.kind ?? 'other';
    if (lastBadgeKind !== badgeKind) {
      playerBadgeEl.dataset.kind = badgeKind;
      playerBadgeEl.innerHTML = PLAYER_ICONS[badgeKind];
      lastBadgeKind = badgeKind;
    }

    if (target) {
      const displayTitle = target.title.trim() || target.displayName;
      const displayArtist =
        target.artist.trim() || (target.album.trim() ? target.album : target.processName);
      trackTitleEl.textContent = displayTitle;
      trackTitleEl.title = displayTitle;
      trackTitleEl.classList.remove('is-empty');
      trackArtistEl.textContent = displayArtist;
      trackArtistEl.title = displayArtist;
    } else {
      trackTitleEl.textContent = 'No active music player';
      trackTitleEl.title = 'No active music player';
      trackTitleEl.classList.add('is-empty');
      trackArtistEl.textContent = 'Open Spotify, Apple Music, or YT Music';
      trackArtistEl.title = '';
    }

    browserPillEl.hidden = !(target?.isBrowser === true);

    // Track unducked baseline volumes so the ghost marker stays steady while ducking
    for (const s of snapshot.sessions) {
      if (!s.isDucked) {
        baselineVolumeBySession.set(s.id, s.volume);
      }
    }

    // 3. Mode Segmented Control
    const activeMode = snapshot.settings.mode;
    for (const btn of modeButtons) {
      const isMatch = btn.dataset.mode === activeMode;
      btn.classList.toggle('is-active', isMatch);
      btn.setAttribute('aria-pressed', String(isMatch));
    }

    // 4. Duck Volume Card
    const duckDisabled = activeMode !== 'duck';
    duckControlsEl.classList.toggle('is-disabled', duckDisabled);
    duckSlider.disabled = duckDisabled;

    const sliderValue =
      isDraggingSlider && sliderValueDuringDrag !== null
        ? sliderValueDuringDrag
        : Math.round(snapshot.settings.duckLevelPercent);
    if (!isDraggingSlider && Number(duckSlider.value) !== sliderValue) {
      duckSlider.value = String(sliderValue);
    }
    duckValueBadgeEl.textContent = `${sliderValue}%`;
    updateSliderFill(sliderValue);

    // Live attenuation bar
    if (target) {
      const currentPct = Math.max(0, Math.min(100, Math.round(target.volume * 100)));
      const storedBase = baselineVolumeBySession.get(target.id);
      const basePct = target.isDucked
        ? Math.max(
            currentPct,
            Math.round((storedBase ?? target.volume) * 100),
          )
        : currentPct;

      levelMeterBaseEl.style.width = `${basePct}%`;
      levelMeterFillEl.style.width = `${currentPct}%`;
      levelMeterTickEl.style.left = `${basePct}%`;
      levelMeterTickEl.classList.toggle('is-visible', target.isDucked && basePct > 0);

      levelMeterFillEl.classList.toggle('is-ducked', target.isDucked || isDucked);
      levelMeterFillEl.classList.toggle(
        'is-playing',
        !target.isDucked && !isDucked && target.playbackStatus === 'playing',
      );

      const readoutPct =
        target.isDucked && snapshot.effectiveVolumePercent !== null
          ? snapshot.effectiveVolumePercent
          : currentPct;
      levelMeterLabelEl.textContent = target.isDucked ? 'Attenuated output' : 'Live output';
      levelMeterValueEl.textContent = target.isDucked ? `${readoutPct}% of ${basePct}%` : `${readoutPct}%`;
      levelMeterValueEl.classList.toggle('is-ducked', target.isDucked || isDucked);
      levelMeterValueEl.classList.toggle(
        'is-playing',
        !target.isDucked && !isDucked && target.playbackStatus === 'playing',
      );
    } else {
      levelMeterBaseEl.style.width = '0%';
      levelMeterFillEl.style.width = '0%';
      levelMeterTickEl.classList.remove('is-visible');
      levelMeterFillEl.classList.remove('is-ducked', 'is-playing');
      levelMeterLabelEl.textContent = 'Live output';
      levelMeterValueEl.textContent = '—';
      levelMeterValueEl.classList.remove('is-ducked', 'is-playing');
    }

    if (sourceAudioToggle.checked !== snapshot.settings.detectSourceViewerAudio) {
      sourceAudioToggle.checked = snapshot.settings.detectSourceViewerAudio;
    }

    // 5. Your Music Remote Card
    const hasTarget = Boolean(target);
    btnPrev.disabled = !hasTarget;
    btnPlayPause.disabled = !hasTarget;
    btnNext.disabled = !hasTarget;

    const isMusicPlaying = target?.playbackStatus === 'playing';
    if (lastPlayIconState !== isMusicPlaying) {
      playPauseIcon.innerHTML = isMusicPlaying ? PAUSE_ICON_PATH : PLAY_ICON_PATH;
      lastPlayIconState = isMusicPlaying;
    }
    btnPlayPause.setAttribute('aria-label', isMusicPlaying ? 'Pause music' : 'Play music');
    btnPlayPause.setAttribute('aria-pressed', String(isMusicPlaying));
    btnPlayPause.classList.toggle('is-playing', isMusicPlaying && !isDucked);
    btnPlayPause.classList.toggle('is-ducked', isDucked);
    btnPlayPause.classList.toggle('is-paused-timeline', isPausedForTimeline);

    // 6. Real-Time Status Footer
    statusDotEl.className = `status-dot status-${snapshot.automationStatus}`;
    if (snapshot.error) {
      statusTextEl.textContent = snapshot.error;
      statusTextEl.title = snapshot.error;
      statusTextEl.className = 'status-text is-error';
    } else {
      statusTextEl.textContent = snapshot.statusText;
      statusTextEl.title = snapshot.statusText;
      statusTextEl.className = 'status-text';
      if (isDucked) statusTextEl.classList.add('is-ducked');
      if (isRendering) statusTextEl.classList.add('is-rendering');
      if (isPausedForTimeline) statusTextEl.classList.add('is-paused-timeline');
    }

    if (snapshot.resolve.connected && snapshot.resolve.currentTimecode) {
      timecodeEl.textContent = snapshot.resolve.currentTimecode;
      timecodeEl.hidden = false;
    } else {
      timecodeEl.hidden = true;
    }
  };

  // Wire controls
  pinBtn.addEventListener('click', () => {
    if (!currentSnapshot) return;
    void bridge.setAlwaysOnTop(!currentSnapshot.settings.alwaysOnTop).then(render);
  });

  targetSelect.addEventListener('change', () => {
    void bridge.setTarget(targetSelect.value).then(render);
  });

  let refreshSpinTimer: number | null = null;
  refreshBtn.addEventListener('click', () => {
    refreshBtn.classList.remove('is-spinning');
    // Force reflow so rapid clicks restart spin animation cleanly
    void refreshBtn.offsetWidth;
    refreshBtn.classList.add('is-spinning');
    if (refreshSpinTimer !== null) window.clearTimeout(refreshSpinTimer);
    refreshSpinTimer = window.setTimeout(() => {
      refreshBtn.classList.remove('is-spinning');
    }, 450);

    void bridge.refreshSessions().then(render);
  });

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as DuckMode | undefined;
      if (!mode) return;
      void bridge.setMode(mode).then(render);
    });
  }

  const endSliderDrag = (): void => {
    if (!isDraggingSlider) return;
    isDraggingSlider = false;
    const finalVal = sliderValueDuringDrag ?? Number(duckSlider.value);
    sliderValueDuringDrag = null;
    void bridge.setDuckLevel(finalVal).then(render);
  };

  duckSlider.addEventListener('pointerdown', () => {
    isDraggingSlider = true;
    sliderValueDuringDrag = Number(duckSlider.value);
  });
  duckSlider.addEventListener('pointerup', endSliderDrag);
  duckSlider.addEventListener('pointercancel', endSliderDrag);
  duckSlider.addEventListener('blur', endSliderDrag);

  duckSlider.addEventListener('input', () => {
    const val = Number(duckSlider.value);
    if (isDraggingSlider) {
      sliderValueDuringDrag = val;
    }
    duckValueBadgeEl.textContent = `${val}%`;
    updateSliderFill(val);
    void bridge.setDuckLevel(val).then(render);
  });

  duckSlider.addEventListener('change', () => {
    const val = Number(duckSlider.value);
    isDraggingSlider = false;
    sliderValueDuringDrag = null;
    void bridge.setDuckLevel(val).then(render);
  });

  sourceAudioToggle.addEventListener('change', () => {
    void bridge.setSourceAudioDetection(sourceAudioToggle.checked).then(render);
  });

  const dispatchMedia = (action: MediaAction): void => {
    const targetId = currentSnapshot?.activeTarget?.id;
    void bridge.mediaCommand(action, targetId);
  };

  btnPrev.addEventListener('click', () => dispatchMedia('previous'));
  btnPlayPause.addEventListener('click', () => dispatchMedia('toggle'));
  btnNext.addEventListener('click', () => dispatchMedia('next'));

  // Subscribe & hydrate
  const unsubscribe = bridge.onStateChange(render);
  window.addEventListener('beforeunload', () => {
    unsubscribe();
  });

  void bridge
    .getState()
    .then(render)
    .catch((err: unknown) => {
      statusDotEl.className = 'status-dot status-disconnected';
      statusTextEl.className = 'status-text is-error';
      statusTextEl.textContent =
        err instanceof Error ? err.message : 'Failed to connect to Canette engine';
    });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
