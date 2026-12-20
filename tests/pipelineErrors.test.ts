import { describe, expect, it } from 'vitest';
import { PipelineError, serializePipelineError, toPipelineError } from '../studio-core/lib/errors';

describe('pipeline error classification', () => {
  it('classifies authentication and rate limits with scene context', () => {
    const auth = toPipelineError(Object.assign(new Error('bad key'), { status: 401 }), 3);
    const limited = toPipelineError(Object.assign(new Error('slow down'), { status: 429 }), 2);
    expect(auth).toBeInstanceOf(PipelineError);
    expect(auth.code).toBe('AUTH_ERROR');
    expect(auth.sceneNumber).toBe(3);
    expect(auth.retryable).toBe(false);
    expect(limited.code).toBe('RATE_LIMIT');
    expect(limited.retryable).toBe(true);
  });

  it('classifies transient proxy statuses as retryable network errors', () => {
    const error = toPipelineError(Object.assign(new Error('download failed'), {
      status: 503,
      code: 'download_error',
    }), 4);
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.retryable).toBe(true);
    expect(serializePipelineError(error)).toMatchObject({ code: 'NETWORK_ERROR', sceneNumber: 4 });
    const stitchedDownload = toPipelineError(Object.assign(new Error('download failed'), {
      status: 503,
      code: 'download_error',
    }), 4, 'FFMPEG_STITCH_ERROR');
    expect(stitchedDownload.code).toBe('NETWORK_ERROR');
  });

  it('preserves FFmpeg diagnostics with structured context and a trailing stack', () => {
    const error = new PipelineError('FFMPEG_STITCH_ERROR', 'Could not stitch', 'ffmpeg exited 1');
    const restored = toPipelineError(serializePipelineError(error), 5);
    expect(restored.code).toBe('FFMPEG_STITCH_ERROR');
    expect(restored.technicalDetail).toContain('ffmpeg exited 1');
    expect(restored.technicalDetail).toContain('Timestamp:');
    expect(restored.technicalDetail).toContain('HTTP Status:');
    expect(restored.technicalDetail).toContain('Request Endpoint:');
    expect(restored.technicalDetail).toContain('Model:');
    expect(restored.technicalDetail).toContain('Raw API Response Body:');
    expect(restored.technicalDetail.lastIndexOf('Error Stack:')).toBeGreaterThan(
      restored.technicalDetail.indexOf('ffmpeg exited 1'),
    );
  });
});
