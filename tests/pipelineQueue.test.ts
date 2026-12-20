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
  type PipelineQueuePhase,
} from '../studio-core/lib/scriptPipeline';
import { checkVideoStatus, downloadVideoBlob, submitVideo } from '../studio-core/lib/video-api';

const submitMock = vi.mocked(submitVideo);
const statusMock = vi.mocked(checkVideoStatus);
const downloadMock = vi.mocked(downloadVideoBlob);

function oneSceneScript(): ProductionScript {
  return { ...SAMPLE_PRODUCTION_SCRIPT, scenes: [SAMPLE_PRODUCTION_SCRIPT.scenes[0]] };
}

function queueOptions(overrides: Record<string, unknown> = {}) {
  return {
    apiKey: 'agnes-test-key',
    baseUrl: 'https://apihub.agnes-ai.com',
    pollIntervalMs: 1,
    maxPollTimeMs: 1000,
    maxAttempts: 1,
    retryBaseDelayMs: 1,
    persistentQueue: true,
    queueWaitBudgetMs: 500,
    queueBurstWindowMs: 25,
    queueCooldownMs: 20,
    queueBurstIntervalMs: 5,
    ...overrides,
  };
}

function busyError(status = 503): Error {
  return Object.assign(new Error(status === 429 ? 'rate limited' : 'queue full'), {
    status,
    code: status === 429 ? 'rate_limited' : 'queue_full',
    endpoint: 'POST /v1/videos',
    model: 'agnes-video-2.5-flash',
    rawBody: `{"error":"busy-${status}"}`,
  });
}

beforeEach(() => {
  submitMock.mockReset();
  statusMock.mockReset();
  downloadMock.mockReset();
  submitMock.mockResolvedValue({ videoId: 'task-1' });
  statusMock.mockResolvedValue({ status: 'completed', progress: 100, videoUrl: 'https://cdn/video.mp4' });
  downloadMock.mockResolvedValue(new Blob(['video'], { type: 'video/mp4' }));
});

