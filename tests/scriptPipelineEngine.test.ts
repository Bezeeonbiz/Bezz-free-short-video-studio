import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_PRODUCTION_SCRIPT, type ProductionScript } from '../studio-core/types/productionScript';

vi.mock('../studio-core/lib/video-api', () => ({
  submitVideo: vi.fn(),
  checkVideoStatus: vi.fn(),
  downloadVideoBlob: vi.fn(),
}));

vi.mock('../studio-core/lib/ffmpeg-service', () => ({
  loadFFmpeg: vi.fn(async () => ({})),
  writeBlobToFile: vi.fn(async () => undefined),
  scaleVideo: vi.fn(async () => undefined),
  concatVideos: vi.fn(async () => undefined),
  readFileAsBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
  deleteFile: vi.fn(async () => undefined),
  extractLastFrame: vi.fn(),
}));

import {
  ProductionScriptPipeline,
  clearPipelineCheckpoint,
  createPipelineCheckpoint,
  loadPipelineCheckpoint,
  savePipelineCheckpoint,
  type PipelineCheckpoint,
} from '../studio-core/lib/scriptPipeline';
import {
  checkVideoStatus,
  downloadVideoBlob,
  submitVideo,
} from '../studio-core/lib/video-api';
import { extractLastFrame } from '../studio-core/lib/ffmpeg-service';

const submitMock = vi.mocked(submitVideo);
const statusMock = vi.mocked(checkVideoStatus);
const downloadMock = vi.mocked(downloadVideoBlob);
const frameMock = vi.mocked(extractLastFrame);

function oneSceneScript(): ProductionScript {
  return {
    ...SAMPLE_PRODUCTION_SCRIPT,
    scenes: [SAMPLE_PRODUCTION_SCRIPT.scenes[0]],
  };
}

function options() {
  return {
    apiKey: 'agnes-test-key',
    baseUrl: 'https://apihub.agnes-ai.com',
    pollIntervalMs: 1,
    maxPollTimeMs: 1000,
    maxAttempts: 1,
    retryBaseDelayMs: 1,
  };
}

beforeEach(() => {
  submitMock.mockReset();
  statusMock.mockReset();
  downloadMock.mockReset();
  frameMock.mockReset();
  frameMock.mockResolvedValue(new Blob(['frame'], { type: 'image/png' }));
  submitMock.mockResolvedValue({ videoId: 'task-1' });
  statusMock.mockResolvedValue({ status: 'completed', progress: 100, videoUrl: 'https://cdn/video.mp4' });
  downloadMock.mockResolvedValue(new Blob(['video'], { type: 'video/mp4' }));
});

