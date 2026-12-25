import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { MediaAction, MediaSessionInfo, ProbeResult } from '../core/types';

export interface HelperClientOptions {
  executablePath: string;
  requestTimeoutMs?: number;
  spawnFn?: typeof spawn;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface HelperResponseMessage {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface HelperEventMessage {
  event: string;
  data?: {
    sessions?: unknown;
  };
}

const DEFAULT_REQUEST_TIMEOUT_MS = 2000;
const SHUTDOWN_RPC_TIMEOUT_MS = 300;
const RESTART_BACKOFF_MS = [250, 500, 1000, 2000, 4000] as const;

export class HelperClient {
  private readonly executablePath: string;
  private readonly requestTimeoutMs: number;
  private readonly spawnFn: typeof spawn;
  private readonly usesCustomSpawn: boolean;

  private child: ChildProcess | null = null;
  private connected = false;
  private hasEverConnected = false;
  private shuttingDown = false;
  private nextRequestId = 1;
  private stdoutBuffer = '';
  private stdoutDecoder = new StringDecoder('utf8');
  private pending = new Map<number, PendingRequest>();
  private sessionListeners = new Set<(sessions: MediaSessionInfo[]) => void>();
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private startPromise: Promise<boolean> | null = null;
  private restartInFlight = false;

  constructor(options: HelperClientOptions) {
    this.executablePath = options.executablePath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.usesCustomSpawn = options.spawnFn !== undefined;
    this.spawnFn = options.spawnFn ?? spawn;
  }

  async start(): Promise<boolean> {
    if (this.connected && this.child !== null) {
      return true;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.shuttingDown = false;
    this.clearRestartTimer();

    this.startPromise = this.spawnAndVerify(false).finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  isConnected(): boolean {
    return this.connected && this.child !== null;
  }

  async ping(): Promise<boolean> {
    if (!this.child) {
      return false;
    }
    try {
      const result = await this.sendRequest<{ pong?: boolean }>('ping', {});
      const ok = Boolean(result && result.pong === true);
      if (ok) {
        this.retryAttempt = 0;
      }
      return ok;
    } catch {
      return false;
    }
  }

  async getSessions(): Promise<MediaSessionInfo[]> {
    const result = await this.sendRequest<{ sessions?: MediaSessionInfo[] }>('get_sessions', {});
    return Array.isArray(result?.sessions) ? result.sessions : [];
  }

  async getProbe(): Promise<ProbeResult> {
    const result = await this.sendRequest<{ isMouseDown?: boolean; resolveAudioPeak?: number }>(
      'get_probe',
      {},
    );
    const peak =
      typeof result?.resolveAudioPeak === 'number' && Number.isFinite(result.resolveAudioPeak)
        ? result.resolveAudioPeak
        : 0;
    return {
      isMouseDown: Boolean(result?.isMouseDown),
      resolveAudioPeak: peak,
    };
  }

  async duckApp(processName: string, factor: number, fadeMs: number): Promise<boolean> {
    const result = await this.sendRequest<{ applied?: boolean }>('duck_app', {
      processName,
      factor,
      fadeMs,
    });
    return Boolean(result?.applied);
  }

  async restoreApp(processName: string, fadeMs: number): Promise<boolean> {
    const result = await this.sendRequest<{ applied?: boolean }>('restore_app', {
      processName,
      fadeMs,
    });
    return Boolean(result?.applied);
  }

  async restoreAll(fadeMs: number): Promise<boolean> {
    const result = await this.sendRequest<{ applied?: boolean }>('restore_all', { fadeMs });
    return Boolean(result?.applied);
  }

  async mediaControl(sessionId: string, action: MediaAction): Promise<boolean> {
    const result = await this.sendRequest<{ applied?: boolean }>('media_control', {
      sessionId,
      action,
    });
    return Boolean(result?.applied);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearRestartTimer();

    const proc = this.child;
    if (proc && this.canWriteTo(proc)) {
      try {
        await this.sendRequest('restore_all', { fadeMs: 0 }, SHUTDOWN_RPC_TIMEOUT_MS);
      } catch {
        // Best-effort restore during shutdown.
      }
      if (this.child === proc && this.canWriteTo(proc)) {
        try {
          await this.sendRequest('shutdown', {}, SHUTDOWN_RPC_TIMEOUT_MS);
        } catch {
          // Best-effort graceful exit RPC.
        }
      }
    }

    this.connected = false;
    this.rejectAllPending(new Error('Helper client shut down'));

    if (proc) {
      if (this.child === proc) {
        this.child = null;
      }
      this.terminateProcess(proc);
    }
    this.stdoutBuffer = '';
    this.stdoutDecoder = new StringDecoder('utf8');
  }

  onSessionsUpdated(cb: (sessions: MediaSessionInfo[]) => void): () => void {
    this.sessionListeners.add(cb);
    return () => {
      this.sessionListeners.delete(cb);
    };
  }

  private async spawnAndVerify(isRestart: boolean): Promise<boolean> {
    if (this.shuttingDown) {
      return false;
    }

    if (!this.usesCustomSpawn && !existsSync(this.executablePath)) {
      this.connected = false;
      return false;
    }

    const spawnOptions: SpawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    };

    let proc: ChildProcess;
    try {
      proc = this.spawnFn(this.executablePath, [], spawnOptions);
    } catch {
      this.connected = false;
      if (isRestart && !this.shuttingDown) {
        this.scheduleRestart();
      }
      return false;
    }

    this.child = proc;
    this.connected = false;
    this.stdoutBuffer = '';
    this.stdoutDecoder = new StringDecoder('utf8');

    let ended = false;
    let verifying = true;
    const handleProcessEnd = (reason: Error) => {
      if (ended) {
        return;
      }
      ended = true;

      if (this.child !== proc) {
        return;
      }

      this.child = null;
      this.connected = false;
      this.stdoutBuffer = '';
      this.stdoutDecoder = new StringDecoder('utf8');
      this.rejectAllPending(reason);

      if (!verifying && !this.shuttingDown && this.hasEverConnected) {
        this.scheduleRestart();
      }
    };

    proc.stdin?.on('error', () => {
      // Ignore EPIPE / closed-pipe errors when the helper terminates concurrently.
    });

    proc.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.child !== proc) {
        return;
      }
      this.handleStdoutChunk(chunk);
    });

    proc.stderr?.on('data', () => {
      // Drain stderr so the pipe buffer never blocks the native helper.
    });

    proc.on('error', (err: Error) => {
      handleProcessEnd(new Error(`Helper process error: ${err.message}`));
    });

    proc.on('exit', (code, signal) => {
      handleProcessEnd(
        new Error(
          `Helper process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        ),
      );
    });

    proc.on('close', (code, signal) => {
      handleProcessEnd(
        new Error(
          `Helper process closed (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        ),
      );
    });

    const ok = await this.ping();
    verifying = false;

    if (this.shuttingDown || this.child !== proc || !ok) {
      if (this.child === proc) {
        this.child = null;
        this.connected = false;
        this.rejectAllPending(new Error('Helper failed initial ping'));
        this.terminateProcess(proc);
      } else if (this.shuttingDown) {
        this.terminateProcess(proc);
      }
      if (isRestart && !this.shuttingDown) {
        this.scheduleRestart();
      }
      return false;
    }

    this.connected = true;
    this.hasEverConnected = true;
    this.retryAttempt = 0;
    return true;
  }

  private scheduleRestart(): void {
    if (this.shuttingDown || this.restartTimer !== null || this.restartInFlight) {
      return;
    }
    if (this.retryAttempt >= RESTART_BACKOFF_MS.length) {
      return;
    }

    const delayMs = RESTART_BACKOFF_MS[this.retryAttempt];
    this.retryAttempt += 1;

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.shuttingDown || this.connected) {
        return;
      }
      this.restartInFlight = true;
      void this.spawnAndVerify(true).finally(() => {
        this.restartInFlight = false;
      });
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private handleStdoutChunk(chunk: Buffer | string): void {
    const text = Buffer.isBuffer(chunk) ? this.stdoutDecoder.write(chunk) : String(chunk);
    this.stdoutBuffer += text;

    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      this.handleLine(line);
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return;
    }

    const eventMsg = parsed as Partial<HelperEventMessage>;
    if (typeof eventMsg.event === 'string') {
      if (
        eventMsg.event === 'sessions_updated' &&
        eventMsg.data &&
        Array.isArray(eventMsg.data.sessions)
      ) {
        const sessions = eventMsg.data.sessions as MediaSessionInfo[];
        for (const listener of Array.from(this.sessionListeners)) {
          try {
            listener(sessions);
          } catch {
            // Isolate listener failures from RPC dispatch.
          }
        }
      }
      return;
    }

    const responseMsg = parsed as Partial<HelperResponseMessage>;
    if (typeof responseMsg.id !== 'number' || !Number.isFinite(responseMsg.id)) {
      return;
    }

    const entry = this.pending.get(responseMsg.id);
    if (!entry) {
      return;
    }

    this.pending.delete(responseMsg.id);
    clearTimeout(entry.timer);

    if (responseMsg.ok === true) {
      entry.resolve(responseMsg.result);
    } else {
      const errorMessage =
        typeof responseMsg.error === 'string' && responseMsg.error.length > 0
          ? responseMsg.error
          : 'Helper RPC request failed';
      entry.reject(new Error(errorMessage));
    }
  }

  private sendRequest<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    const proc = this.child;
    if (!proc || !this.canWriteTo(proc)) {
      return Promise.reject(new Error('Helper process is not connected'));
    }

    const id = this.nextRequestId++;
    const payload = `${JSON.stringify({ id, method, params })}\n`;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`Helper RPC '${method}' timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      try {
        proc.stdin!.write(payload, 'utf8', (err) => {
          if (err && this.pending.delete(id)) {
            clearTimeout(timer);
            reject(new Error(`Failed to write helper RPC '${method}': ${err.message}`));
          }
        });
      } catch (err) {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          const message = err instanceof Error ? err.message : String(err);
          reject(new Error(`Failed to write helper RPC '${method}': ${message}`));
        }
      }
    });
  }

  private rejectAllPending(reason: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
  }

  private canWriteTo(proc: ChildProcess): boolean {
    return Boolean(proc.stdin && !proc.stdin.destroyed && proc.stdin.writable);
  }

  private terminateProcess(proc: ChildProcess): void {
    try {
      proc.stdin?.destroy();
    } catch {
      // Ignore stream destroy errors.
    }
    try {
      if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
        proc.kill();
      }
    } catch {
      // Ignore kill errors if process already exited.
    }
  }
}
