import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID } from '../core/types';

export interface ResolveRawBridge {
  Initialize(pluginId: string): boolean | Promise<boolean>;
  GetResolve(): any;
  RegisterCallback?(name: string, cb: () => void): boolean | Promise<boolean>;
  DeregisterCallback?(name: string): boolean | Promise<boolean>;
  CleanUp(): boolean | Promise<boolean>;
  SetAPITimeout?(secs: number): boolean | Promise<boolean>;
}

export async function awaitResolve<T>(value: T | Promise<T>): Promise<T> {
  if (value != null && typeof (value as { then?: unknown }).then === 'function') {
    return await value;
  }
  return value;
}

export interface ResolvePollResult {
  connected: boolean;
  currentTimecode: string | null;
  projectName: string | null;
  timelineName: string | null;
  isRendering: boolean;
}

export interface ResolveAdapterOptions {
  pluginId?: string;
  modulePath?: string;
  rawBridge?: ResolveRawBridge;
}

const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const API_TIMEOUT_SECONDS = 2;
const RENDER_START_EVENT = 'RenderStart';
const RENDER_STOP_EVENT = 'RenderStop';

function isBridgeLike(value: unknown): value is ResolveRawBridge {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.Initialize === 'function' &&
    typeof candidate.GetResolve === 'function' &&
    typeof candidate.CleanUp === 'function'
  );
}

function getDefaultModuleDir(): string {
  if (typeof __dirname === 'string') {
    return __dirname;
  }
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url.length > 0) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // Ignore when import.meta.url is unavailable in bundled CJS.
  }
  return process.cwd();
}

function loadWorkflowIntegration(modulePath: string): ResolveRawBridge | null {
  try {
    let req: NodeRequire | null = null;
    if (typeof import.meta?.url === 'string' && import.meta.url.length > 0) {
      req = createRequire(import.meta.url);
    } else if (typeof require === 'function') {
      req = require;
    }
    if (!req) {
      return null;
    }
    const loaded: unknown = req(modulePath);
    return isBridgeLike(loaded) ? loaded : null;
  } catch {
    return null;
  }
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isFatalBridgeError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (/timeout/i.test(message)) {
    return false;
  }
  return /disconnect|not initialized|pipe closed|channel closed|terminated|destroyed|unavailable|dead/i.test(
    message,
  );
}

function makeDisconnectedResult(isRendering: boolean): ResolvePollResult {
  return {
    connected: false,
    currentTimecode: null,
    projectName: null,
    timelineName: null,
    isRendering,
  };
}

export class ResolveAdapter {
  private readonly pluginId: string;
  private readonly modulePath: string;
  private readonly rawBridge?: ResolveRawBridge;

  private bridge: ResolveRawBridge | null = null;
  private resolveObj: any = null;
  private initialized = false;
  private connected = false;
  private rendering = false;
  private pollInFlight = false;
  private consecutiveErrors = 0;
  private lifecycleEpoch = 0;
  private registeredCallbacks: string[] = [];
  private renderListeners = new Set<(rendering: boolean) => void>();
  private cleanupPromise: Promise<void> | null = null;
  private lastResult: ResolvePollResult = makeDisconnectedResult(false);

  constructor(options?: ResolveAdapterOptions) {
    this.pluginId = options?.pluginId ?? PLUGIN_ID;
    this.modulePath =
      options?.modulePath ?? path.join(getDefaultModuleDir(), 'WorkflowIntegration.node');
    this.rawBridge = options?.rawBridge;
  }

  async init(): Promise<boolean> {
    if (this.cleanupPromise) {
      await this.cleanupPromise;
    }
    if (this.connected && this.resolveObj) {
      return true;
    }

    const epoch = ++this.lifecycleEpoch;
    const bridge = this.rawBridge ?? loadWorkflowIntegration(this.modulePath);
    if (!bridge) {
      this.connected = false;
      this.lastResult = makeDisconnectedResult(this.rendering);
      return false;
    }

    let initialized = false;
    try {
      initialized = Boolean(await awaitResolve(bridge.Initialize(this.pluginId)));
    } catch {
      this.connected = false;
      this.lastResult = makeDisconnectedResult(this.rendering);
      return false;
    }

    if (!initialized) {
      this.connected = false;
      this.lastResult = makeDisconnectedResult(this.rendering);
      return false;
    }

    if (epoch !== this.lifecycleEpoch) {
      try {
        await awaitResolve(bridge.CleanUp());
      } catch {
        // Best-effort cleanup after concurrent teardown.
      }
      return false;
    }

    if (typeof bridge.SetAPITimeout === 'function') {
      try {
        await awaitResolve(bridge.SetAPITimeout(API_TIMEOUT_SECONDS));
      } catch {
        // Non-fatal: older Resolve builds or mocks may reject or ignore timeout configuration.
      }
    }

    let resolveObj: any = null;
    try {
      resolveObj = await awaitResolve(bridge.GetResolve());
    } catch {
      resolveObj = null;
    }

    if (!resolveObj || epoch !== this.lifecycleEpoch) {
      try {
        await awaitResolve(bridge.CleanUp());
      } catch {
        // Best-effort cleanup when GetResolve fails or teardown raced.
      }
      this.bridge = null;
      this.resolveObj = null;
      this.initialized = false;
      this.connected = false;
      this.lastResult = makeDisconnectedResult(this.rendering);
      return false;
    }

    this.bridge = bridge;
    this.resolveObj = resolveObj;
    this.initialized = true;
    this.registeredCallbacks = [];

    if (typeof bridge.RegisterCallback === 'function') {
      await this.tryRegisterCallback(bridge, RENDER_START_EVENT, () => {
        if (this.initialized && this.lifecycleEpoch === epoch) {
          this.setRendering(true);
        }
      });
      await this.tryRegisterCallback(bridge, RENDER_STOP_EVENT, () => {
        if (this.initialized && this.lifecycleEpoch === epoch) {
          this.setRendering(false);
        }
      });
    }

    if (epoch !== this.lifecycleEpoch) {
      return false;
    }

    this.connected = true;
    this.consecutiveErrors = 0;
    this.lastResult = {
      connected: true,
      currentTimecode: null,
      projectName: null,
      timelineName: null,
      isRendering: this.rendering,
    };
    return true;
  }

