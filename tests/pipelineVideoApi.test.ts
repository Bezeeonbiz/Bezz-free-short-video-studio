import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { submitVideo } from '../studio-core/lib/video-api';

const BASE = 'https://apihub.agnes-ai.com';

beforeEach(() => {
  localStorage.clear();
  // The pipeline must remain on Agnes even when the global video lane is paid.
  localStorage.setItem('agnes_kind_providers', JSON.stringify({ text: 'agnes', image: 'agnes', video: 'infistar' }));
  localStorage.setItem('infistar_api_key', 'paid-key');
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('pipeline Agnes reference submissions', () => {
  it('uses reference mode and images[] without switching to Infistar', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ task_id: 'reference-task' }), { status: 200 }));
    await submitVideo('agnes-key', 'A consistent character', '3:4', 5, 'agnes-video-2.5-flash', BASE, {
      lane: 'agnes',
      mode: 'image',
      referenceImages: ['data:image/png;base64,AA=='],
    });
    expect(fetchSpy.mock.calls[0][0]).toBe(`${BASE}/v1/videos`);
    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(body).toMatchObject({
      mode: 'reference',
      aspect_ratio: '3:4',
      seconds: '5',
      images: ['data:image/png;base64,AA=='],
    });
  });

  it('uses keyframe first_frame and omits aspect_ratio as required upstream', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ task_id: 'frame-task' }), { status: 200 }));
    await submitVideo('agnes-key', 'Continue the shot', '16:9', 5, 'agnes-video-2.5-flash', BASE, {
      lane: 'agnes',
      mode: 'keyframe',
      firstFrame: 'data:image/png;base64,AA==',
    });
    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(body.mode).toBe('keyframe');
    expect(body.first_frame).toBe('data:image/png;base64,AA==');
    expect(body.aspect_ratio).toBeUndefined();
  });
});
