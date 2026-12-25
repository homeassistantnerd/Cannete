import path from 'node:path';
import { DuckingController, type DuckCommand } from '../core/duckingController';
import { PlaybackDetector } from '../core/playbackDetector';
import {
  DEFAULT_SETTINGS,
  PLUGIN_ID,
  PLUGIN_VERSION,
  type CanetteStateSnapshot,
  type DuckMode,
  type MediaAction,
  type MediaSessionInfo,
  type ProbeResult,
  type ResolveState,
  type WindowBounds,
} from '../core/types';
import { HelperClient } from './helperClient';
import { ResolveAdapter } from './resolveAdapter';
import { SettingsStore } from './settingsStore';

interface ElectronApp {
  requestSingleInstanceLock(): boolean;
  quit(): void;
  whenReady(): Promise<void>;
  getPath(name: string): string;
  on(event: 'second-instance', listener: () => void): void;
  on(event: 'before-quit', listener: (event: { preventDefault(): void }) => void): void;
  on(event: 'window-all-closed', listener: () => void): void;
}

interface ElectronBrowserWindowOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  x?: number;
  y?: number;
  backgroundColor: string;
  autoHideMenuBar: boolean;
  title: string;
  alwaysOnTop: boolean;
  webPreferences: {
    preload: string;
    contextIsolation: boolean;
    nodeIntegration: boolean;
  };
}

interface ElectronBrowserWindow {
  loadFile(filePath: string): Promise<void>;
  setAlwaysOnTop(flag: boolean): void;
  getBounds(): WindowBounds;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  webContents: {
    isDestroyed(): boolean;
    send(channel: string, payload: unknown): void;
  };
  on(event: 'resize' | 'move' | 'close' | 'closed', listener: () => void): void;
}

interface ElectronIpcMain {
  handle(channel: string, listener: (_event: unknown, ...args: unknown[]) => unknown): void;
}

interface ElectronModule {
  app: ElectronApp;
  BrowserWindow: new (options: ElectronBrowserWindowOptions) => ElectronBrowserWindow;
  ipcMain: ElectronIpcMain;
}

const { app, BrowserWindow, ipcMain } = require('electron') as ElectronModule;

const POLL_INTERVAL_MS = 60;
const SESSION_REFRESH_INTERVAL_MS = 1000;
const RESOLVE_RETRY_INTERVAL_MS = 3000;
const BOUNDS_SAVE_DEBOUNCE_MS = 250;
const POST_MEDIA_REFRESH_DELAY_MS = 150;
const STATE_CHANGED_CHANNEL = 'canette:state-changed';

const VALID_MODES = new Set<DuckMode>(['duck', 'pause', 'bypass']);
const VALID_MEDIA_ACTIONS = new Set<MediaAction>(['play', 'pause', 'toggle', 'next', 'previous']);

