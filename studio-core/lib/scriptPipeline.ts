import {
  PRODUCTION_RATIO_DIMS,
  validateProductionScript,
  type ProductionScript,
  type ProductionScene,
} from '../types/productionScript';
import { MAX_POLL_TIME, POLL_INTERVAL } from '../types';
import {
  PipelineError,
  deserializePipelineError,
  getPipelineErrorStatus,
  isRetryablePipelineCode,
  serializePipelineError,
  toPipelineError,
  type PipelineErrorCode,
  type PipelineErrorDiagnostics,
  type SerializedPipelineError,
} from './errors';
import {
  FAST_RETRY_DEFAULT_MINUTES,
  FAST_RETRY_DEFAULT_PER_MINUTE,
  fastRetryIntervalMs,
} from './fast-retry';
import { DEFAULT_STUDIO_VIDEO_MODEL, type StudioVideoModelId } from './video-models';
import { DEFAULT_AGNES_DOMAIN, getAgnesBase } from './api-domains';
import {
  checkVideoStatus,
  downloadVideoBlob,
  submitVideo,
  type VideoSubmissionOptions,
} from './video-api';
import { sleep } from './rate-limiter';
import {
  concatVideos,
  deleteFile,
  extractLastFrame,
  loadFFmpeg,
  readFileAsBytes,
  scaleVideo,
  writeBlobToFile,
} from './ffmpeg-service';

export type PipelineRunStatus = 'idle' | 'running' | 'paused' | 'completed';
export type PipelineSceneStatus =
  | 'pending'
  | 'submitting'
  | 'polling'
  | 'retry_wait'
  | 'downloading'
  | 'completed'
  | 'failed'
  | 'skipped';

export type PipelineQueuePhase = 'burst' | 'cooldown';

export interface PipelineRetryState {
  sceneNumber: number;
  attempt: number;
  maxAttempts: number;
  remainingSeconds: number;
  totalSeconds: number;
  code?: PipelineErrorCode;
  userMessage?: string;
  /** Persistent queue telemetry; absent for legacy/network retries. */
  phase?: PipelineQueuePhase;
  burstAttempt?: number;
  burstAttemptLimit?: number;
  elapsedWaitMs?: number;
  waitBudgetMs?: number;
  remainingWaitMs?: number;
  httpStatus?: number;
  endpoint?: string;
  model?: string;
}

export interface PipelineLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
  sceneNumber?: number;
  technicalDetail?: string;
}

export interface PipelineSceneCheckpoint {
  sceneNumber: number;
  status: PipelineSceneStatus;
  taskId?: string;
  remoteVideoUrl?: string;
  /** IndexedDB can structured-clone Blob; object URLs are runtime-only. */
  blob?: Blob;
  videoUrl?: string;
  startedAt?: number;
  updatedAt: number;
  attempts: number;
  /** Accumulated queue-submission wait, excluding rendering time. */
  queueWaitedMs?: number;
  progress?: number;
  error?: SerializedPipelineError;
}

export interface PipelineCheckpoint {
  version: 1;
  id: string;
  script: ProductionScript;
  status: PipelineRunStatus;
  currentScene: number;
  scenes: PipelineSceneCheckpoint[];
  createdAt: number;
  updatedAt: number;
  continuity: boolean;
  logs: PipelineLogEntry[];
  error?: SerializedPipelineError;
  retry?: PipelineRetryState;
  assemblyProgress?: number;
  finalVideoBlob?: Blob;
  finalVideoUrl?: string;
  subtitleText?: string;
}

export interface PipelineRunOptions {
  apiKey: string;
  baseUrl?: string;
  continuity?: boolean;
  model?: StudioVideoModelId;
  pollIntervalMs?: number;
  maxPollTimeMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  /** Persistent 429/503 submission queue. Defaults on; false restores bounded retries. */
  persistentQueue?: boolean;
  queueWaitBudgetMinutes?: number;
  /** Advanced timing overrides are useful for deterministic tests. */
  queueWaitBudgetMs?: number;
  queueBurstWindowMs?: number;
  queueCooldownMs?: number;
  queueBurstIntervalMs?: number;
}

export interface PipelineEngineCallbacks {
  onChange?: (checkpoint: PipelineCheckpoint) => void;
  onCompleted?: (checkpoint: PipelineCheckpoint) => void;
}

const DATABASE_NAME = 'bezz-production-script-pipeline';
const STORE_NAME = 'checkpoints';
const LOCAL_STORAGE_KEY = 'bezz_production_script_checkpoint';
const DEFAULT_RETRY_DELAY = 15_000;
const MAX_LOG_ENTRIES = 500;

export const PIPELINE_QUEUE_DEFAULT_WAIT_MINUTES = 45;
export const PIPELINE_QUEUE_MIN_WAIT_MINUTES = 10;
export const PIPELINE_QUEUE_MAX_WAIT_MINUTES = 90;
export const PIPELINE_QUEUE_BURST_WINDOW_MS = FAST_RETRY_DEFAULT_MINUTES * 60_000;
export const PIPELINE_QUEUE_COOLDOWN_MS = 2 * 60_000;
export const PIPELINE_QUEUE_BURST_INTERVAL_MS = fastRetryIntervalMs(FAST_RETRY_DEFAULT_PER_MINUTE);

interface PipelineQueueSession {
  sceneNumber: number;
  generation: number;
  signal?: AbortSignal;
  startedAt: number;
  phaseStartedAt: number;
  phase: PipelineQueuePhase;
  burstAttempt: number;
  accumulatedMs: number;
  lastError: PipelineError | null;
}

interface PipelineQueueConfig {
  budgetMs: number;
  burstWindowMs: number;
  cooldownMs: number;
  intervalMs: number;
}

