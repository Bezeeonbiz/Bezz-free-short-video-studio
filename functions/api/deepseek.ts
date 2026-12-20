// Cloudflare Pages Function proxy for the optional DeepSeek pre-planner.
// The key is supplied by the browser for this request only; it is never read
// from env, persisted by the Function, or logged. Static export remains intact.

type PageContext = { request: Request; env: Record<string, unknown> };
type PageHandler = (ctx: PageContext) => Promise<Response> | Response;

const DEEPSEEK_CHAT_URL = 'https://api.deepseek.com/v1/chat/completions';
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-DeepSeek-API-Key',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

export const onRequestOptions: PageHandler = async () => new Response(null, {
  status: 204,
  headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' },
});

export const onRequestPost: PageHandler = async ({ request }) => {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return jsonResponse({ error: 'Expected a JSON request body.' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  // The browser planner uses this header. Accepting apiKey in the body as a
  // convenience for local Pages Function testing does not persist it server-side.
  const apiKey = request.headers.get('x-deepseek-api-key')?.trim()
    || (typeof body.apiKey === 'string' ? body.apiKey.trim() : '');
  if (!apiKey) return jsonResponse({ error: 'DeepSeek API key is required.' }, 401);
  if (body.model !== 'deepseek-chat') {
    return jsonResponse({ error: 'Only the deepseek-chat model is allowed.' }, 400);
  }
  const responseFormat = body.response_format as { type?: unknown } | undefined;
  if (responseFormat?.type !== 'json_object') {
    return jsonResponse({ error: 'response_format must be json_object.' }, 400);
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 20) {
    return jsonResponse({ error: 'messages must contain between 1 and 20 messages.' }, 400);
  }

  const messages = body.messages.map((message) => {
    if (typeof message !== 'object' || message === null) return null;
    const item = message as Record<string, unknown>;
    if (typeof item.role !== 'string' || typeof item.content !== 'string') return null;
    if (!['system', 'user', 'assistant'].includes(item.role)) return null;
    return { role: item.role, content: item.content };
  });
  if (messages.some((message) => message === null)) {
    return jsonResponse({ error: 'Each message needs a valid role and string content.' }, 400);
  }

  try {
    const upstream = await fetch(DEEPSEEK_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages,
        response_format: { type: 'json_object' },
        temperature: 0.7,
      }),
    });
    const responseBody = await upstream.text();
    return new Response(responseBody, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('Content-Type') || 'application/json',
        ...CORS_HEADERS,
      },
    });
  } catch (error) {
    return jsonResponse({
      error: 'DeepSeek request failed.',
      detail: error instanceof Error ? error.message : String(error),
    }, 502);
  }
};
