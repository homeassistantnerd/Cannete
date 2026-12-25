import { describe, expect, it, vi } from 'vitest';
import {
  ResolveAdapter,
  awaitResolve,
  type ResolveRawBridge,
} from '../src/electron/resolveAdapter';

function createSyncBridge(overrides?: {
  project?: { GetName(): string; GetCurrentTimeline(): any } | null;
  timeline?: { GetName(): string; GetCurrentTimecode(): string } | null;
  initResult?: boolean;
}) {
  const callbacks = new Map<string, () => void>();
  const timeline =
    overrides && 'timeline' in overrides
      ? overrides.timeline
      : {
          GetName: () => 'Edit 01',
          GetCurrentTimecode: () => '01:00:02:14',
        };
  const project =
    overrides && 'project' in overrides
      ? overrides.project
      : {
          GetName: () => 'Film Cut',
          GetCurrentTimeline: () => timeline,
        };
  const resolveObj = {
    GetProjectManager: () => ({
      GetCurrentProject: () => project,
    }),
  };

  const bridge: ResolveRawBridge = {
    Initialize: vi.fn(() => overrides?.initResult ?? true),
    SetAPITimeout: vi.fn(() => true),
    GetResolve: vi.fn(() => resolveObj),
    RegisterCallback: vi.fn((name: string, cb: () => void) => {
      callbacks.set(name, cb);
      return true;
    }),
    DeregisterCallback: vi.fn((name: string) => {
      callbacks.delete(name);
      return true;
    }),
    CleanUp: vi.fn(() => true),
  };

  return { bridge, callbacks };
}

function createAsyncBridge() {
  const callbacks = new Map<string, () => void>();
  const timeline = {
    GetName: async () => 'Async Timeline',
    GetCurrentTimecode: async () => '01:05:10:03',
  };
  const project = {
    GetName: async () => 'Async Project',
    GetCurrentTimeline: async () => timeline,
  };
  const resolveObj = {
    GetProjectManager: async () => ({
      GetCurrentProject: async () => project,
    }),
  };

  const bridge: ResolveRawBridge = {
    Initialize: vi.fn(async () => true),
    SetAPITimeout: vi.fn(async () => true),
    GetResolve: vi.fn(async () => resolveObj),
    RegisterCallback: vi.fn(async (name: string, cb: () => void) => {
      callbacks.set(name, cb);
      return true;
    }),
    DeregisterCallback: vi.fn(async (name: string) => {
      callbacks.delete(name);
      return true;
    }),
    CleanUp: vi.fn(async () => true),
  };

  return { bridge, callbacks };
}

describe('awaitResolve', () => {
  it('handles both raw synchronous values and Promises', async () => {
    expect(await awaitResolve('01:00:00:00')).toBe('01:00:00:00');
    expect(await awaitResolve(42)).toBe(42);
    expect(await awaitResolve(null)).toBeNull();
    expect(await awaitResolve(Promise.resolve('async-value'))).toBe('async-value');
    expect(await awaitResolve(Promise.resolve({ ok: true }))).toEqual({ ok: true });
  });
});

describe('ResolveAdapter', () => {
  it('works with synchronous mock ResolveRawBridge (Resolve 19–20.0 API)', async () => {
    const { bridge } = createSyncBridge();
    const adapter = new ResolveAdapter({ rawBridge: bridge });

    expect(await adapter.init()).toBe(true);
    expect(adapter.isConnected()).toBe(true);
    expect(bridge.Initialize).toHaveBeenCalledTimes(1);
    expect(bridge.SetAPITimeout).toHaveBeenCalledWith(2);

    const poll = await adapter.poll();
    expect(poll).toEqual({
      connected: true,
      currentTimecode: '01:00:02:14',
      projectName: 'Film Cut',
      timelineName: 'Edit 01',
      isRendering: false,
    });
  });

  it('works with Promise-returning mock ResolveRawBridge (Resolve 20.1+ async API)', async () => {
    const { bridge } = createAsyncBridge();
    const adapter = new ResolveAdapter({ rawBridge: bridge });

    expect(await adapter.init()).toBe(true);
    expect(adapter.isConnected()).toBe(true);

    const poll = await adapter.poll();
    expect(poll).toEqual({
      connected: true,
      currentTimecode: '01:05:10:03',
      projectName: 'Async Project',
      timelineName: 'Async Timeline',
      isRendering: false,
    });
  });

  it('toggles isRendering() and notifies listeners on RenderStart / RenderStop callbacks', async () => {
    const { bridge, callbacks } = createSyncBridge();
    const adapter = new ResolveAdapter({ rawBridge: bridge });
    await adapter.init();

    const events: boolean[] = [];
    const unsubscribe = adapter.onRenderStateChange((rendering) => events.push(rendering));

    expect(adapter.isRendering()).toBe(false);
    callbacks.get('RenderStart')?.();
    expect(adapter.isRendering()).toBe(true);
    expect((await adapter.poll()).isRendering).toBe(true);

    callbacks.get('RenderStop')?.();
    expect(adapter.isRendering()).toBe(false);
    expect((await adapter.poll()).isRendering).toBe(false);
    expect(events).toEqual([true, false]);

    unsubscribe();
    callbacks.get('RenderStart')?.();
    expect(events).toEqual([true, false]);
  });

  it('gracefully handles missing project (null) or missing timeline (null)', async () => {
    const { bridge: noProjectBridge } = createSyncBridge({ project: null });
    const noProjectAdapter = new ResolveAdapter({ rawBridge: noProjectBridge });
    await noProjectAdapter.init();
    expect(await noProjectAdapter.poll()).toEqual({
      connected: true,
      currentTimecode: null,
      projectName: null,
      timelineName: null,
      isRendering: false,
    });

    const { bridge: noTimelineBridge } = createSyncBridge({ timeline: null });
    const noTimelineAdapter = new ResolveAdapter({ rawBridge: noTimelineBridge });
    await noTimelineAdapter.init();
    expect(await noTimelineAdapter.poll()).toEqual({
      connected: true,
      currentTimecode: null,
      projectName: 'Film Cut',
      timelineName: null,
      isRendering: false,
    });
  });

  it('deregisters callbacks and calls CleanUp() on cleanup()', async () => {
    const { bridge } = createSyncBridge();
    const adapter = new ResolveAdapter({ rawBridge: bridge });
    await adapter.init();

    await adapter.cleanup();
    expect(bridge.DeregisterCallback).toHaveBeenCalledWith('RenderStart');
    expect(bridge.DeregisterCallback).toHaveBeenCalledWith('RenderStop');
    expect(bridge.CleanUp).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
    expect(adapter.isRendering()).toBe(false);

    // Second cleanup call is safe and idempotent.
    await adapter.cleanup();
    expect(bridge.CleanUp).toHaveBeenCalledTimes(1);
  });

  it('returns false cleanly without throwing when WorkflowIntegration.node is missing', async () => {
    const adapter = new ResolveAdapter({
      modulePath: '/nonexistent/path/to/WorkflowIntegration.node',
    });

    await expect(adapter.init()).resolves.toBe(false);
    expect(adapter.isConnected()).toBe(false);
    expect(await adapter.poll()).toEqual({
      connected: false,
      currentTimecode: null,
      projectName: null,
      timelineName: null,
      isRendering: false,
    });
  });
});