function makeId(prefix: string): string {
  const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random}`;
}

function now(): number {
  return Date.now();
}

export function clampPipelineQueueWaitMinutes(value: unknown): number {
  const fallback = PIPELINE_QUEUE_DEFAULT_WAIT_MINUTES;
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  const minutes = Number.isFinite(parsed) ? Math.round(parsed) : fallback;
  return Math.min(
    PIPELINE_QUEUE_MAX_WAIT_MINUTES,
    Math.max(PIPELINE_QUEUE_MIN_WAIT_MINUTES, minutes),
  );
}

function positiveMs(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.max(1, parsed) : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function abortError(): Error {
  const error = new Error('Pipeline run cancelled');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'Cancelled'
    || error.message === 'Pipeline run cancelled');
}

function cloneCheckpoint(checkpoint: PipelineCheckpoint): PipelineCheckpoint {
  return {
    ...checkpoint,
    script: {
      ...checkpoint.script,
      characters: checkpoint.script.characters.map((character) => ({ ...character })),
      scenes: checkpoint.script.scenes.map((scene) => ({
        ...scene,
        character_names: [...scene.character_names],
      })),
    },
    scenes: checkpoint.scenes.map((scene) => ({ ...scene })),
    logs: checkpoint.logs.map((entry) => ({ ...entry })),
    retry: checkpoint.retry ? { ...checkpoint.retry } : undefined,
    error: checkpoint.error ? { ...checkpoint.error } : undefined,
  };
}

function persistentCheckpoint(checkpoint: PipelineCheckpoint): PipelineCheckpoint {
  const copy = cloneCheckpoint(checkpoint);
  copy.scenes = copy.scenes.map((scene) => {
    const next = { ...scene };
    delete next.videoUrl;
    return next;
  });
  delete copy.retry;
  delete copy.finalVideoUrl;
  return copy;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open checkpoint database'));
  });
}

async function idbPut(checkpoint: PipelineCheckpoint): Promise<void> {
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).put(checkpoint);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Checkpoint write failed'));
      transaction.onabort = () => reject(transaction.error || new Error('Checkpoint write aborted'));
    });
  } finally {
    database.close();
  }
}

async function idbGetAll(): Promise<PipelineCheckpoint[]> {
  const database = await openDatabase();
  try {
    return await new Promise<PipelineCheckpoint[]>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readonly');
      const request = transaction.objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve((request.result || []) as PipelineCheckpoint[]);
      request.onerror = () => reject(request.error || new Error('Checkpoint read failed'));
    });
  } finally {
    database.close();
  }
}

async function idbClear(): Promise<void> {
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Checkpoint clear failed'));
    });
  } finally {
    database.close();
  }
}

function localCheckpoint(checkpoint: PipelineCheckpoint): string {
  return JSON.stringify(persistentCheckpoint(checkpoint), (key, value: unknown) => {
    // Blobs are too large for localStorage. IndexedDB is the normal path; the
    // fallback retains task/remote URLs so a refresh can download them again.
    if (key === 'blob' || key === 'finalVideoBlob') return undefined;
    return value;
  });
}

/** Save immediately after every important queue transition. */
export async function savePipelineCheckpoint(checkpoint: PipelineCheckpoint): Promise<boolean> {
  const persistent = persistentCheckpoint(checkpoint);
  try {
    await idbPut(persistent);
    return true;
  } catch {
    // Fall through to localStorage for browsers with IndexedDB disabled.
  }
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, localCheckpoint(persistent));
    return true;
  } catch {
    return false;
  }
}

/** Load the newest checkpoint, preferring IndexedDB blobs over the fallback. */
function checkpointTimestamp(checkpoint: PipelineCheckpoint): number {
  return typeof checkpoint.updatedAt === 'number' && Number.isFinite(checkpoint.updatedAt)
    ? checkpoint.updatedAt
    : 0;
}

function parseLocalCheckpoint(raw: string | null): PipelineCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.scenes) || !isRecord(parsed.script)) {
      return null;
    }
    return parsed as unknown as PipelineCheckpoint;
  } catch {
    return null;
  }
}

export async function loadPipelineCheckpoint(): Promise<PipelineCheckpoint | null> {
  let storedInIdb: PipelineCheckpoint | null = null;
  try {
    const checkpoints = await idbGetAll();
    storedInIdb = [...checkpoints].sort((a, b) => checkpointTimestamp(b) - checkpointTimestamp(a))[0] || null;
  } catch {
    // Use the localStorage fallback below.
  }

  let storedLocally: PipelineCheckpoint | null = null;
  if (typeof window !== 'undefined') {
    try {
      storedLocally = parseLocalCheckpoint(window.localStorage.getItem(LOCAL_STORAGE_KEY));
    } catch {
      storedLocally = null;
    }
  }

  // IndexedDB can fail after an older record was written. In that case the
  // localStorage fallback is newer and must not be hidden by the stale IDB row.
  if (storedLocally && (!storedInIdb || checkpointTimestamp(storedLocally) > checkpointTimestamp(storedInIdb))) {
    return storedLocally;
  }
  return storedInIdb;
}

export async function clearPipelineCheckpoint(): Promise<void> {
  try {
    await idbClear();
  } catch {
    // The fallback is cleared below as well.
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(LOCAL_STORAGE_KEY);
    } catch {
      // Nothing else to clear in privacy mode.
    }
  }
}

/** Recreate object URLs after a reload; Blob data itself remains in IndexedDB. */
export function hydratePipelineCheckpoint(checkpoint: PipelineCheckpoint): PipelineCheckpoint {
  const copy = cloneCheckpoint(checkpoint);
  copy.scenes = copy.scenes.map((scene) => {
    const next = { ...scene };
    if (next.blob && !next.videoUrl && typeof URL.createObjectURL === 'function') {
      next.videoUrl = URL.createObjectURL(next.blob);
    }
    if (next.error) {
      const error = deserializePipelineError(next.error);
      if (error) next.error = serializePipelineError(error);
    }
    return next;
  });
  if (copy.finalVideoBlob && !copy.finalVideoUrl && typeof URL.createObjectURL === 'function') {
    copy.finalVideoUrl = URL.createObjectURL(copy.finalVideoBlob);
  }
  if (copy.error) {
    const error = deserializePipelineError(copy.error);
    if (error) copy.error = serializePipelineError(error);
  }
  return copy;
}

export function createPipelineCheckpoint(
  script: ProductionScript,
  continuity = false,
): PipelineCheckpoint {
  const timestamp = now();
  return {
    version: 1,
    id: makeId('production'),
    script,
    status: 'idle',
    currentScene: script.scenes[0]?.scene_number || 1,
    scenes: script.scenes.map((scene) => ({
      sceneNumber: scene.scene_number,
      status: 'pending',
      updatedAt: timestamp,
      attempts: 0,
    })),
    createdAt: timestamp,
    updatedAt: timestamp,
    continuity,
    logs: [],
  };
}

/** Build the rich Agnes prompt from the scene and its character bank. */
export function buildScenePrompt(script: ProductionScript, scene: ProductionScene): string {
  const characters = scene.character_names
    .map((name) => script.characters.find((character) => character.name === name))
    .filter((character): character is NonNullable<typeof character> => !!character);
  const descriptions = characters
    .filter((character) => !character.referenceImageDataUrl && character.visualDescription.trim())
    .map((character) => `${character.name}: ${character.visualDescription.trim()}`);
  const parts = [
    `[${scene.camera_angle}]`,
    scene.pacing,
    descriptions.length ? `Character consistency — ${descriptions.join('; ')}` : '',
    scene.visual_prompt,
    scene.ambient_sound.trim() ? `Ambient sound cue: ${scene.ambient_sound.trim()}` : '',
  ];
  return parts.filter(Boolean).join('. ').replace(/\.\s*\./g, '.');
}

export function formatSrtTimestamp(seconds: number): string {
  const totalMilliseconds = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(totalMilliseconds / 3_600_000);
  const minutes = Math.floor((totalMilliseconds % 3_600_000) / 60_000);
  const secs = Math.floor((totalMilliseconds % 60_000) / 1000);
  const milliseconds = totalMilliseconds % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(milliseconds).padStart(3, '0')}`;
}

/** Generate SRT only for rendered scenes; skipped scenes are omitted from the timeline. */
export function generateSrt(
  script: ProductionScript,
  renderedSceneNumbers?: readonly number[],
): string {
  const allowed = renderedSceneNumbers ? new Set(renderedSceneNumbers) : null;
  const cues: string[] = [];
  let cursor = 0;
  let cueNumber = 1;
  for (const scene of script.scenes) {
    if (allowed && !allowed.has(scene.scene_number)) continue;
    const start = cursor;
    cursor += scene.duration;
    if (!scene.dialogue.trim()) continue;
    cues.push([
      String(cueNumber++),
      `${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(cursor)}`,
      scene.dialogue.trim(),
      '',
    ].join('\n'));
  }
  return cues.join('\n');
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error('Could not read image blob'));
    reader.readAsDataURL(blob);
  });
}