  async poll(): Promise<ResolvePollResult> {
    if (!this.connected || !this.resolveObj) {
      return makeDisconnectedResult(this.rendering);
    }

    if (this.pollInFlight) {
      return {
        ...this.lastResult,
        connected: this.connected,
        isRendering: this.rendering,
      };
    }

    this.pollInFlight = true;
    const resolveObj = this.resolveObj;
    const epoch = this.lifecycleEpoch;

    try {
      const projectManager = await awaitResolve(resolveObj.GetProjectManager?.());
      const project = projectManager
        ? await awaitResolve(projectManager.GetCurrentProject?.())
        : null;
      const projectName = project ? asNonEmptyString(await awaitResolve(project.GetName?.())) : null;
      const timeline = project ? await awaitResolve(project.GetCurrentTimeline?.()) : null;
      const timelineName = timeline
        ? asNonEmptyString(await awaitResolve(timeline.GetName?.()))
        : null;
      const currentTimecode = timeline
        ? asNonEmptyString(await awaitResolve(timeline.GetCurrentTimecode?.()))
        : null;

      if (epoch !== this.lifecycleEpoch || !this.connected) {
        return makeDisconnectedResult(this.rendering);
      }

      this.consecutiveErrors = 0;
      this.lastResult = {
        connected: true,
        currentTimecode,
        projectName,
        timelineName,
        isRendering: this.rendering,
      };
      return { ...this.lastResult };
    } catch (err) {
      if (epoch !== this.lifecycleEpoch || !this.connected) {
        return makeDisconnectedResult(this.rendering);
      }

      this.consecutiveErrors += 1;
      if (isFatalBridgeError(err) || this.consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        this.connected = false;
        this.resolveObj = null;
        this.lastResult = makeDisconnectedResult(this.rendering);
        return { ...this.lastResult };
      }

      return {
        ...this.lastResult,
        connected: this.connected,
        isRendering: this.rendering,
      };
    } finally {
      this.pollInFlight = false;
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  isRendering(): boolean {
    return this.rendering;
  }

  onRenderStateChange(cb: (rendering: boolean) => void): () => void {
    this.renderListeners.add(cb);
    return () => {
      this.renderListeners.delete(cb);
    };
  }

  async cleanup(): Promise<void> {
    if (this.cleanupPromise) {
      await this.cleanupPromise;
      return;
    }

    const promise = this.performCleanup();
    this.cleanupPromise = promise;
    try {
      await promise;
    } finally {
      if (this.cleanupPromise === promise) {
        this.cleanupPromise = null;
      }
    }
  }

  private async tryRegisterCallback(
    bridge: ResolveRawBridge,
    name: string,
    cb: () => void,
  ): Promise<void> {
    if (typeof bridge.RegisterCallback !== 'function') {
      return;
    }
    try {
      const ok = await awaitResolve(bridge.RegisterCallback(name, cb));
      if (ok !== false) {
        this.registeredCallbacks.push(name);
      }
    } catch {
      // Non-fatal: continue without render callback.
    }
  }

  private setRendering(rendering: boolean): void {
    if (this.rendering === rendering) {
      return;
    }
    this.rendering = rendering;
    this.lastResult = {
      ...this.lastResult,
      isRendering: rendering,
    };
    for (const listener of [...this.renderListeners]) {
      try {
        listener(rendering);
      } catch {
        // Keep other listeners running if one throws.
      }
    }
  }

  private async performCleanup(): Promise<void> {
    this.lifecycleEpoch += 1;

    const bridge = this.bridge;
    const callbacks = [...this.registeredCallbacks];
    const wasInitialized = this.initialized;

    this.bridge = null;
    this.resolveObj = null;
    this.registeredCallbacks = [];
    this.initialized = false;
    this.connected = false;
    this.rendering = false;
    this.consecutiveErrors = 0;
    this.lastResult = makeDisconnectedResult(false);

    if (!bridge) {
      return;
    }

    if (typeof bridge.DeregisterCallback === 'function') {
      for (const name of callbacks) {
        try {
          await awaitResolve(bridge.DeregisterCallback(name));
        } catch {
          // Best-effort deregistration during shutdown.
        }
      }
    }

    if (wasInitialized && typeof bridge.CleanUp === 'function') {
      try {
        await awaitResolve(bridge.CleanUp());
      } catch {
        // Best-effort cleanup during shutdown.
      }
    }
  }
}
