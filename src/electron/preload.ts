import type { CanetteBridgeApi, CanetteStateSnapshot } from '../core/types';

interface ElectronPreloadModule {
  contextBridge: {
    exposeInMainWorld(apiKey: string, api: CanetteBridgeApi): void;
  };
  ipcRenderer: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    on(channel: string, listener: (_event: unknown, ...args: unknown[]) => void): void;
    removeListener(channel: string, listener: (_event: unknown, ...args: unknown[]) => void): void;
  };
}

const { contextBridge, ipcRenderer } = require('electron') as ElectronPreloadModule;

const STATE_CHANGED_CHANNEL = 'canette:state-changed';

const api: CanetteBridgeApi = {
  getState: () => ipcRenderer.invoke('canette:get-state') as Promise<CanetteStateSnapshot>,
  setMode: (mode) => ipcRenderer.invoke('canette:set-mode', mode) as Promise<CanetteStateSnapshot>,
  setDuckLevel: (percent) =>
    ipcRenderer.invoke('canette:set-duck-level', percent) as Promise<CanetteStateSnapshot>,
  setTarget: (targetMode) =>
    ipcRenderer.invoke('canette:set-target', targetMode) as Promise<CanetteStateSnapshot>,
  setSourceAudioDetection: (enabled) =>
    ipcRenderer.invoke('canette:set-source-audio', enabled) as Promise<CanetteStateSnapshot>,
  setAlwaysOnTop: (enabled) =>
    ipcRenderer.invoke('canette:set-always-on-top', enabled) as Promise<CanetteStateSnapshot>,
  mediaCommand: (action, sessionId) =>
    ipcRenderer.invoke('canette:media-command', action, sessionId) as Promise<boolean>,
  refreshSessions: () =>
    ipcRenderer.invoke('canette:refresh-sessions') as Promise<CanetteStateSnapshot>,
  onStateChange: (listener) => {
    const wrapped = (_event: unknown, snapshot: unknown) => {
      listener(snapshot as CanetteStateSnapshot);
    };
    ipcRenderer.on(STATE_CHANGED_CHANNEL, wrapped);
    return () => {
      ipcRenderer.removeListener(STATE_CHANGED_CHANNEL, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('canette', api);