async function referenceToDataUrl(value: string): Promise<string | null> {
  if (value.startsWith('data:image/')) return value;
  if (!value.startsWith('blob:')) return null;
  try {
    const response = await fetch(value);
    if (!response.ok) return null;
    return blobToDataUrl(await response.blob());
  } catch {
    return null;
  }
}

/**
 * Sequential autonomous queue. It intentionally does not use VideoOrchestrator:
 * that orchestrator parallelizes scenes, while this engine must checkpoint and
 * pause at one exact scene. It still reuses the same Agnes and FFmpeg services.
 */
export class ProductionScriptPipeline {
  private checkpoint: PipelineCheckpoint | null = null;
  private options: PipelineRunOptions | null = null;
  private callbacks: PipelineEngineCallbacks;
  private abortController: AbortController | null = null;
  private running = false;
  private manualPause = false;
  private generation = 0;
  private completedNotified = false;
  private storageWarningShown = false;
  private persistChain: Promise<void> = Promise.resolve();
  private queueSession: PipelineQueueSession | null = null;

  constructor(callbacks: PipelineEngineCallbacks = {}) {
    this.callbacks = callbacks;
  }

  getCheckpoint(): PipelineCheckpoint | null {
    return this.checkpoint ? cloneCheckpoint(this.checkpoint) : null;
  }

  private emit(): void {
    if (!this.checkpoint) return;
    const snapshot = cloneCheckpoint(this.checkpoint);
    this.callbacks.onChange?.(snapshot);
    if (snapshot.status === 'completed' && snapshot.finalVideoUrl && !this.completedNotified) {
      this.completedNotified = true;
      this.callbacks.onCompleted?.(snapshot);
    }
  }

  private log(
    message: string,
    level: PipelineLogEntry['level'] = 'info',
    sceneNumber?: number,
    technicalDetail?: string,
  ): void {
    if (!this.checkpoint) return;
    this.checkpoint.logs.push({
      id: makeId('log'),
      timestamp: new Date().toISOString(),
      level,
      message,
      ...(sceneNumber !== undefined ? { sceneNumber } : {}),
      ...(technicalDetail ? { technicalDetail } : {}),
    });
    if (this.checkpoint.logs.length > MAX_LOG_ENTRIES) {
      this.checkpoint.logs = this.checkpoint.logs.slice(-MAX_LOG_ENTRIES);
    }
    this.emit();
  }

  private persist(): Promise<void> {
    // Capture each transition now. IndexedDB writes are queued so an older
    // snapshot can never finish after a newer scene checkpoint and overwrite it.
    if (!this.checkpoint) return this.persistChain;
    this.checkpoint.updatedAt = now();
    const snapshot = cloneCheckpoint(this.checkpoint);
    const operation = this.persistChain.then(async () => {
      try {
        const saved = await savePipelineCheckpoint(snapshot);
        if (!saved && !this.storageWarningShown) {
          this.storageWarningShown = true;
          this.log('Checkpoint storage is unavailable; keep this tab open or enable IndexedDB/localStorage.', 'warn');
        }
      } catch {
        if (!this.storageWarningShown) {
          this.storageWarningShown = true;
          this.log('Checkpoint storage failed; keep this tab open and retry the step.', 'warn');
        }
      }
    });
    this.persistChain = operation;
    return operation;
  }

  private sceneState(sceneNumber: number) {
    if (!this.checkpoint) throw new Error('No active production checkpoint');
    const state = this.checkpoint.scenes.find((item) => item.sceneNumber === sceneNumber);
    if (!state) throw new Error(`Unknown scene ${sceneNumber}`);
    return state;
  }

  private currentSceneNumber(): number | undefined {
    return this.checkpoint?.currentScene;
  }

  private abortCurrent(): void {
    this.manualPause = true;
    if (this.queueSession) this.finalizeQueueSession();
    this.abortController?.abort();
    this.abortController = null;
    this.generation += 1;
    this.running = false;
  }

  private beginRun(): AbortController {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    this.manualPause = false;
    this.running = true;
    return controller;
  }

  async start(script: ProductionScript, options: PipelineRunOptions): Promise<void> {
    const validation = validateProductionScript(script);
    if (!validation.valid) {
      throw new PipelineError(
        'SCHEMA_PARSE_ERROR',
        'Fix the highlighted script fields before generating.',
        validation.errors.join('\n'),
        { retryable: false },
      );
    }
    if (!options.apiKey.trim()) {
      throw new PipelineError('AUTH_ERROR', 'Add an Agnes API key in Studio settings before generating.');
    }
    this.abortCurrent();
    this.options = { ...options };
    this.checkpoint = createPipelineCheckpoint(script, options.continuity ?? false);
    this.checkpoint.status = 'running';
    this.completedNotified = false;
    this.storageWarningShown = false;
    this.emit();
    await this.persist();
    this.log(`Started ${script.scenes.length} scenes sequentially.`, 'info');
    await this.run();
  }

  async resume(options?: Partial<PipelineRunOptions>): Promise<void> {
    if (!this.checkpoint) {
      const stored = await loadPipelineCheckpoint();
      if (!stored) throw new PipelineError('AGNES_TASK_FAILED', 'No saved production run was found.');
      this.checkpoint = hydratePipelineCheckpoint(stored);
    }
    const validation = validateProductionScript(this.checkpoint.script);
    if (!validation.valid) {
      throw new PipelineError(
        'SCHEMA_PARSE_ERROR',
        'Fix the script fields before resuming this run.',
        validation.errors.join('\n'),
        { retryable: false },
      );
    }
    const apiKey = options?.apiKey || this.options?.apiKey || '';
    if (!apiKey.trim()) {
      throw new PipelineError('AUTH_ERROR', 'Add an Agnes API key before resuming this run.');
    }
    this.options = {
      ...this.options,
      ...options,
      apiKey,
      baseUrl: options?.baseUrl || this.options?.baseUrl || getAgnesBase(DEFAULT_AGNES_DOMAIN),
    };
    this.checkpoint.status = 'running';
    this.checkpoint.error = undefined;
    this.checkpoint.retry = undefined;
    this.completedNotified = false;
    this.emit();
    await this.persist();
    this.log(`Resuming from scene ${this.checkpoint.currentScene}.`, 'info');
    await this.run();
  }

  /** Restore the UI's hydrated checkpoint before a paused-run control action. */
  restoreCheckpoint(checkpoint: PipelineCheckpoint, options: PipelineRunOptions): void {
    this.abortCurrent();
    this.checkpoint = hydratePipelineCheckpoint(checkpoint);
    this.options = { ...this.options, ...options };
    this.checkpoint.status = 'paused';
    this.completedNotified = false;
  }

  /** Apply paused-run edits without discarding completed scene checkpoints. */
  syncScript(script: ProductionScript): void {
    if (!this.checkpoint || this.checkpoint.status === 'running') return;
    const previousStates = this.checkpoint.scenes;
    this.checkpoint.script = script;
    this.checkpoint.scenes = script.scenes.map((scene) => {
      const previous = previousStates.find((state) => state.sceneNumber === scene.scene_number);
      return previous || {
        sceneNumber: scene.scene_number,
        status: 'pending',
        updatedAt: now(),
        attempts: 0,
      };
    });
    if (this.checkpoint.finalVideoUrl && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(this.checkpoint.finalVideoUrl);
    }
    this.checkpoint.finalVideoBlob = undefined;
    this.checkpoint.finalVideoUrl = undefined;
    this.checkpoint.subtitleText = undefined;
    if (this.checkpoint.status === 'completed') this.checkpoint.status = 'paused';
    this.emit();
    void this.persist();
  }