afterEach(async () => {
  await clearPipelineCheckpoint();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('persistent script queue', () => {
  it('cycles through a burst and cooldown before accepting a submission', async () => {
    const phases: PipelineQueuePhase[] = [];
    let calls = 0;
    submitMock.mockImplementation(async () => {
      calls += 1;
      if (calls <= 5) throw busyError();
      return { videoId: 'accepted-task' };
    });
    const engine = new ProductionScriptPipeline({
      onChange: (checkpoint) => {
        const phase = checkpoint.retry?.phase;
        if (phase && phases[phases.length - 1] !== phase) phases.push(phase);
      },
    });

    await engine.start(oneSceneScript(), queueOptions());

    expect(calls).toBe(6);
    expect(phases).toContain('burst');
    expect(phases).toContain('cooldown');
    expect(engine.getCheckpoint()?.status).toBe('completed');
    expect(engine.getCheckpoint()?.scenes[0].queueWaitedMs).toBe(0);
  });

  it('defaults persistent mode on when a legacy maxAttempts value is present', async () => {
    submitMock
      .mockRejectedValueOnce(busyError(429))
      .mockResolvedValueOnce({ videoId: 'accepted-task' });
    const engine = new ProductionScriptPipeline();

    await engine.start(oneSceneScript(), queueOptions({
      persistentQueue: undefined,
      queueBurstIntervalMs: 5,
    }));

    expect(submitMock).toHaveBeenCalledTimes(2);
    expect(engine.getCheckpoint()?.status).toBe('completed');
  });

  it('fails at the queue budget and retains the last raw Agnes response', async () => {
    submitMock.mockImplementation(async () => { throw busyError(429); });
    const engine = new ProductionScriptPipeline();

    await engine.start(oneSceneScript(), queueOptions({
      queueWaitBudgetMs: 35,
      queueBurstWindowMs: 10,
      queueCooldownMs: 10,
      queueBurstIntervalMs: 5,
    }));

    const checkpoint = engine.getCheckpoint();
    expect(checkpoint?.status).toBe('paused');
    expect(submitMock.mock.calls.length).toBeGreaterThan(1);
    expect(checkpoint?.error?.code).toBe('RATE_LIMIT');
    expect(checkpoint?.error?.httpStatus).toBe(429);
    expect(checkpoint?.error?.endpoint).toBe('POST /v1/videos');
    expect(checkpoint?.error?.model).toBe('agnes-video-2.5-flash');
    expect(checkpoint?.error?.rawResponseBody).toBe('{"error":"busy-429"}');
    expect(checkpoint?.error?.timestamp).toBeTruthy();
    expect(checkpoint?.error?.technicalDetail).toContain('Raw API Response Body:\n{"error":"busy-429"}');
  });

  it.each([401, 400, 451])('does not enter the queue for HTTP %i', async (status) => {
    submitMock.mockImplementation(async () => {
      throw Object.assign(new Error('rejected'), {
        status,
        code: status === 401 ? 'invalid_api_key' : status === 400 ? 'bad_request' : 'content_blocked',
        rawBody: 'exact upstream body',
      });
    });
    const engine = new ProductionScriptPipeline();

    await engine.start(oneSceneScript(), queueOptions({ queueBurstIntervalMs: 1000 }));

    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(engine.getCheckpoint()?.status).toBe('paused');
    expect(engine.getCheckpoint()?.error?.rawResponseBody).toBe('exact upstream body');
  });

  it('includes raw polling response diagnostics for an Agnes task failure', async () => {
    statusMock.mockResolvedValue({
      status: 'failed',
      progress: 100,
      videoUrl: null,
      httpStatus: 200,
      rawBody: '{"status":"failed","reason":"content"}',
    });
    const engine = new ProductionScriptPipeline();

    await engine.start(oneSceneScript(), queueOptions());

    expect(engine.getCheckpoint()?.error).toMatchObject({
      code: 'AGNES_TASK_FAILED',
      httpStatus: 200,
      endpoint: 'GET /agnesapi',
      rawResponseBody: '{"status":"failed","reason":"content"}',
    });
  });

  it('stops during a queue wait without creating an error', async () => {
    submitMock.mockImplementation(async () => { throw busyError(); });
    let notifyWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => { notifyWaiting = resolve; });
    const engine = new ProductionScriptPipeline({
      onChange: (checkpoint) => {
        if (checkpoint.retry?.phase === 'burst') notifyWaiting();
      },
    });
    const running = engine.start(oneSceneScript(), queueOptions({
      queueBurstWindowMs: 1000,
      queueCooldownMs: 1000,
      queueBurstIntervalMs: 1000,
      queueWaitBudgetMs: 10_000,
    }));
    await waiting;

    engine.stop();
    await running;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(engine.getCheckpoint()?.status).toBe('paused');
    expect(engine.getCheckpoint()?.error).toBeUndefined();
    expect(engine.getCheckpoint()?.scenes[0].status).toBe('pending');
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('stops during cooldown without starting another burst', async () => {
    submitMock.mockImplementation(async () => { throw busyError(); });
    let notifyCooldown!: () => void;
    const cooldown = new Promise<void>((resolve) => { notifyCooldown = resolve; });
    const engine = new ProductionScriptPipeline({
      onChange: (checkpoint) => {
        if (checkpoint.retry?.phase === 'cooldown') notifyCooldown();
      },
    });
    const running = engine.start(oneSceneScript(), queueOptions({
      queueBurstWindowMs: 10,
      queueCooldownMs: 1000,
      queueBurstIntervalMs: 5,
      queueWaitBudgetMs: 10_000,
    }));
    await cooldown;

    engine.stop();
    await running;
    const callsAtStop = submitMock.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(engine.getCheckpoint()?.status).toBe('paused');
    expect(engine.getCheckpoint()?.error).toBeUndefined();
    expect(submitMock).toHaveBeenCalledTimes(callsAtStop);
  });

  it('does not charge rendering poll time to the queue-submission budget', async () => {
    statusMock
      .mockResolvedValueOnce({ status: 'pending', progress: 0, videoUrl: null })
      .mockResolvedValueOnce({ status: 'completed', progress: 100, videoUrl: 'https://cdn/video.mp4' });
    const engine = new ProductionScriptPipeline();

    await engine.start(oneSceneScript(), queueOptions({
      queueWaitBudgetMs: 1,
      pollIntervalMs: 10,
    }));

    expect(engine.getCheckpoint()?.status).toBe('completed');
    expect(statusMock).toHaveBeenCalledTimes(2);
  });
});