const EMPTY_PROBE: ProbeResult = {
  isMouseDown: false,
  resolveAudioPeak: 0,
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  let mainWindow: ElectronBrowserWindow | null = null;
  let settingsStore: SettingsStore | null = null;
  let resolveAdapter: ResolveAdapter | null = null;
  let helperClient: HelperClient | null = null;
  let playbackDetector: PlaybackDetector | null = null;
  let controller: DuckingController | null = null;

  let currentSessions: MediaSessionInfo[] = [];
  let resolveState: ResolveState = {
    connected: false,
    isPlaying: false,
    isRendering: false,
    currentTimecode: null,
    projectName: null,
    timelineName: null,
  };
  let lastError: string | null = null;
  let lastBroadcastSignature = '';

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let boundsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let mediaRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let pollInFlight = false;
  let sessionRefreshInFlight = false;
  let lastSessionRefreshAtMs = 0;
  let lastResolveRetryAtMs = 0;
  let resolveRetryInFlight = false;

  // Serialize helper commands so concurrent poll/IPC events cannot reorder duck and restore.
  let commandChain: Promise<void> = Promise.resolve();
  let cleanupPromise: Promise<void> | null = null;
  let cleanupFinished = false;
  let quitAllowedAfterCleanup = false;
  let shuttingDown = false;

  const buildSnapshot = (): CanetteStateSnapshot => {
    const activeSettings = controller
      ? controller.getSettings()
      : settingsStore
        ? settingsStore.load()
        : { ...DEFAULT_SETTINGS };

    const duckState = controller
      ? controller.getState()
      : {
          automationStatus: 'disconnected' as const,
          statusText: 'waiting for DaVinci Resolve',
          activeTarget: null,
          isDucked: false,
          pausedByCanette: false,
          effectiveVolumePercent: null,
        };

    return {
      version: PLUGIN_VERSION,
      resolve: { ...resolveState },
      helperConnected: helperClient ? helperClient.isConnected() : false,
      settings: activeSettings,
      sessions: currentSessions.map((session) => ({ ...session })),
      activeTargetId: duckState.activeTarget?.id ?? null,
      activeTarget: duckState.activeTarget ? { ...duckState.activeTarget } : null,
      automationStatus: duckState.automationStatus,
      statusText: duckState.statusText,
      effectiveVolumePercent: duckState.effectiveVolumePercent,
      error: lastError,
    };
  };

  const broadcastIfChanged = (force = false): CanetteStateSnapshot => {
    const snapshot = buildSnapshot();
    const signature = JSON.stringify(snapshot);
    if (!force && signature === lastBroadcastSignature) {
      return snapshot;
    }
    lastBroadcastSignature = signature;

    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(STATE_CHANGED_CHANNEL, snapshot);
    }
    return snapshot;
  };

  const executeSingleCommand = async (command: DuckCommand): Promise<void> => {
    if (!helperClient || !helperClient.isConnected()) {
      return;
    }

    try {
      switch (command.type) {
        case 'duck':
          await helperClient.duckApp(command.target.processName, command.factor, command.fadeMs);
          break;
        case 'restore':
          await helperClient.restoreApp(command.target.processName, command.fadeMs);
          break;
        case 'pause':
          await helperClient.mediaControl(command.target.id, 'pause');
          break;
        case 'resume':
          await helperClient.mediaControl(command.target.id, 'play');
          break;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  };

  const enqueueCommands = (commands: DuckCommand[]): Promise<void> => {
    if (commands.length === 0) {
      return commandChain;
    }

    commandChain = commandChain
      .then(async () => {
        for (const cmd of commands) {
          await executeSingleCommand(cmd);
        }
      })
      .catch(() => {
        // Keep the command queue alive even if an unexpected error occurs.
      });

    return commandChain;
  };

  const applySessions = (sessions: MediaSessionInfo[], nowMs: number): void => {
    if (shuttingDown) {
      return;
    }
    currentSessions = sessions;
    if (controller) {
      const commands = controller.updateSessions(sessions, nowMs);
      void enqueueCommands(commands);
    }
    broadcastIfChanged();
  };

  const refreshSessionsFromHelper = async (): Promise<void> => {
    if (!helperClient || !helperClient.isConnected() || sessionRefreshInFlight) {
      return;
    }
    sessionRefreshInFlight = true;
    try {
      const sessions = await helperClient.getSessions();
      lastError = null;
      applySessions(sessions, Date.now());
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      broadcastIfChanged();
    } finally {
      sessionRefreshInFlight = false;
    }
  };

  const scheduleBoundsSave = (): void => {
    if (shuttingDown || !mainWindow || !settingsStore) {
      return;
    }
    if (boundsSaveTimer !== null) {
      clearTimeout(boundsSaveTimer);
    }
    boundsSaveTimer = setTimeout(() => {
      boundsSaveTimer = null;
      if (!mainWindow || mainWindow.isDestroyed() || !settingsStore) {
        return;
      }
      if (mainWindow.isMinimized() || mainWindow.isMaximized()) {
        return;
      }
      const bounds = mainWindow.getBounds();
      if (isFiniteNumber(bounds.width) && isFiniteNumber(bounds.height)) {
        const nextBounds: WindowBounds = {
          width: Math.max(300, Math.round(bounds.width)),
          height: Math.max(400, Math.round(bounds.height)),
          ...(isFiniteNumber(bounds.x) ? { x: Math.round(bounds.x) } : {}),
          ...(isFiniteNumber(bounds.y) ? { y: Math.round(bounds.y) } : {}),
        };
        settingsStore.update({ windowBounds: nextBounds });
      }
    }, BOUNDS_SAVE_DEBOUNCE_MS);
  };

  const runPollTick = async (): Promise<void> => {
    if (shuttingDown || pollInFlight || !resolveAdapter || !playbackDetector || !controller) {
      return;
    }
    pollInFlight = true;
    try {
      const nowMs = Date.now();

      if (
        !resolveAdapter.isConnected() &&
        !resolveRetryInFlight &&
        nowMs - lastResolveRetryAtMs >= RESOLVE_RETRY_INTERVAL_MS
      ) {
        lastResolveRetryAtMs = nowMs;
        resolveRetryInFlight = true;
        void resolveAdapter
          .init()
          .catch(() => false)
          .finally(() => {
            resolveRetryInFlight = false;
          });
      }

      const [resolvePoll, probe] = await Promise.all([
        resolveAdapter.poll().catch(() => ({
          connected: false,
          currentTimecode: null,
          projectName: null,
          timelineName: null,
          isRendering: resolveAdapter?.isRendering() ?? false,
        })),
        helperClient && helperClient.isConnected()
          ? helperClient.getProbe().catch(() => EMPTY_PROBE)
          : Promise.resolve(EMPTY_PROBE),
      ]);

      const settings = controller.getSettings();
      const isPlaying = playbackDetector.update({
        timecode: resolvePoll.currentTimecode,
        isMouseDown: probe.isMouseDown,
        resolveAudioPeak: probe.resolveAudioPeak,
        isRendering: resolvePoll.isRendering,
        detectSourceViewerAudio: settings.detectSourceViewerAudio,
        nowMs,
      });

      resolveState = {
        connected: resolvePoll.connected,
        isPlaying,
        isRendering: resolvePoll.isRendering,
        currentTimecode: resolvePoll.currentTimecode,
        projectName: resolvePoll.projectName,
        timelineName: resolvePoll.timelineName,
      };

      const commands = [
        ...controller.updateResolveState(resolveState, nowMs),
        ...controller.tick(nowMs),
      ];
      if (commands.length > 0) {
        void enqueueCommands(commands);
      }

      if (
        helperClient &&
        helperClient.isConnected() &&
        nowMs - lastSessionRefreshAtMs >= SESSION_REFRESH_INTERVAL_MS
      ) {
        lastSessionRefreshAtMs = nowMs;
        void refreshSessionsFromHelper();
      }

      broadcastIfChanged();
    } finally {
      pollInFlight = false;
    }
  };

  const registerIpcHandlers = (): void => {
    ipcMain.handle('canette:get-state', () => {
      return buildSnapshot();
    });

    ipcMain.handle('canette:set-mode', (_event, rawMode: unknown) => {
      if (typeof rawMode !== 'string' || !VALID_MODES.has(rawMode as DuckMode)) {
        return buildSnapshot();
      }
      const mode = rawMode as DuckMode;
      const saved = settingsStore!.update({ mode });
      const commands = controller!.updateSettings({ mode: saved.mode }, Date.now());
      void enqueueCommands(commands);
      return broadcastIfChanged();
    });

    ipcMain.handle('canette:set-duck-level', (_event, rawPercent: unknown) => {
      if (!isFiniteNumber(rawPercent)) {
        return buildSnapshot();
      }
      const saved = settingsStore!.update({ duckLevelPercent: rawPercent });
      const commands = controller!.updateSettings(
        { duckLevelPercent: saved.duckLevelPercent },
        Date.now(),
      );
      void enqueueCommands(commands);
      return broadcastIfChanged();
    });

    ipcMain.handle('canette:set-target', (_event, rawTarget: unknown) => {
      if (typeof rawTarget !== 'string' || rawTarget.length === 0) {
        return buildSnapshot();
      }
      const saved = settingsStore!.update({ targetMode: rawTarget });
      const commands = controller!.updateSettings({ targetMode: saved.targetMode }, Date.now());
      void enqueueCommands(commands);
      return broadcastIfChanged();
    });

    ipcMain.handle('canette:set-source-audio', (_event, rawEnabled: unknown) => {
      if (typeof rawEnabled !== 'boolean') {
        return buildSnapshot();
      }
      const saved = settingsStore!.update({ detectSourceViewerAudio: rawEnabled });
      controller!.updateSettings(
        { detectSourceViewerAudio: saved.detectSourceViewerAudio },
        Date.now(),
      );
      return broadcastIfChanged();
    });

    ipcMain.handle('canette:set-always-on-top', (_event, rawEnabled: unknown) => {
      if (typeof rawEnabled !== 'boolean') {
        return buildSnapshot();
      }
      const saved = settingsStore!.update({ alwaysOnTop: rawEnabled });
      controller!.updateSettings({ alwaysOnTop: saved.alwaysOnTop }, Date.now());
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(saved.alwaysOnTop);
      }
      return broadcastIfChanged();
    });

    ipcMain.handle(
      'canette:media-command',
      async (_event, rawAction: unknown, rawSessionId?: unknown) => {
        if (typeof rawAction !== 'string' || !VALID_MEDIA_ACTIONS.has(rawAction as MediaAction)) {
          return false;
        }
        if (!helperClient || !helperClient.isConnected()) {
          return false;
        }

        const action = rawAction as MediaAction;
        const explicitSessionId =
          typeof rawSessionId === 'string' && rawSessionId.length > 0 ? rawSessionId : undefined;
        const targetId = explicitSessionId ?? controller!.getState().activeTarget?.id;
        if (!targetId) {
          return false;
        }

        try {
          const applied = await helperClient.mediaControl(targetId, action);
          if (mediaRefreshTimer !== null) {
            clearTimeout(mediaRefreshTimer);
          }
          mediaRefreshTimer = setTimeout(() => {
            mediaRefreshTimer = null;
            void refreshSessionsFromHelper();
          }, POST_MEDIA_REFRESH_DELAY_MS);
          return applied;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          broadcastIfChanged();
          return false;
        }
      },
    );

    ipcMain.handle('canette:refresh-sessions', async () => {
      if (helperClient && helperClient.isConnected()) {
        await refreshSessionsFromHelper();
      }
      return broadcastIfChanged();
    });
  };

  const performCleanup = (): Promise<void> => {
    if (cleanupPromise) {
      return cleanupPromise;
    }

    shuttingDown = true;
    cleanupPromise = (async () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (boundsSaveTimer !== null) {
        clearTimeout(boundsSaveTimer);
        boundsSaveTimer = null;
      }
      if (mediaRefreshTimer !== null) {
        clearTimeout(mediaRefreshTimer);
        mediaRefreshTimer = null;
      }

      if (controller) {
        const shutdownCommands = controller.shutdown();
        await enqueueCommands(shutdownCommands);
      }

      if (helperClient) {
        if (helperClient.isConnected()) {
          try {
            await helperClient.restoreAll(0);
          } catch {
            // Best-effort restore before helper shutdown.
          }
        }
        try {
          await helperClient.shutdown();
        } catch {
          // Best-effort helper shutdown.
        }
      }

      if (resolveAdapter) {
        try {
          await resolveAdapter.cleanup();
        } catch {
          // Best-effort Resolve bridge cleanup.
        }
      }

      cleanupFinished = true;
    })();

    return cleanupPromise;
  };

  const createWindow = (): void => {
    const settings = settingsStore!.load();
    const bounds = settings.windowBounds;
    const windowOptions: ElectronBrowserWindowOptions = {
      width: bounds?.width ?? 330,
      height: bounds?.height ?? 460,
      minWidth: 300,
      minHeight: 400,
      ...(bounds && isFiniteNumber(bounds.x) ? { x: bounds.x } : {}),
      ...(bounds && isFiniteNumber(bounds.y) ? { y: bounds.y } : {}),
      backgroundColor: '#18181c',
      autoHideMenuBar: true,
      title: 'Canette',
      alwaysOnTop: settings.alwaysOnTop,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    };

    mainWindow = new BrowserWindow(windowOptions);
    mainWindow.on('resize', scheduleBoundsSave);
    mainWindow.on('move', scheduleBoundsSave);
    mainWindow.on('close', () => {
      void performCleanup();
    });
    mainWindow.on('closed', () => {
      mainWindow = null;
    });

    void mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  };

  const startApp = async (): Promise<void> => {
    settingsStore = new SettingsStore(path.join(app.getPath('userData'), 'canette-settings.json'));
    const initialSettings = settingsStore.load();

    playbackDetector = new PlaybackDetector();
    controller = new DuckingController(initialSettings);
    resolveAdapter = new ResolveAdapter({
      pluginId: PLUGIN_ID,
      modulePath: path.join(__dirname, 'WorkflowIntegration.node'),
    });
    helperClient = new HelperClient({
      executablePath: path.join(__dirname, 'bin', 'canette-helper.exe'),
    });

    helperClient.onSessionsUpdated((sessions) => {
      applySessions(sessions, Date.now());
    });

    resolveAdapter.onRenderStateChange((rendering) => {
      if (shuttingDown || !controller || !playbackDetector) {
        return;
      }
      const nowMs = Date.now();
      const isPlaying = playbackDetector.update({
        timecode: resolveState.currentTimecode,
        isMouseDown: false,
        resolveAudioPeak: 0,
        isRendering: rendering,
        detectSourceViewerAudio: controller.getSettings().detectSourceViewerAudio,
        nowMs,
      });
      resolveState = {
        ...resolveState,
        isRendering: rendering,
        isPlaying,
      };
      const commands = controller.updateResolveState(resolveState, nowMs);
      void enqueueCommands(commands);
      broadcastIfChanged();
    });

    registerIpcHandlers();
    createWindow();

    lastResolveRetryAtMs = Date.now();
    const [resolveOk, helperOk] = await Promise.all([
      resolveAdapter.init().catch(() => false),
      helperClient.start().catch(() => false),
    ]);

    resolveState = {
      ...resolveState,
      connected: resolveOk,
      isRendering: resolveAdapter.isRendering(),
    };

    if (helperOk) {
      lastSessionRefreshAtMs = Date.now();
      void refreshSessionsFromHelper();
    }

    broadcastIfChanged(true);

    pollTimer = setInterval(() => {
      void runPollTick();
    }, POLL_INTERVAL_MS);
  };

  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
  });

  app.on('before-quit', (event) => {
    if (quitAllowedAfterCleanup || cleanupFinished) {
      return;
    }
    event.preventDefault();
    void performCleanup().finally(() => {
      quitAllowedAfterCleanup = true;
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  const handleSignal = (): void => {
    void performCleanup().finally(() => {
      quitAllowedAfterCleanup = true;
      app.quit();
    });
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  void app.whenReady().then(() => startApp());
}