  destroy(): void {
    this.abortCurrent();
    if (this.checkpoint) void this.persist();
  }

  pause(): void {
    this.pauseRun('Pipeline paused. Completed scenes and task IDs were checkpointed.');
  }

  /** Cancel retries and waits without turning a deliberate Stop Run into an error. */
  stop(): void {
    this.pauseRun('Run stopped by user. Completed scenes and task IDs were checkpointed.');
  }

  private pauseRun(message: string): void {
    if (!this.checkpoint) return;
    this.manualPause = true;
    if (this.queueSession) this.finalizeQueueSession();
    this.abortController?.abort();
    this.abortController = null;
    this.generation += 1;
    this.running = false;
    this.queueSession = null;
    this.checkpoint.status = 'paused';
    this.checkpoint.retry = undefined;
    this.checkpoint.error = undefined;
    const state = this.checkpoint.scenes.find((item) => item.sceneNumber === this.checkpoint?.currentScene);
    if (state && ['submitting', 'polling', 'retry_wait', 'downloading'].includes(state.status)) {
      state.status = state.taskId ? 'polling' : 'pending';
      state.error = undefined;
    }
    this.log(message, 'warn');
    void this.persist();
    this.emit();
  }

  async retryScene(sceneNumber: number, visualPrompt?: string): Promise<void> {
    if (!this.checkpoint) throw new PipelineError('AGNES_TASK_FAILED', 'No scene to retry.');
    if (!this.options?.apiKey) {
      throw new PipelineError('AUTH_ERROR', 'Add an Agnes API key before retrying.');
    }
    this.abortCurrent();
    const scriptScene = this.checkpoint.script.scenes.find((scene) => scene.scene_number === sceneNumber);
    if (!scriptScene) throw new PipelineError('SCHEMA_PARSE_ERROR', `Scene ${sceneNumber} does not exist.`);
    if (visualPrompt !== undefined) scriptScene.visual_prompt = visualPrompt;
    const validation = validateProductionScript(this.checkpoint.script);
    if (!validation.valid) {
      throw new PipelineError(
        'SCHEMA_PARSE_ERROR',
        'Fix the script fields before retrying this scene.',
        validation.errors.join('\n'),
        { sceneNumber, retryable: false },
      );
    }
    const state = this.sceneState(sceneNumber);
    if (state.videoUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(state.videoUrl);
    Object.assign(state, {
      status: 'pending',
      taskId: undefined,
      remoteVideoUrl: undefined,
      blob: undefined,
      videoUrl: undefined,
      startedAt: undefined,
      attempts: 0,
      queueWaitedMs: 0,
      progress: undefined,
      error: undefined,
      updatedAt: now(),
    });
    this.checkpoint.currentScene = sceneNumber;
    this.checkpoint.status = 'running';
    this.checkpoint.error = undefined;
    this.checkpoint.retry = undefined;
    this.emit();
    await this.persist();
    this.log(`Retrying scene ${sceneNumber}${visualPrompt !== undefined ? ' with an edited prompt' : ''}.`, 'info', sceneNumber);
    await this.run();
  }

  async skipScene(sceneNumber: number): Promise<void> {
    if (!this.checkpoint) throw new PipelineError('AGNES_TASK_FAILED', 'No scene to skip.');
    this.abortCurrent();
    const state = this.sceneState(sceneNumber);
    Object.assign(state, {
      status: 'skipped',
      taskId: undefined,
      remoteVideoUrl: undefined,
      blob: undefined,
      videoUrl: undefined,
      error: undefined,
      updatedAt: now(),
    });
    this.checkpoint.currentScene = sceneNumber;
    this.checkpoint.status = 'running';
    this.checkpoint.error = undefined;
    this.checkpoint.retry = undefined;
    this.log(`Scene ${sceneNumber} was skipped; it will be omitted from final assembly.`, 'warn', sceneNumber);
    this.emit();
    await this.persist();
    await this.run();
  }

  private async run(): Promise<void> {
    if (!this.checkpoint || !this.options || this.running) return;
    const generation = ++this.generation;
    const controller = this.abortController || this.beginRun();
    this.running = true;
    try {
      await this.runNext(generation, controller.signal);
    } catch (error) {
      if (generation !== this.generation) return;
      if (this.manualPause || controller.signal.aborted || isAbortError(error)) {
        this.handlePausedRun();
        return;
      }
      const sceneNumber = this.nextSceneIndex() >= 0 ? this.currentSceneNumber() : undefined;
      this.pauseWithError(sceneNumber, error);
    } finally {
      if (generation === this.generation) {
        this.running = false;
        this.emit();
      }
    }
  }

  private handlePausedRun(): void {
    if (!this.checkpoint) return;
    this.checkpoint.status = 'paused';
    this.checkpoint.retry = undefined;
    const state = this.checkpoint.scenes.find((item) => item.sceneNumber === this.checkpoint?.currentScene);
    if (state && ['submitting', 'retry_wait', 'downloading'].includes(state.status)) {
      state.status = state.taskId ? 'polling' : 'pending';
    }
    this.log('Run paused; resume when you are ready.', 'warn');
    void this.persist();
    this.emit();
  }

  private pauseWithError(sceneNumber: number | undefined, error: unknown): void {
    if (!this.checkpoint) return;
    const fallbackCode: PipelineErrorCode = sceneNumber ? 'AGNES_TASK_FAILED' : 'FFMPEG_STITCH_ERROR';
    const pipelineError = toPipelineError(error, sceneNumber, fallbackCode);
    const targetScene = pipelineError.code === 'FFMPEG_STITCH_ERROR' ? undefined : sceneNumber;
    this.checkpoint.status = 'paused';
    this.checkpoint.retry = undefined;
    this.checkpoint.error = serializePipelineError(pipelineError);
    if (targetScene !== undefined) {
      const state = this.sceneState(targetScene);
      state.status = 'failed';
      state.error = serializePipelineError(pipelineError);
      state.updatedAt = now();
    }
    this.log(
      pipelineError.userMessage,
      'error',
      targetScene,
      pipelineError.technicalDetail,
    );
    void this.persist();
    this.emit();
  }

  private nextSceneIndex(): number {
    if (!this.checkpoint) return -1;
    return this.checkpoint.script.scenes.findIndex((scene) => {
      const state = this.checkpoint?.scenes.find((item) => item.sceneNumber === scene.scene_number);
      if (!state) return true;
      if (state.status === 'skipped') return false;
      if (state.status === 'completed' && state.blob) return false;
      return true;
    });
  }

  private async runNext(generation: number, signal: AbortSignal): Promise<void> {
    if (generation !== this.generation || signal.aborted || !this.checkpoint) return;
    const index = this.nextSceneIndex();
    if (index < 0) {
      await this.assembleFinal(generation, signal);
      return;
    }
    const scene = this.checkpoint.script.scenes[index];
    this.checkpoint.currentScene = scene.scene_number;
    this.emit();
    await this.processScene(index, generation, signal);
    if (generation !== this.generation || signal.aborted || this.checkpoint.status !== 'running') return;
    await this.runNext(generation, signal);
  }

  private async processScene(index: number, generation: number, signal: AbortSignal): Promise<void> {
    if (!this.checkpoint || generation !== this.generation) return;
    const scene = this.checkpoint.script.scenes[index];
    const state = this.sceneState(scene.scene_number);

    if (state.status === 'completed' && state.blob) {
      if (!state.videoUrl && typeof URL.createObjectURL === 'function') {
        state.videoUrl = URL.createObjectURL(state.blob);
      }
      return;
    }
    if (state.status === 'completed' && state.remoteVideoUrl) {
      await this.downloadScene(scene.scene_number, state.remoteVideoUrl, generation, signal);
      return;
    }
    if (state.status === 'completed') {
      throw new PipelineError(
        'CORS_PROXY_ERROR',
        `Scene ${scene.scene_number} is marked complete but its checkpoint has no blob or remote URL. Retry the scene to regenerate it.`,
        'The browser storage fallback could not retain the video blob.',
        { sceneNumber: scene.scene_number, retryable: true },
      );
    }
    if (state.taskId) {
      state.status = 'polling';
      this.emit();
      await this.pollScene(index, generation, signal);
      return;
    }

    state.status = 'submitting';
    state.error = undefined;
    state.updatedAt = now();
    this.emit();
    await this.persist();
    this.log(`Scene ${scene.scene_number}/${this.checkpoint.script.scenes.length}: preparing Agnes submission.`, 'info', scene.scene_number);

    const materials = await this.resolveMaterials(index, generation, signal);
    const submissionOptions: VideoSubmissionOptions = {
      lane: 'agnes',
      mode: materials.mode,
      referenceImages: materials.referenceImages,
      firstFrame: materials.firstFrame,
      signal,
    };
    const { videoId } = await this.withRetries(scene.scene_number, async () => submitVideo(
      this.options!.apiKey,
      materials.prompt,
      this.checkpoint!.script.aspect_ratio,
      scene.duration,
      this.options!.model || DEFAULT_STUDIO_VIDEO_MODEL,
      this.options!.baseUrl || getAgnesBase(DEFAULT_AGNES_DOMAIN),
      submissionOptions,
    ), this.apiDiagnostics('POST /v1/videos'), true);
    if (generation !== this.generation || signal.aborted) throw abortError();
    state.taskId = videoId;
    state.status = 'polling';
    state.startedAt = now();
    state.attempts = 0;
    state.updatedAt = now();
    this.log(`Scene ${scene.scene_number}: task ${videoId} submitted; polling started.`, 'success', scene.scene_number);
    await this.persist();
    await this.pollScene(index, generation, signal);
  }

  private async resolveMaterials(
    index: number,
    generation: number,
    signal: AbortSignal,
  ): Promise<{
    prompt: string;
    mode: 'text' | 'image' | 'keyframe';
    referenceImages: string[];
    firstFrame?: string;
  }> {
    if (!this.checkpoint) throw new Error('No active checkpoint');
    const scene = this.checkpoint.script.scenes[index];
    let prompt = buildScenePrompt(this.checkpoint.script, scene);
    const characters = scene.character_names
      .map((name) => this.checkpoint!.script.characters.find((character) => character.name === name))
      .filter((character): character is NonNullable<typeof character> => !!character);
    const references: string[] = [];
    for (const character of characters) {
      if (!character.referenceImageDataUrl) continue;
      const dataUrl = await referenceToDataUrl(character.referenceImageDataUrl);
      if (dataUrl) references.push(dataUrl);
      else {
        if (character.visualDescription.trim() && !prompt.includes(character.visualDescription.trim())) {
          prompt += `. Character consistency — ${character.name}: ${character.visualDescription.trim()}`;
        }
        this.log(`Reference image for ${character.name} could not be read; using its text description instead.`, 'warn', scene.scene_number);
      }
    }

    if (this.options?.continuity && index > 0) {
      const previous = this.checkpoint.scenes[index - 1];
      if (previous?.blob) {
        try {
          const firstFrame = await this.extractContinuityFrame(previous.blob, scene.scene_number, generation, signal);
          if (firstFrame) {
            this.log(`Scene ${scene.scene_number}: chained the previous scene's last frame.`, 'info', scene.scene_number);
            return { prompt, mode: 'keyframe', referenceImages: [], firstFrame };
          }
        } catch (error) {
          if (signal.aborted || generation !== this.generation) throw abortError();
          this.log(`Continuity frame extraction failed; using reference images/text instead: ${error instanceof Error ? error.message : String(error)}`, 'warn', scene.scene_number);
        }
      }
    }

    if (references.length > 0) {
      if (references.length > 5) {
        this.log('Agnes Flash accepts at most five reference images; using the first five.', 'warn', scene.scene_number);
      }
      return { prompt, mode: 'image', referenceImages: references.slice(0, 5) };
    }
    return { prompt, mode: 'text', referenceImages: [] };
  }

  private async extractContinuityFrame(
    blob: Blob,
    sceneNumber: number,
    generation: number,
    signal: AbortSignal,
  ): Promise<string | null> {
    const extension = blob.type.includes('webm') ? 'webm' : 'mp4';
    const inputName = `pipeline_continuity_${sceneNumber}.${extension}`;
    const outputName = `pipeline_continuity_${sceneNumber}.png`;
    try {
      await writeBlobToFile(blob, inputName);
      if (signal.aborted || generation !== this.generation) throw abortError();
      const frame = await extractLastFrame(inputName, outputName);
      return blobToDataUrl(frame);
    } finally {
      await Promise.all([
        deleteFile(inputName).catch(() => undefined),
        deleteFile(outputName).catch(() => undefined),
      ]);
    }
  }

  private persistentQueueEnabled(): boolean {
    return this.options?.persistentQueue ?? true;
  }

  private apiDiagnostics(endpoint: string): PipelineErrorDiagnostics {
    return {
      endpoint,
      model: this.options?.model || DEFAULT_STUDIO_VIDEO_MODEL,
    };
  }

  private queueConfig(): PipelineQueueConfig {
    const minutes = clampPipelineQueueWaitMinutes(this.options?.queueWaitBudgetMinutes);
    return {
      budgetMs: positiveMs(this.options?.queueWaitBudgetMs, minutes * 60_000),
      burstWindowMs: positiveMs(this.options?.queueBurstWindowMs, PIPELINE_QUEUE_BURST_WINDOW_MS),
      cooldownMs: positiveMs(this.options?.queueCooldownMs, PIPELINE_QUEUE_COOLDOWN_MS),
      intervalMs: positiveMs(this.options?.queueBurstIntervalMs, PIPELINE_QUEUE_BURST_INTERVAL_MS),
    };
  }

  private queueElapsed(session: PipelineQueueSession): number {
    return session.accumulatedMs + Math.max(0, now() - session.startedAt);
  }

  private finalizeQueueSession(reset = false): void {
    const session = this.queueSession;
    if (!session) return;
    if (session.generation !== this.generation) {
      if (this.queueSession === session) this.queueSession = null;
      return;
    }
    try {
      const state = this.sceneState(session.sceneNumber);
      state.queueWaitedMs = reset ? 0 : this.queueElapsed(session);
    } catch {
      // The checkpoint may have been replaced by a newer run.
    }
    if (this.checkpoint?.retry?.sceneNumber === session.sceneNumber) {
      this.checkpoint.retry = undefined;
    }
    this.queueSession = null;
  }

  private queueBudgetError(
    session: PipelineQueueSession,
    config: PipelineQueueConfig,
  ): PipelineError {
    const lastError = session.lastError;
    const minutes = Math.round(config.budgetMs / 60_000);
    return new PipelineError(
      'RATE_LIMIT',
      `Queue wait budget of ${minutes} minute${minutes === 1 ? '' : 's'} exhausted for scene ${session.sceneNumber}. Retry or skip the scene.`,
      lastError?.technicalDetail || 'The Agnes queue remained busy for the entire wait budget.',
      {
        sceneNumber: session.sceneNumber,
        retryable: false,
        cause: lastError || undefined,
        httpStatus: lastError?.httpStatus,
        endpoint: lastError?.endpoint,
        model: lastError?.model,
        rawResponseBody: lastError?.rawResponseBody,
        timestamp: new Date().toISOString(),
        stack: lastError?.stack,
        formatted: Boolean(lastError),
      },
    );
  }

  private isQueueBusyError(error: unknown, pipelineError: PipelineError): boolean {
    const status = getPipelineErrorStatus(error) ?? pipelineError.httpStatus;
    if (status !== 429 && status !== 503) return false;
    if (!pipelineError.retryable) return false;
    const code = isRecord(error) && typeof error.code === 'string' ? error.code.toLowerCase() : '';
    return !(
      code === 'bad_request'
      || code === 'invalid_model'
      || code === 'invalid_payload'
      || code.includes('payload')
      || code.includes('model')
      || code.includes('content')
      || code.includes('sensitive')
      || code.includes('inappropriate')
      || code.includes('filter')
      || code.includes('moderation')
      || code.includes('safety')
      || code.includes('policy')
    );
  }

  private updateQueueTelemetry(
    session: PipelineQueueSession,
    config: PipelineQueueConfig,
    remainingMs: number,
    totalMs: number,
  ): void {
    if (!this.checkpoint) return;
    const state = this.sceneState(session.sceneNumber);
    const elapsed = this.queueElapsed(session);
    const attemptLimit = Math.max(1, Math.ceil(config.burstWindowMs / config.intervalMs));
    state.queueWaitedMs = elapsed;
    state.status = 'retry_wait';
    state.updatedAt = now();
    this.checkpoint.retry = {
      sceneNumber: session.sceneNumber,
      attempt: Math.max(1, session.burstAttempt),
      maxAttempts: attemptLimit,
      remainingSeconds: Math.max(0, Math.ceil(remainingMs / 1000)),
      totalSeconds: Math.max(0, Math.ceil(totalMs / 1000)),
      code: session.lastError?.code || 'RATE_LIMIT',
      userMessage: session.lastError?.userMessage,
      phase: session.phase,
      burstAttempt: session.burstAttempt,
      burstAttemptLimit: attemptLimit,
      elapsedWaitMs: elapsed,
      waitBudgetMs: config.budgetMs,
      remainingWaitMs: Math.max(0, config.budgetMs - elapsed),
      httpStatus: session.lastError?.httpStatus,
      endpoint: session.lastError?.endpoint,
      model: session.lastError?.model,
    };
    this.emit();
  }

  private waitForQueuePhase(
    session: PipelineQueueSession,
    config: PipelineQueueConfig,
    delayMs: number,
    totalMs: number = delayMs,
  ): Promise<void> {
    if (!this.checkpoint) return Promise.reject(new Error('No active checkpoint'));
    const signal = session.signal;
    if (session.generation !== this.generation || signal?.aborted) {
      return Promise.reject(abortError());
    }
    const started = now();
    this.updateQueueTelemetry(session, config, delayMs, totalMs);
    return new Promise((resolve, reject) => {
      let interval: ReturnType<typeof setInterval> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (interval) clearInterval(interval);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(abortError());
      };
      interval = setInterval(() => {
        if (session.generation !== this.generation || signal?.aborted || this.queueSession !== session) {
          onAbort();
          return;
        }
        if (!this.checkpoint) return;
        const elapsed = this.queueElapsed(session);
        const phaseRemaining = session.phase === 'burst'
          ? config.burstWindowMs - (now() - session.phaseStartedAt)
          : config.cooldownMs - (now() - session.phaseStartedAt);
        const remaining = Math.max(0, Math.min(
          delayMs - (now() - started),
          phaseRemaining,
          config.budgetMs - elapsed,
        ));
        this.updateQueueTelemetry(session, config, remaining, totalMs);
      }, 1000);
      timer = setTimeout(() => {
        cleanup();
        if (session.generation !== this.generation || signal?.aborted) reject(abortError());
        else resolve();
      }, delayMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private async withPersistentQueueRetries<T>(
    sceneNumber: number,
    operation: () => Promise<T>,
    context: PipelineErrorDiagnostics,
  ): Promise<T> {
    if (!this.checkpoint || !this.options) throw new Error('Pipeline is not initialized');
    const config = this.queueConfig();
    const state = this.sceneState(sceneNumber);
    const session: PipelineQueueSession = {
      sceneNumber,
      generation: this.generation,
      signal: this.abortController?.signal,
      startedAt: now(),
      phaseStartedAt: now(),
      phase: 'burst',
      burstAttempt: 0,
      accumulatedMs: state.queueWaitedMs || 0,
      lastError: null,
    };
    this.queueSession = session;
    let legacyAttempt = 1;
    const maxAttempts = this.options.maxAttempts || 3;
    void this.persist();

    try {
      for (;;) {
        const signal = session.signal;
        if (session.generation !== this.generation || signal?.aborted) throw abortError();
        const elapsed = this.queueElapsed(session);
        if (elapsed >= config.budgetMs) throw this.queueBudgetError(session, config);

        if (session.phase === 'cooldown') {
          const cooldownRemaining = config.cooldownMs - (now() - session.phaseStartedAt);
          if (cooldownRemaining <= 0) {
            session.phase = 'burst';
            session.phaseStartedAt = now();
            session.burstAttempt = 0;
            void this.persist();
            continue;
          }
          const budgetRemaining = Math.max(0, config.budgetMs - this.queueElapsed(session));
          const delay = Math.max(1, Math.min(cooldownRemaining, budgetRemaining));
          await this.waitForQueuePhase(session, config, delay, cooldownRemaining);
          continue;
        }

        if (now() - session.phaseStartedAt >= config.burstWindowMs) {
          session.phase = 'cooldown';
          session.phaseStartedAt = now();
          void this.persist();
          continue;
        }

        session.burstAttempt += 1;
        state.attempts += 1;
        state.status = 'submitting';
        state.error = undefined;
        state.updatedAt = now();
        if (this.checkpoint.retry?.sceneNumber === sceneNumber) this.checkpoint.retry = undefined;
        this.emit();

        try {
          const result = await operation();
          if (session.generation !== this.generation || signal?.aborted) throw abortError();
          state.queueWaitedMs = 0;
          this.queueSession = null;
          if (this.checkpoint.retry?.sceneNumber === sceneNumber) this.checkpoint.retry = undefined;
          this.emit();
          return result;
        } catch (error) {
          if (isAbortError(error) || signal?.aborted || session.generation !== this.generation) throw abortError();
          const pipelineError = toPipelineError(error, sceneNumber, 'AGNES_TASK_FAILED', context);
          session.lastError = pipelineError;

          if (!this.isQueueBusyError(error, pipelineError)) {
            // Preserve the existing bounded retry behavior for transient
            // network failures; only busy HTTP responses enter the long queue.
            if (!isRetryablePipelineCode(pipelineError.code) || legacyAttempt >= maxAttempts) {
              throw pipelineError;
            }
            legacyAttempt += 1;
            const delay = (this.options.retryBaseDelayMs ?? DEFAULT_RETRY_DELAY)
              * (2 ** (legacyAttempt - 2));
            this.log(
              `${pipelineError.code} at scene ${sceneNumber}; retrying in ${Math.ceil(delay / 1000)}s (attempt ${legacyAttempt + 1}/${maxAttempts}).`,
              'warn',
              sceneNumber,
              pipelineError.technicalDetail,
            );
            await this.waitForRetry(sceneNumber, legacyAttempt + 1, maxAttempts, delay, pipelineError);
            continue;
          }

          const elapsedNow = this.queueElapsed(session);
          if (elapsedNow >= config.budgetMs) throw this.queueBudgetError(session, config);
          const status = pipelineError.httpStatus || getPipelineErrorStatus(error);
          this.log(
            `Queue busy (HTTP ${status || 'unknown'}) at scene ${sceneNumber}; burst attempt ${session.burstAttempt}.`,
            'warn',
            sceneNumber,
            pipelineError.technicalDetail,
          );
          const burstRemaining = config.burstWindowMs - (now() - session.phaseStartedAt);
          if (burstRemaining <= 0) {
            session.phase = 'cooldown';
            session.phaseStartedAt = now();
            void this.persist();
            continue;
          }
          const delay = Math.max(1, Math.min(
            config.intervalMs,
            burstRemaining,
            config.budgetMs - elapsedNow,
          ));
          await this.waitForQueuePhase(session, config, delay, delay);
        }
      }
    } finally {
      if (this.queueSession === session) this.finalizeQueueSession();
    }
  }

  private async withRetries<T>(
    sceneNumber: number,
    operation: () => Promise<T>,
    context: PipelineErrorDiagnostics = {},
    queueSubmission = false,
  ): Promise<T> {
    if (!this.checkpoint || !this.options) throw new Error('Pipeline is not initialized');
    if (queueSubmission && this.persistentQueueEnabled()) {
      return this.withPersistentQueueRetries(sceneNumber, operation, context);
    }
    const generation = this.generation;
    const signal = this.abortController?.signal;
    const maxAttempts = this.options.maxAttempts || 3;
    let lastError: PipelineError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (generation !== this.generation || signal?.aborted) throw abortError();
      try {
        const result = await operation();
        if (generation !== this.generation || signal?.aborted) throw abortError();
        if (this.checkpoint.retry?.sceneNumber === sceneNumber) {
          this.checkpoint.retry = undefined;
          this.emit();
        }
        return result;
      } catch (error) {
        if (isAbortError(error) || signal?.aborted || generation !== this.generation) throw abortError();
        const pipelineError = toPipelineError(error, sceneNumber, 'AGNES_TASK_FAILED', context);
        lastError = pipelineError;
        const state = this.sceneState(sceneNumber);
        state.attempts = attempt;
        state.updatedAt = now();
        if (!isRetryablePipelineCode(pipelineError.code) || attempt >= maxAttempts) throw pipelineError;
        const base = this.options.retryBaseDelayMs ?? DEFAULT_RETRY_DELAY;
        const delay = base * (2 ** (attempt - 1));
        this.log(
          `${pipelineError.code} at scene ${sceneNumber}; retrying in ${Math.ceil(delay / 1000)}s (attempt ${attempt + 1}/${maxAttempts}).`,
          'warn',
          sceneNumber,
          pipelineError.technicalDetail,
        );
        await this.waitForRetry(sceneNumber, attempt + 1, maxAttempts, delay, pipelineError);
      }
    }
    throw lastError || new PipelineError('AGNES_TASK_FAILED', 'Scene failed after retries.');
  }

  private waitForRetry(
    sceneNumber: number,
    attempt: number,
    maxAttempts: number,
    delayMs: number,
    error: PipelineError,
  ): Promise<void> {
    if (!this.checkpoint) return Promise.reject(new Error('No active checkpoint'));
    const generation = this.generation;
    const signal = this.abortController?.signal;
    if (generation !== this.generation || signal?.aborted) return Promise.reject(abortError());
    const state = this.sceneState(sceneNumber);
    state.status = 'retry_wait';
    const started = Date.now();
    this.checkpoint.retry = {
      sceneNumber,
      attempt,
      maxAttempts,
      remainingSeconds: Math.ceil(delayMs / 1000),
      totalSeconds: Math.ceil(delayMs / 1000),
      code: error.code,
      userMessage: error.userMessage,
    };
    this.emit();
    void this.persist();
    return new Promise((resolve, reject) => {
      let interval: ReturnType<typeof setInterval> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (interval) clearInterval(interval);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (generation !== this.generation) return;
        if (this.checkpoint?.retry?.sceneNumber === sceneNumber) this.checkpoint.retry = undefined;
        state.status = state.taskId ? 'polling' : 'pending';
        this.emit();
        void this.persist();
      };
      const onAbort = () => {
        cleanup();
        reject(abortError());
      };
      interval = setInterval(() => {
        if (generation !== this.generation || signal?.aborted) {
          onAbort();
          return;
        }
        if (!this.checkpoint) return;
        const remaining = Math.max(0, Math.ceil((delayMs - (Date.now() - started)) / 1000));
        this.checkpoint.retry = {
          sceneNumber,
          attempt,
          maxAttempts,
          remainingSeconds: remaining,
          totalSeconds: Math.ceil(delayMs / 1000),
          code: error.code,
          userMessage: error.userMessage,
        };
        this.emit();
      }, 1000);
      timer = setTimeout(() => {
        cleanup();
        if (generation !== this.generation || signal?.aborted) reject(abortError());
        else resolve();
      }, delayMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private async pollScene(index: number, generation: number, signal: AbortSignal): Promise<void> {
    if (!this.checkpoint || !this.options) return;
    const scene = this.checkpoint.script.scenes[index];
    const state = this.sceneState(scene.scene_number);
    if (!state.taskId) throw new PipelineError(
      'AGNES_TASK_FAILED',
      `Scene ${scene.scene_number} has no task ID.`,
      '',
      { sceneNumber: scene.scene_number, ...this.apiDiagnostics('GET /agnesapi') },
    );
    const startedAt = state.startedAt || now();
    state.startedAt = startedAt;
    const basePollDelay = Math.max(1, this.options.pollIntervalMs ?? POLL_INTERVAL);
    const maxPollDelay = basePollDelay * 8;
    let pollDelay = basePollDelay;
    let previousProgress = state.progress;
    let lastPollDiagnostics: PipelineErrorDiagnostics = this.apiDiagnostics('GET /agnesapi');

    for (;;) {
      if (signal.aborted || generation !== this.generation) throw abortError();
      if (Date.now() - startedAt > (this.options.maxPollTimeMs || MAX_POLL_TIME)) {
        throw new PipelineError(
          'AGNES_TASK_FAILED',
          `Scene ${scene.scene_number} polling timed out. Retry the scene or skip it.`,
          `task_id=${state.taskId}`,
          { sceneNumber: scene.scene_number, retryable: false, ...lastPollDiagnostics },
        );
      }
      const result = await this.withRetries(scene.scene_number, () => checkVideoStatus(
        this.options!.apiKey,
        state.taskId!,
        this.options!.model || DEFAULT_STUDIO_VIDEO_MODEL,
        this.options!.baseUrl || getAgnesBase(DEFAULT_AGNES_DOMAIN),
        '',
        signal,
        true,
      ), this.apiDiagnostics('GET /agnesapi'));
      if (generation !== this.generation || signal.aborted) throw abortError();
      lastPollDiagnostics = {
        ...this.apiDiagnostics('GET /agnesapi'),
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
        ...(result.rawBody !== undefined ? { rawResponseBody: result.rawBody } : {}),
      };
      state.status = 'polling';
      if (result.progress !== previousProgress) pollDelay = basePollDelay;
      previousProgress = result.progress;
      state.progress = result.progress;
      state.updatedAt = now();
      this.emit();
      void this.persist();

      if (['failed', 'error', 'cancelled', 'canceled'].includes(result.status)) {
        throw new PipelineError(
          'AGNES_TASK_FAILED',
          `Agnes reported that scene ${scene.scene_number} failed.`,
          `task_id=${state.taskId}; status=${result.status}`,
          { sceneNumber: scene.scene_number, retryable: false, ...lastPollDiagnostics },
        );
      }
      if (result.status === 'completed') {
        if (!result.videoUrl) {
          throw new PipelineError(
            'AGNES_TASK_FAILED',
            `Scene ${scene.scene_number} completed without a video URL.`,
            `task_id=${state.taskId}`,
            { sceneNumber: scene.scene_number, retryable: false, ...lastPollDiagnostics },
          );
        }
        state.remoteVideoUrl = result.videoUrl;
        await this.downloadScene(scene.scene_number, result.videoUrl, generation, signal);
        return;
      }
      const ok = await sleep(pollDelay, signal);
      if (!ok) throw abortError();
      pollDelay = Math.min(maxPollDelay, pollDelay * 2);
    }
  }

  private async downloadScene(
    sceneNumber: number,
    remoteUrl: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.checkpoint) return;
    const state = this.sceneState(sceneNumber);
    state.status = 'downloading';
    state.remoteVideoUrl = remoteUrl;
    this.log(`Scene ${sceneNumber}: downloading through /api/video-download proxy.`, 'info', sceneNumber);
    this.emit();
    await this.persist();
    const blob = await this.withRetries(
      sceneNumber,
      () => downloadVideoBlob(remoteUrl, signal),
      this.apiDiagnostics(`GET ${remoteUrl}`),
    );
    if (generation !== this.generation || signal.aborted) throw abortError();
    if (state.videoUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(state.videoUrl);
    state.blob = blob;
    state.videoUrl = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : undefined;
    state.status = 'completed';
    state.progress = 100;
    state.error = undefined;
    state.updatedAt = now();
    this.log(`Scene ${sceneNumber}: downloaded and checkpointed (${(blob.size / 1024 / 1024).toFixed(1)} MB).`, 'success', sceneNumber);
    await this.persist();
    this.emit();
  }

  private async assembleFinal(generation: number, signal: AbortSignal): Promise<void> {
    if (!this.checkpoint || !this.options) return;
    if (generation !== this.generation || signal.aborted) throw abortError();
    if (this.checkpoint.finalVideoBlob && this.checkpoint.finalVideoUrl) {
      this.checkpoint.status = 'completed';
      this.emit();
      return;
    }
    const rendered = this.checkpoint.scenes.filter((scene) => stateIsRendered(scene));
    if (rendered.length === 0) {
      throw new PipelineError(
        'AGNES_TASK_FAILED',
        'No rendered scenes are available to assemble. Retry or unskip a scene first.',
        'All scenes were skipped or failed.',
        { retryable: false },
      );
    }
    this.log(`Assembling ${rendered.length} rendered clips with ffmpeg.wasm.`, 'info');
    this.checkpoint.assemblyProgress = 0;
    this.emit();
    void this.persist();
    const scaledNames: string[] = [];
    const inputNames: string[] = [];
    try {
      await loadFFmpeg();
      const [width, height] = PRODUCTION_RATIO_DIMS[this.checkpoint.script.aspect_ratio];
      for (const state of rendered) {
        if (!state.blob) throw new Error(`Scene ${state.sceneNumber} has no downloaded blob`);
        const extension = state.blob.type.includes('webm') ? 'webm' : 'mp4';
        const inputName = `pipeline_input_${state.sceneNumber}.${extension}`;
        const scaledName = `pipeline_scaled_${state.sceneNumber}.mp4`;
        inputNames.push(inputName);
        await writeBlobToFile(state.blob, inputName);
        await scaleVideo(inputName, scaledName, width, height, (progress) => {
          if (!this.checkpoint) return;
          this.checkpoint.assemblyProgress = Math.min(0.45, (scaledNames.length + progress) / rendered.length * 0.45);
          this.emit();
        });
        await deleteFile(inputName);
        scaledNames.push(scaledName);
      }
      await concatVideos(scaledNames, 'pipeline_output.mp4', (progress) => {
        if (!this.checkpoint) return;
        this.checkpoint.assemblyProgress = 0.45 + progress * 0.55;
        this.emit();
      });
      const bytes = await readFileAsBytes('pipeline_output.mp4');
      const outputBytes = new Uint8Array(bytes.byteLength);
      outputBytes.set(bytes);
      const finalBlob = new Blob([outputBytes], { type: 'video/mp4' });
      this.checkpoint.finalVideoBlob = finalBlob;
      this.checkpoint.finalVideoUrl = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(finalBlob) : undefined;
      this.checkpoint.subtitleText = generateSrt(
        this.checkpoint.script,
        rendered.map((scene) => scene.sceneNumber),
      );
      this.checkpoint.assemblyProgress = 1;
      this.checkpoint.status = 'completed';
      this.checkpoint.error = undefined;
      this.log('Final MP4 and SRT are ready.', 'success');
      await this.persist();
      this.emit();
    } catch (error) {
      if (isAbortError(error) || signal.aborted || generation !== this.generation) throw abortError();
      throw new PipelineError(
        'FFMPEG_STITCH_ERROR',
        'FFmpeg could not assemble the final MP4. Completed scene checkpoints are safe; resume to retry assembly.',
        error instanceof Error ? error.stack || error.message : String(error),
        { retryable: true },
      );
    } finally {
      await Promise.all([
        ...scaledNames.map((name) => deleteFile(name).catch(() => undefined)),
        ...inputNames.map((name) => deleteFile(name).catch(() => undefined)),
        deleteFile('pipeline_output.mp4').catch(() => undefined),
      ]);
    }
  }
}

function stateIsRendered(scene: PipelineSceneCheckpoint): boolean {
  return scene.status === 'completed' && !!scene.blob;
}

/** Alias for callers that prefer the shorter module name. */
export { ProductionScriptPipeline as ScriptPipeline };
