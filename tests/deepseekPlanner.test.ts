import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_PRODUCTION_SCRIPT } from '../studio-core/types/productionScript';
import { planProductionScript } from '../studio-core/lib/deepseekPlanner';

const bank = [{
  id: 'local-ada',
  name: 'Ada',
  visualDescription: 'Local authoritative description',
  referenceImageDataUrl: 'data:image/png;base64,AA==',
}];

function request() {
  return {
    concept: 'A morning in Port Harcourt',
    sceneCount: 2,
    visualStyle: 'cinematic',
    aspectRatio: '16:9' as const,
    characters: bank,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('DeepSeek planner', () => {
  it('uses JSON mode and retains local reference images while planning', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        ...SAMPLE_PRODUCTION_SCRIPT,
        characters: [{ id: 'model-ada', name: 'Ada', visualDescription: 'Model description' }],
      }) } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await planProductionScript(request(), 'deepseek-secret');
    expect(result.script.characters[0]).toMatchObject({
      id: 'local-ada',
      visualDescription: 'Local authoritative description',
      referenceImageDataUrl: 'data:image/png;base64,AA==',
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/deepseek');
    expect(init?.headers).toMatchObject({ 'X-DeepSeek-API-Key': 'deepseek-secret' });
    const body = JSON.parse(String(init?.body));
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.model).toBe('deepseek-chat');
    expect(JSON.stringify(body)).not.toContain('data:image');
  });

  it('surfaces authentication errors without exposing the key', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: 'bad key' }), { status: 401 }));
    await expect(planProductionScript(request(), 'deepseek-secret')).rejects.toMatchObject({
      code: 'AUTH_ERROR',
      retryable: false,
      userMessage: expect.stringContaining('DeepSeek'),
    });
  });

  it('keeps planner request failures separate from Agnes scene errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: 'bad request' }), { status: 400 }));
    await expect(planProductionScript(request(), 'deepseek-secret')).rejects.toMatchObject({
      code: 'SCHEMA_PARSE_ERROR',
      userMessage: expect.stringContaining('DeepSeek'),
    });
  });
});
