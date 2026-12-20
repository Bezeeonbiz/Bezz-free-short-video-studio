import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VideoApiError,
  checkVideoStatus,
  downloadVideoBlob,
  submitVideo,
} from '../studio-core/lib/video-api';
import { serializePipelineError, toPipelineError } from '../studio-core/lib/errors';

const BASE = 'https://apihub.agnes-ai.com';
const MODEL = 'agnes-video-2.5-flash';

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('agnes_kind_providers', JSON.stringify({ text: 'agnes', image: 'agnes', video: 'agnes' }));
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Agnes HTTP diagnostics', () => {
  it('preserves the exact submission response and formats diagnostics with the stack last', async () => {
    const rawBody = '{"error":{"message":"queue is busy"},"request_id":"req-123"}';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(rawBody, { status: 429 }));

    let thrown: unknown;
    try {
      await submitVideo('key', 'a scene', '16:9', 5, MODEL, BASE, { lane: 'agnes' });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(VideoApiError);
    const pipelineError = toPipelineError(thrown, 1);
    expect(pipelineError).toMatchObject({
      httpStatus: 429,
      endpoint: 'POST /v1/videos',
      model: MODEL,
      rawResponseBody: rawBody,
    });
    expect(serializePipelineError(pipelineError)).toMatchObject({ status: 429, rawBody });
    expect(pipelineError.technicalDetail).toContain(`HTTP Status: 429`);
    expect(pipelineError.technicalDetail).toContain('Request Endpoint: POST /v1/videos');
    expect(pipelineError.technicalDetail).toContain(`Model: ${MODEL}`);
    expect(pipelineError.technicalDetail).toContain(`Raw API Response Body:\n${rawBody}`);
    expect(pipelineError.technicalDetail).toContain(`Timestamp: ${pipelineError.timestamp}`);
    const stackStart = pipelineError.technicalDetail.lastIndexOf('Error Stack:');
    expect(stackStart).toBeGreaterThan(pipelineError.technicalDetail.indexOf(rawBody));
    expect(pipelineError.technicalDetail.slice(stackStart)).toContain('at ');
  });

  it('retains polling endpoint, model, and non-JSON response text', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('upstream unavailable', { status: 503 }));

    await expect(checkVideoStatus('key', 'task-1', MODEL, BASE)).rejects.toMatchObject({
      status: 503,
      endpoint: `GET /agnesapi?video_id=task-1&model_name=${MODEL}`,
      model: MODEL,
      rawBody: 'upstream unavailable',
    });
  });

  it('retains raw metadata from a successful poll for later Agnes status failures', async () => {
    const rawBody = '{"status":"failed","progress":100}';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(rawBody, { status: 200 }));

    await expect(checkVideoStatus('key', 'task-1', MODEL, BASE)).resolves.toMatchObject({
      status: 'failed',
      httpStatus: 200,
      rawBody,
    });
  });

  it('treats an empty successful response as a diagnostic bad response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }));

    await expect(submitVideo('key', 'a scene', '16:9', 5, MODEL, BASE, { lane: 'agnes' })).rejects.toMatchObject({
      code: 'bad_response',
      rawBody: '',
      endpoint: 'POST /v1/videos',
    });
  });

  it('keeps the final direct-download response body when both download strategies fail', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('proxy failed', { status: 500 }))
      .mockResolvedValueOnce(new Response('direct failed', { status: 503 }));

    await expect(downloadVideoBlob('https://cdn.example/video.mp4')).rejects.toMatchObject({
      status: 503,
      rawBody: 'direct failed',
      endpoint: 'GET https://cdn.example/video.mp4',
    });
  });
});