afterEach(async () => {
  await clearPipelineCheckpoint();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ProductionScriptPipeline engine', () => {
  it('runs scenes sequentially, checkpoints blobs, and assembles automatically', async () => {
    const engine = new ProductionScriptPipeline();
    await engine.start(SAMPLE_PRODUCTION_SCRIPT, options());
    const result = engine.getCheckpoint();
    expect(result?.status).toBe('completed');
    expect(result?.scenes.every((scene) => scene.status === 'completed' && !!scene.blob)).toBe(true);
    expect(result?.finalVideoBlob).toBeInstanceOf(Blob);
    expect(submitMock).toHaveBeenCalledTimes(2);
    expect(statusMock).toHaveBeenCalledTimes(2);
    expect(downloadMock).toHaveBeenCalledTimes(2);
    expect(submitMock.mock.invocationCallOrder[0]).toBeLessThan(statusMock.mock.invocationCallOrder[0]);
    expect(statusMock.mock.invocationCallOrder[0]).toBeLessThan(submitMock.mock.invocationCallOrder[1]);
  });

  it('retries a rate limit with a visible retry log and then continues', async () => {
    submitMock
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429, code: 'rate_limited' }))
      .mockResolvedValueOnce({ videoId: 'task-retry' });
    const engine = new ProductionScriptPipeline();
    await engine.start(oneSceneScript(), { ...options(), maxAttempts: 2, persistentQueue: false });
    expect(submitMock).toHaveBeenCalledTimes(2);
    expect(engine.getCheckpoint()?.status).toBe('completed');
    expect(engine.getCheckpoint()?.logs.some((entry) => entry.message.includes('retrying in'))).toBe(true);
  });

  it('uses exponential backoff while polling progress is unchanged', async () => {
    vi.useFakeTimers();
    statusMock
      .mockResolvedValueOnce({ status: 'pending', progress: 0, videoUrl: null })
      .mockResolvedValueOnce({ status: 'pending', progress: 0, videoUrl: null })
      .mockResolvedValueOnce({ status: 'completed', progress: 100, videoUrl: 'https://cdn/video.mp4' });
    const engine = new ProductionScriptPipeline();
    const running = engine.start(oneSceneScript(), { ...options(), pollIntervalMs: 10 });

    await vi.advanceTimersByTimeAsync(0);
    expect(statusMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9);
    expect(statusMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(19);
    expect(statusMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusMock).toHaveBeenCalledTimes(3);
    await running;
    expect(engine.getCheckpoint()?.status).toBe('completed');
  });

  it('pauses at the exact permanent failure and does not submit later scenes', async () => {
    submitMock.mockRejectedValue(Object.assign(new Error('bad prompt'), { status: 400, code: 'bad_request' }));
    const engine = new ProductionScriptPipeline();
    await engine.start(SAMPLE_PRODUCTION_SCRIPT, options());
    const result = engine.getCheckpoint();
    expect(result?.status).toBe('paused');
    expect(result?.scenes[0].status).toBe('failed');
    expect(result?.scenes[0].error?.code).toBe('AGNES_TASK_FAILED');
    expect(result?.scenes[1].status).toBe('pending');
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('uses the previous scene last frame for continuity mode', async () => {
    const checkpoint = createPipelineCheckpoint(SAMPLE_PRODUCTION_SCRIPT, true);
    checkpoint.status = 'paused';
    checkpoint.scenes[0] = {
      ...checkpoint.scenes[0],
      status: 'completed',
      blob: new Blob(['previous video'], { type: 'video/mp4' }),
      remoteVideoUrl: 'https://cdn/previous.mp4',
    };
    const engine = new ProductionScriptPipeline();
    engine.restoreCheckpoint(checkpoint, { ...options(), continuity: true });
    await engine.resume({ ...options(), continuity: true });
    expect(frameMock).toHaveBeenCalledTimes(1);
    expect(submitMock).toHaveBeenCalledTimes(1);
    const submission = submitMock.mock.calls[0][6];
    expect(submission).toMatchObject({ mode: 'keyframe', lane: 'agnes' });
    expect(submission?.firstFrame).toMatch(/^data:image\/png;base64,/);
  });

  it('serializes checkpoint writes so a slow older snapshot cannot win', async () => {
    const records = new Map<string, PipelineCheckpoint>();
    const writes: PipelineCheckpoint[] = [];
    let putCount = 0;
    const database = {
      objectStoreNames: { contains: () => true },
      createObjectStore: vi.fn(),
      close: vi.fn(),
      transaction: () => {
        const transaction: any = {};
        transaction.objectStore = () => ({
          put: (checkpoint: PipelineCheckpoint) => {
            writes.push(checkpoint);
            const delay = putCount++ === 0 ? 30 : 0;
            setTimeout(() => {
              records.set(checkpoint.id, checkpoint);
              transaction.oncomplete?.();
            }, delay);
          },
          getAll: () => {
            const request: any = {};
            queueMicrotask(() => {
              request.result = [...records.values()];
              request.onsuccess?.();
            });
            return request;
          },
          clear: () => {
            records.clear();
            queueMicrotask(() => transaction.oncomplete?.());
          },
        });
        return transaction;
      },
    };
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request: any = { result: database };
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
    });

    const engine = new ProductionScriptPipeline();
    engine.restoreCheckpoint(createPipelineCheckpoint(SAMPLE_PRODUCTION_SCRIPT), options());
    engine.syncScript({ ...SAMPLE_PRODUCTION_SCRIPT, title: 'older snapshot' });
    engine.syncScript({ ...SAMPLE_PRODUCTION_SCRIPT, title: 'newer snapshot' });
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(writes.map((checkpoint) => checkpoint.script.title)).toEqual(['older snapshot', 'newer snapshot']);
    expect([...records.values()].map((checkpoint) => checkpoint.script.title)).toEqual(['newer snapshot']);

    const localFallback = createPipelineCheckpoint({ ...SAMPLE_PRODUCTION_SCRIPT, title: 'local fallback' });
    localFallback.updatedAt = Date.now() + 10_000;
    window.localStorage.setItem('bezz_production_script_checkpoint', JSON.stringify(localFallback));
    await expect(loadPipelineCheckpoint()).resolves.toMatchObject({ script: { title: 'local fallback' } });
  });

  it('resumes a refreshed checkpoint without resubmitting the completed scene', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const checkpoint = createPipelineCheckpoint(SAMPLE_PRODUCTION_SCRIPT);
    checkpoint.status = 'paused';
    checkpoint.currentScene = 2;
    checkpoint.scenes[0] = {
      ...checkpoint.scenes[0],
      status: 'completed',
      taskId: 'already-rendered',
      remoteVideoUrl: 'https://cdn/already-rendered.mp4',
      blob: new Blob(['old video'], { type: 'video/mp4' }),
    };
    await savePipelineCheckpoint(checkpoint);
    const loaded = await loadPipelineCheckpoint();
    expect(loaded?.scenes[0].remoteVideoUrl).toBe('https://cdn/already-rendered.mp4');

    submitMock.mockResolvedValue({ videoId: 'new-task' });
    const engine = new ProductionScriptPipeline();
    await engine.resume(options());
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(String(submitMock.mock.calls[0][1])).toContain('Ada pauses');
    expect(downloadMock).toHaveBeenCalledTimes(2);
    expect(engine.getCheckpoint()?.status).toBe('completed');
    vi.unstubAllGlobals();
  });
});
