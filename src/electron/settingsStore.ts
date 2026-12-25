import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CanetteSettings, DEFAULT_SETTINGS, DuckMode } from '../core/types';

const VALID_MODES = new Set<DuckMode>(['duck', 'pause', 'bypass']);
const MIN_DUCK_LEVEL = 0;
const MAX_DUCK_LEVEL = 80;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeDurationMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return fallback;
}

function sanitizeWindowBounds(value: unknown): CanetteSettings['windowBounds'] | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const { x, y, width, height } = value;
  if (
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    return undefined;
  }

  const bounds: NonNullable<CanetteSettings['windowBounds']> = {
    width,
    height,
  };
  if (typeof x === 'number' && Number.isFinite(x)) {
    bounds.x = x;
  }
  if (typeof y === 'number' && Number.isFinite(y)) {
    bounds.y = y;
  }
  return bounds;
}

function sanitizeSettings(raw: unknown): CanetteSettings {
  const input = isPlainObject(raw) ? raw : {};

  const mode: DuckMode =
    typeof input.mode === 'string' && VALID_MODES.has(input.mode as DuckMode)
      ? (input.mode as DuckMode)
      : DEFAULT_SETTINGS.mode;

  const duckLevelPercent =
    typeof input.duckLevelPercent === 'number' && Number.isFinite(input.duckLevelPercent)
      ? Math.min(MAX_DUCK_LEVEL, Math.max(MIN_DUCK_LEVEL, input.duckLevelPercent))
      : DEFAULT_SETTINGS.duckLevelPercent;

  const targetMode =
    typeof input.targetMode === 'string' && input.targetMode.trim().length > 0
      ? input.targetMode
      : DEFAULT_SETTINGS.targetMode;

  const detectSourceViewerAudio =
    typeof input.detectSourceViewerAudio === 'boolean'
      ? input.detectSourceViewerAudio
      : DEFAULT_SETTINGS.detectSourceViewerAudio;

  const alwaysOnTop =
    typeof input.alwaysOnTop === 'boolean' ? input.alwaysOnTop : DEFAULT_SETTINGS.alwaysOnTop;

  const fadeDownMs = sanitizeDurationMs(input.fadeDownMs, DEFAULT_SETTINGS.fadeDownMs);
  const releaseHoldMs = sanitizeDurationMs(input.releaseHoldMs, DEFAULT_SETTINGS.releaseHoldMs);
  const fadeUpMs = sanitizeDurationMs(input.fadeUpMs, DEFAULT_SETTINGS.fadeUpMs);

  const settings: CanetteSettings = {
    mode,
    duckLevelPercent,
    targetMode,
    detectSourceViewerAudio,
    alwaysOnTop,
    fadeDownMs,
    releaseHoldMs,
    fadeUpMs,
  };

  const windowBounds = sanitizeWindowBounds(input.windowBounds);
  if (windowBounds) {
    settings.windowBounds = windowBounds;
  }

  return settings;
}

function cloneSettings(settings: CanetteSettings): CanetteSettings {
  return settings.windowBounds
    ? { ...settings, windowBounds: { ...settings.windowBounds } }
    : { ...settings };
}

export class SettingsStore {
  private readonly filePath: string;
  private cached: CanetteSettings | null = null;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  load(): CanetteSettings {
    if (!existsSync(this.filePath)) {
      const defaults = sanitizeSettings(DEFAULT_SETTINGS);
      this.cached = cloneSettings(defaults);
      return cloneSettings(defaults);
    }

    try {
      const rawText = readFileSync(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      const merged = isPlainObject(parsed) ? { ...DEFAULT_SETTINGS, ...parsed } : DEFAULT_SETTINGS;
      const sanitized = sanitizeSettings(merged);
      this.cached = cloneSettings(sanitized);
      return cloneSettings(sanitized);
    } catch {
      const defaults = sanitizeSettings(DEFAULT_SETTINGS);
      this.cached = cloneSettings(defaults);
      return cloneSettings(defaults);
    }
  }

  save(settings: CanetteSettings): void {
    const sanitized = sanitizeSettings(settings);
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });

    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, this.filePath);

    this.cached = cloneSettings(sanitized);
  }

  update(patch: Partial<CanetteSettings>): CanetteSettings {
    const current = this.cached ? cloneSettings(this.cached) : this.load();
    const next = sanitizeSettings({ ...current, ...patch });
    this.save(next);
    return cloneSettings(next);
  }
}
