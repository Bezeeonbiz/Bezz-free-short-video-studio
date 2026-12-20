import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequestPost } from '../functions/api/deepseek';

afterEach(() => vi.restoreAllMocks());

function request(body: unknown, key?: string): Request {
  return new Request('https://studio.example/api/deepseek', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { 'X-DeepSeek-API-Key': key } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe('DeepSeek Pages Function', () => {
  it('forwards only the fixed chat endpoint and browser-supplied key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ choices: [] }), { status: 200 }));
    const response = await onRequestPost({
      request: request({
        model: 'deepseek-chat',
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'Plan a film' }],
      }, 'browser-key'),
      env: {},
    });
    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer browser-key' });
    expect(JSON.parse(String(init?.body)).model).toBe('deepseek-chat');
  });

  it('rejects a missing key without making an upstream request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const response = await onRequestPost({
      request: request({
        model: 'deepseek-chat',
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'Plan a film' }],
      }),
      env: {},
    });
    expect(response.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
